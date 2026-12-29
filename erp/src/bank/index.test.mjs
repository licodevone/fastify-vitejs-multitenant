import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { postJournalDelta } from '../accounting/index.mjs';
import { createSalesStore } from '../platform/sales-store.mjs';
import { createPurchaseStore, idempotentMutation, transaction } from '../platform/store.mjs';
import {
  compareBankBalanceEvidence, compareBankStatementClosingBalances, compareBankStatementProjectedDocuments, createBankBalanceEvidence,
  exportBankStatementImportReceipts, exportBankStatementRegistry,
  getBankBalanceEvidence, getBankStatementEntryDossier, getBankStatementImportReceiptDossier, listBankBalanceEvidence,
  importBankStatement, listBankStatementEntries,
  listBankReconciliationEvents, listBankStatementImportReceipts, listBankStatementMatchCandidates, matchBankStatementEntry,
  prepareBankProjectedDocumentMatch, previewBankStatementImport, readBankStatementBalance, readBankStatementRegistry, recordBankProjectedDocumentReview,
  reviewBankBalanceEvidence, unmatchPurchaseBankStatementEntry,
} from './index.mjs';
import { exportBankReconciliationWorklist, listBankReconciliationWorklist } from './worklist.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
async function bankFixture(t) {
  const schema = `erp_bank_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', './022-bank-statement.sql',
    './034-sale-bank-reconciliation.sql', './109-sale-refund-bank-reconciliation.sql', './186-bank-statement-import-receipts.sql',
    './187-bank-statement-import-receipt-lines.sql', './188-bank-statement-reconciliation-events.sql', './219-bank-balance-evidence.sql',
    './235-bank-projected-document-review.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const treasury = { companyId: 'co', branchId: 'main', id: 'treasury', role: 'treasury' };
  const controller = { ...treasury, id: 'controller', role: 'controller' };
  const remote = { ...controller, branchId: 'other' };
  const external = { ...controller, companyId: 'other' };
  return { db, treasury, controller, remote, external };
}

test('compara saldos projetados com linhas bancárias por direção, valor, moeda, vencimento e filial', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const postedOn = '2026-12-20';
  const { entries: [debit, credit] } = await transaction(db, client => importBankStatement(client, treasury, {
    accountCode: 'B01', accountLabel: 'Conta de teste',
    entries: [
      { postedOn, currency: 'BRL', amountMinor: 2000, direction: 'DEBIT', reference: 'PAGAMENTO' },
      { postedOn, currency: 'BRL', amountMinor: 2000, direction: 'CREDIT', reference: 'RECEBIMENTO' },
    ],
  }));
  const purchase = { currency: 'BRL', supplier: 'Fornecedor', invoices: [
    { id: 'ABERTA', status: 'PARTIALLY_PAID', totalMinor: 2500, paidMinor: 500, dueDate: postedOn },
    { id: 'BLOQUEADA', status: 'BLOCKED', totalMinor: 2000, dueDate: '2026-12-21' },
    { id: 'INTEGRAL', status: 'PAID', totalMinor: 2000, paidMinor: 2000, dueDate: postedOn },
    { id: 'OUTRO-SALDO', status: 'OPEN', totalMinor: 1900, dueDate: postedOn },
  ] };
  await db.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
    VALUES ($1,'co','main',$4), ($2,'co','other',$4), ($3,'co','main',$5)`,
  [randomUUID(), randomUUID(), randomUUID(), purchase, { ...purchase, currency: 'EUR' }]);
  await db.query(`INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot)
    VALUES ($1,'co','main',$2)`, [randomUUID(), { currency: 'BRL', customer: 'Cliente', invoices: [
    { id: 'FATURA', outstandingMinor: '2000', refundableMinor: '2000', dueDate: postedOn, refundDueDate: '2026-12-19' },
  ] }]);
  const outgoing = await compareBankStatementProjectedDocuments(db, treasury, debit.id);
  assert.equal(outgoing.basis, 'OPEN_DOCUMENTS_CURRENT_BALANCES');
  assert.deepEqual(outgoing.summary, { payable: 1, blockedPayable: 1, collectible: 0, refundable: 1 });
  assert.deepEqual(outgoing.documents.map(row => [row.field, row.invoiceId, row.amountMinor]), [
    ['refundableMinor', 'FATURA', '2000'], ['payableMinor', 'ABERTA', '2000'], ['blockedPayableMinor', 'BLOQUEADA', '2000'],
  ]);
  const filtered = await compareBankStatementProjectedDocuments(db, controller, debit.id, { dueFrom: postedOn, dueTo: postedOn });
  assert.deepEqual(filtered.documents.map(row => row.invoiceId), ['ABERTA']);
  assert.deepEqual(filtered.filters, { dueFrom: postedOn, dueTo: postedOn });
  const incoming = await compareBankStatementProjectedDocuments(db, treasury, credit.id);
  assert.deepEqual(incoming.summary, { payable: 0, blockedPayable: 0, collectible: 1, refundable: 0 });
  assert.deepEqual(incoming.documents.map(row => row.field), ['collectibleMinor']);
  await assert.rejects(compareBankStatementProjectedDocuments(db, remote, debit.id), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  await assert.rejects(compareBankStatementProjectedDocuments(null, controller, debit.id, { dueTo: '2026-02-30' }),
    { code: 'INVALID_BANK_PROJECTED_DUE_WINDOW' });

  const projectedDocument = filtered.documents[0];
  const { documentId, invoiceId, field } = projectedDocument;
  const review = (actor, selection = { documentId, invoiceId, field, reason: 'Nota vinculada para acompanhamento' }) => transaction(db,
    client => recordBankProjectedDocumentReview(client, actor, debit.id, selection), { consistentSnapshot: true });
  await assert.rejects(review(treasury), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(review(remote), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  await assert.rejects(review({ ...controller, id: treasury.id }), { code: 'BANK_PROJECTED_REVIEW_SEGREGATION' });
  await assert.rejects(review(controller, { documentId, invoiceId: 'OUTRO-SALDO', field, reason: 'Saldo diferente' }),
    { code: 'BANK_PROJECTED_DOCUMENT_UNAVAILABLE' });
  const contenders = await Promise.allSettled([review(controller), review(controller)]);
  assert.equal(contenders.filter(row => row.status === 'fulfilled').length, 1);
  assert.ok(['BANK_PROJECTED_REVIEW_EXISTS', '40001'].includes(contenders.find(row => row.status === 'rejected').reason.code));
  const recorded = contenders.find(row => row.status === 'fulfilled').value;
  assert.deepEqual(recorded.review.document, projectedDocument);
  assert.equal(recorded.review.reviewedBy, controller.id);
  assert.equal(recorded.review.reason, 'Nota vinculada para acompanhamento');
  const reviewed = await compareBankStatementProjectedDocuments(db, treasury, debit.id);
  assert.deepEqual(reviewed, { ...outgoing, review: recorded.review,
    reconciliationAudit: { status: 'AWAITING_MATCH', current: null, latestEvent: null, differences: [] },
    reconciliationCandidates: { kind: 'SUPPLIER_PAYMENT', documents: [], truncated: false } });
  await assert.rejects(db.query('DELETE FROM erp_bank_projected_document_review WHERE statement_entry_id = $1', [debit.id]),
    { code: '55000' });
  await transaction(db, client => matchBankStatementEntry(client, controller, {
    statementEntryId: debit.id, purchase: { id: documentId, companyId: treasury.companyId, branchId: treasury.branchId,
      currency: 'BRL', payments: [{ id: 'P-CONF', status: 'RECORDED', amountMinor: 2000 }] }, paymentId: 'P-CONF',
  }));
  const matched = await compareBankStatementProjectedDocuments(db, treasury, debit.id);
  assert.equal(matched.entry.matched, true);
  assert.deepEqual(matched.documents, []);
  assert.deepEqual(matched.review, recorded.review);
  assert.equal(matched.reconciliationAudit.status, 'UNVERIFIED');
  assert.equal(matched.reconciliationAudit.latestEvent.action, 'MATCHED');
  await assert.rejects(review(controller), { code: 'BANK_STATEMENT_ALREADY_MATCHED' });
});

test('concilia conferências somente com registros exatos da mesma fatura, sem novos saldos ou partidas', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const cases = [
    { kind: 'SUPPLIER_PAYMENT', field: 'payableMinor', records: 'payments', direction: 'DEBIT', extras: { status: 'RECORDED' } },
    { kind: 'CUSTOMER_RECEIPT', field: 'collectibleMinor', records: 'receipts', direction: 'CREDIT', extras: {} },
    { kind: 'CUSTOMER_REFUND', field: 'refundableMinor', records: 'refunds', direction: 'DEBIT', extras: {} },
  ];
  for (const { kind, field, records, direction, extras } of cases) {
    const isPurchase = records === 'payments';
    const table = isPurchase ? 'erp_purchase' : 'erp_sales_order';
    const store = isPurchase ? createPurchaseStore(db) : createSalesStore(db);
    const id = randomUUID();
    const invoiceId = `NOTA-${kind}`;
    const postedOn = '2026-12-20';
    const occurredAt = `${postedOn}T13:00:00.000Z`;
    const snapshot = { id, companyId: controller.companyId, branchId: controller.branchId, currency: 'BRL',
      status: isPurchase ? 'APPROVED' : 'CONFIRMED', journal: [], timeline: [], stockEffects: [],
      invoices: [{ id: invoiceId, totalMinor: 2000, paidMinor: 0, status: 'OPEN', dueDate: postedOn,
        outstandingMinor: field === 'collectibleMinor' ? 2000 : 0, refundableMinor: field === 'refundableMinor' ? 2000 : 0 }],
      payments: [], receipts: [], refunds: [] };
    await db.query(`INSERT INTO ${table} (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)`,
      [id, snapshot.companyId, snapshot.branchId, snapshot]);
    const { entries: [entry] } = await transaction(db, client => importBankStatement(client, treasury, {
      accountCode: 'B01', accountLabel: 'Conta de teste',
      entries: [{ postedOn, currency: 'BRL', amountMinor: 2000, direction, reference: kind }],
    }));
    const payload = { reference: 'EXATO', reason: 'Conciliação confirmada' };
    const match = (actor, values = payload, key = randomUUID()) =>
      idempotentMutation(db, actor, key, { module: 'bank-projected-document-match', entryId: entry.id, payload: values }, async client => {
        const intent = await prepareBankProjectedDocumentMatch(client, actor, entry.id, values);
        assert.equal(intent.kind, kind);
        return store.mutateWithClient(client, { actor, id: intent.documentId, action: 'reconcile', payload: intent.input, key });
      }, { consistentSnapshot: true });
    await assert.rejects(match(controller), { code: 'BANK_PROJECTED_REVIEW_REQUIRED' });
    const { review } = await transaction(db, client => recordBankProjectedDocumentReview(client, controller, entry.id,
      { documentId: id, invoiceId, field, reason: 'Vínculo preliminar' }));
    await assert.rejects(match(controller), { code: 'BANK_PROJECTED_MATCH_UNAVAILABLE' });
    snapshot[records] = [
      { id: 'EXATO', invoiceId, amountMinor: 2000, occurredAt, ...extras },
      { id: 'OUTRA-NOTA', invoiceId: 'OUTRA', amountMinor: 2000, occurredAt, ...extras },
      { id: 'OUTRO-VALOR', invoiceId, amountMinor: 1950, occurredAt, ...extras },
    ];
    await db.query(`UPDATE ${table} SET snapshot = $2 WHERE id = $1`, [id, snapshot]);
    const comparison = await compareBankStatementProjectedDocuments(db, treasury, entry.id);
    assert.deepEqual(comparison.reconciliationCandidates, { kind, documents: [{ reference: 'EXATO', occurredAt }], truncated: false });
    await assert.rejects(match(controller, { ...payload, reference: 'OUTRA-NOTA' }), { code: 'BANK_PROJECTED_MATCH_UNAVAILABLE' });
    await assert.rejects(match(controller, { ...payload, reference: 'OUTRO-VALOR' }), { code: 'BANK_PROJECTED_MATCH_UNAVAILABLE' });
    await assert.rejects(match(treasury), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
    await assert.rejects(match(remote), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
    const keys = [randomUUID(), randomUUID()];
    const attempts = await Promise.allSettled(keys.map(key => match(controller, payload, key)));
    const winner = attempts.findIndex(row => row.status === 'fulfilled');
    assert.notEqual(winner, -1);
    assert.equal(attempts[1 - winner].reason.code, 'BANK_STATEMENT_ALREADY_MATCHED');
    const matched = attempts[winner].value;
    assert.deepEqual(await match(controller, payload, keys[winner]), matched);
    assert.deepEqual(matched.journal, snapshot.journal);
    assert.deepEqual(matched.invoices, snapshot.invoices);
    assert.deepEqual(matched[records].slice(1), snapshot[records].slice(1));
    assert.equal(matched[records][0].reconciliation.statementEntryId ?? matched[records][0].reconciliation.bankStatement.id, entry.id);
    const confirmed = await compareBankStatementProjectedDocuments(db, treasury, entry.id);
    assert.deepEqual(confirmed.review, review);
    assert.equal(confirmed.entry.matched, true);
    assert.deepEqual(confirmed.reconciliationCandidates.documents, []);
    assert.equal(confirmed.reconciliationAudit.status, 'CONFIRMED');
    assert.equal(confirmed.reconciliationAudit.current.invoiceId, invoiceId);
    assert.equal(confirmed.reconciliationAudit.latestEvent.documentId, 'EXATO');
    assert.deepEqual(confirmed.reconciliationAudit.differences, []);

    const idField = { payments: 'paymentId', receipts: 'receiptId', refunds: 'refundId' }[records];
    const version = matched[records][0].reconciliation.version ?? 1;
    const storeAction = (action, recordId, extra = {}) => transaction(db, client => store.mutateWithClient(client, {
      actor: controller, id, action, key: randomUUID(),
      payload: { statementEntryId: entry.id, [idField]: recordId, ...(isPurchase && action === 'reconcile' ? {} : { reason: 'Conferência' }), ...extra },
    }));
    await storeAction('unreconcile', 'EXATO', { version });
    const unlinked = await compareBankStatementProjectedDocuments(db, treasury, entry.id);
    assert.deepEqual(unlinked.review, review);
    assert.equal(unlinked.reconciliationAudit.status, 'UNLINKED');
    assert.equal(unlinked.reconciliationAudit.current, null);
    assert.equal(unlinked.reconciliationAudit.latestEvent.action, 'UNMATCHED');
    assert.equal(unlinked.reconciliationAudit.latestEvent.documentId, 'EXATO');

    await storeAction('reconcile', 'OUTRA-NOTA');
    const wrongLink = await compareBankStatementProjectedDocuments(db, treasury, entry.id);
    assert.deepEqual(wrongLink.review, review);
    assert.equal(wrongLink.reconciliationAudit.status, 'DIVERGENT');
    assert.equal(wrongLink.reconciliationAudit.current.invoiceId, 'OUTRA');
    assert.equal(wrongLink.reconciliationAudit.latestEvent.documentId, 'OUTRA-NOTA');
    assert.deepEqual(wrongLink.reconciliationAudit.differences, ['invoiceId']);
  }
  assert.equal((await db.query('SELECT count(*)::int AS total FROM erp_ledger_entry')).rows[0].total, 0);
});

test('recibos de importação preservam autoria, precisão, escopo e idempotência', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const account = { accountCode: 'B01', accountLabel: 'Conta de teste' };
  const base = { postedOn: '2026-12-19', currency: 'BRL', direction: 'DEBIT', amountMinor: Number.MAX_SAFE_INTEGER };
  const entries = [{ ...base, reference: 'L1' }, { ...base, reference: 'L2' }, { ...base, reference: 'L1' }];
  const importEntries = (entries, key = randomUUID(), selected = account) => {
    const payload = { ...selected, entries };
    return idempotentMutation(db, treasury, key, { module: 'bank', payload }, client => importBankStatement(client, treasury, payload));
  };

  assert.deepEqual(await listBankStatementImportReceipts(db, controller), { receipts: [], truncated: false, nextCursor: null });
  await previewBankStatementImport(db, treasury, { ...account, entries });
  assert.deepEqual((await listBankStatementImportReceipts(db, controller)).receipts, []);
  const key = randomUUID();
  const first = await importEntries(entries, key);
  const replay = await importEntries(entries, key);
  assert.equal(replay.receipt.id, first.receipt.id);
  assert.equal(first.receipt.importedBy, treasury.id);
  assert.equal(first.receipt.accountCode, account.accountCode);
  assert.equal(first.receipt.inserted, 2);
  assert.equal(first.receipt.repeated, 1);
  assert.deepEqual(first.receipt.summary, [
    { currency: 'BRL', direction: 'DEBIT', status: 'NEW', count: '2', amountMinor: String(BigInt(base.amountMinor) * 2n) },
    { currency: 'BRL', direction: 'DEBIT', status: 'REPEATED', count: '1', amountMinor: String(base.amountMinor) },
  ]);
  const firstDossier = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id);
  assert.deepEqual(firstDossier, { schemaVersion: 1, receipt: first.receipt, lineEvidenceStatus: 'RECORDED',
    filters: { reconciliationStatus: null },
    lines: first.entries.map((entry, index) => ({
      lineNumber: index + 1, statementEntryId: entry.id, reference: entry.reference, currency: 'BRL', direction: 'DEBIT',
      status: index === 2 ? 'REPEATED' : 'NEW', amountMinor: String(base.amountMinor), reconciliationStatus: 'UNMATCHED',
    })),
    reconciliationSummary: [
      { currency: 'BRL', direction: 'DEBIT', reconciliationStatus: 'UNMATCHED', count: '3', amountMinor: String(BigInt(base.amountMinor) * 3n) },
    ],
  });
  const byReference = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, {
    reference: '  l1  ', reconciliationStatus: 'UNMATCHED',
  });
  assert.deepEqual(byReference, {
    ...firstDossier, filters: { reconciliationStatus: 'UNMATCHED', reference: 'l1' },
    lines: [firstDossier.lines[0], firstDossier.lines[2]],
    reconciliationSummary: [
      { currency: 'BRL', direction: 'DEBIT', reconciliationStatus: 'UNMATCHED', count: '2',
        amountMinor: String(BigInt(base.amountMinor) * 2n) },
    ],
  });
  const exactLine = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, {
    statementEntryId: first.entries[0].id.toUpperCase(), lineNumber: '3', importStatus: 'REPEATED', reconciliationStatus: 'UNMATCHED',
  });
  assert.deepEqual(exactLine, { ...firstDossier,
    filters: { reconciliationStatus: 'UNMATCHED', lineNumber: 3, statementEntryId: first.entries[0].id, importStatus: 'REPEATED' },
    lines: [firstDossier.lines[2]], reconciliationSummary: [
      { currency: 'BRL', direction: 'DEBIT', reconciliationStatus: 'UNMATCHED', count: '1', amountMinor: String(base.amountMinor) },
    ],
  });
  assert.deepEqual((await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { lineNumber: 3, importStatus: 'NEW' })).lines, []);
  await assert.rejects(getBankStatementImportReceiptDossier(null, controller, first.receipt.id, { lineNumber: '101' }),
    { code: 'INVALID_BANK_STATEMENT_RECEIPT_LINE_FILTER' });
  const literalMiss = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { reference: '%_' });
  assert.deepEqual(literalMiss.lines, []);
  assert.deepEqual(literalMiss.reconciliationSummary, []);
  await assert.rejects(getBankStatementImportReceiptDossier(null, controller, first.receipt.id, { reference: ['L1'] }),
    { code: 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH' });
  const repeat = await importEntries(entries);
  assert.equal(repeat.receipt.inserted, 0);
  assert.equal(repeat.receipt.repeated, 3);
  assert.deepEqual((await getBankStatementImportReceiptDossier(db, treasury, repeat.receipt.id)).lines,
    firstDossier.lines.map(line => ({ ...line, status: 'REPEATED' })));
  const dossierEntryId = first.entries[0].id;
  const auditedReceipt = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { integrity: 'ALL' });
  assert.deepEqual(auditedReceipt.integritySummary, { consistent: 3, divergent: 0, missing: 0 });
  const recordedAmount = String(base.amountMinor);
  const capturedMoney = { currency: 'BRL', direction: 'DEBIT', minAmountMinor: recordedAmount, maxAmountMinor: recordedAmount };
  const selectedMoney = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, capturedMoney);
  assert.deepEqual(selectedMoney, { ...firstDossier, filters: { ...firstDossier.filters, ...capturedMoney } });
  assert.deepEqual((await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { ...capturedMoney, currency: 'USD' })).lines, []);
  await assert.rejects(getBankStatementImportReceiptDossier(null, controller, first.receipt.id, { maxAmountMinor: recordedAmount }),
    { code: 'INVALID_BANK_STATEMENT_RECEIPT_LINE_AMOUNT_RANGE' });
  await transaction(db, async client => {
    await client.query('SAVEPOINT receipt_audit_fixture');
    await client.query('UPDATE erp_bank_statement_entry SET amount_minor = amount_minor - 1 WHERE id = $1', [dossierEntryId]);
    await client.query('DELETE FROM erp_bank_statement_entry WHERE id = $1', [first.entries[1].id]);
    const divergent = await getBankStatementImportReceiptDossier(client, controller, first.receipt.id, { integrity: 'DIVERGENT' });
    assert.deepEqual(divergent.integritySummary, { consistent: 0, divergent: 2, missing: 1 });
    assert.deepEqual(divergent.lines.map(line => line.lineNumber), [1, 3]);
    const capturedDivergence = await getBankStatementImportReceiptDossier(client, controller, first.receipt.id, { ...capturedMoney, integrity: 'DIVERGENT' });
    assert.deepEqual(capturedDivergence.lines, divergent.lines);
    assert.deepEqual(capturedDivergence.integritySummary, divergent.integritySummary);
    assert.deepEqual(divergent.lines[0].integrity.differences, [{ field: 'amountMinor', expected: String(base.amountMinor),
      current: String(base.amountMinor - 1) }]);
    const missing = await getBankStatementImportReceiptDossier(client, controller, first.receipt.id, { integrity: 'MISSING' });
    assert.deepEqual(missing.lines.map(line => line.lineNumber), [2]);
    await client.query('ROLLBACK TO SAVEPOINT receipt_audit_fixture');
  });
  await assert.rejects(getBankStatementImportReceiptDossier(null, controller, first.receipt.id, { integrity: 'INVALID' }),
    { code: 'INVALID_BANK_STATEMENT_RECEIPT_LINE_INTEGRITY' });
  const dossier = await getBankStatementEntryDossier(db, treasury, dossierEntryId.toUpperCase());
  assert.equal(dossier.reconciliationStatus, 'UNMATCHED');
  assert.deepEqual(dossier.reconciliationHistory, []);
  assert.equal(Object.hasOwn(dossier, 'linkAudit'), false);
  assert.deepEqual((await getBankStatementEntryDossier(db, treasury, dossierEntryId, { auditLink: '1' })).linkAudit,
    { status: 'NO_HISTORY', latestEventId: null, differences: [] });
  await assert.rejects(getBankStatementEntryDossier(null, treasury, dossierEntryId, { auditLink: '0' }),
    { code: 'INVALID_BANK_STATEMENT_LINK_AUDIT' });
  assert.equal(dossier.entry.id, dossierEntryId);
  assert.equal(dossier.entry.amountMinor, base.amountMinor);
  assert.equal(dossier.importReceiptsTruncated, false);
  assert.deepEqual(dossier.importReceipts.map(({ id, importedBy, positions }) => ({ id, importedBy, positions })), [
    { id: repeat.receipt.id, importedBy: treasury.id, positions: [{ lineNumber: 1, status: 'REPEATED' }, { lineNumber: 3, status: 'REPEATED' }] },
    { id: first.receipt.id, importedBy: treasury.id, positions: [{ lineNumber: 1, status: 'NEW' }, { lineNumber: 3, status: 'REPEATED' }] },
  ]);
  for (const isolated of [remote, external]) {
    await assert.rejects(getBankStatementEntryDossier(db, isolated, dossierEntryId), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  }
  await assert.rejects(getBankStatementEntryDossier(null, { ...treasury, role: 'buyer' }, dossierEntryId),
    { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await importEntries([{ ...base, reference: 'B2' }], randomUUID(), { accountCode: 'B02', accountLabel: 'Outra conta' });
  await assert.rejects(importEntries([{ ...base, reference: 'L3' }, { ...base, reference: 'L1', amountMinor: 1 }]),
    { code: 'BANK_STATEMENT_ENTRY_CONFLICT' });
  assert.equal((await listBankStatementEntries(db, controller, { reference: 'L3' })).length, 0);
  assert.equal((await listBankStatementImportReceipts(db, controller)).receipts.length, 3);

  const filters = { accountCode: 'B01', limit: '1' };
  const page = await listBankStatementImportReceipts(db, controller, filters);
  assert.deepEqual(page, { receipts: [{ ...repeat.receipt, reconciliationStatus: 'UNMATCHED', unmatchedLineCount: '3' }],
    truncated: true, nextCursor: repeat.receipt.id });
  const next = await listBankStatementImportReceipts(db, controller, { ...filters, cursor: page.nextCursor.toUpperCase() });
  assert.deepEqual(next, { receipts: [{ ...first.receipt, reconciliationStatus: 'UNMATCHED', unmatchedLineCount: '3' }],
    truncated: false, nextCursor: null });
  const summarized = await listBankStatementImportReceipts(db, controller, { ...filters, summarize: '1' });
  const summedReceipts = { receiptCount: '2', insertedLineCount: String(first.receipt.inserted + repeat.receipt.inserted),
    repeatedLineCount: String(first.receipt.repeated + repeat.receipt.repeated), matchedReceiptCount: '0',
    unmatchedReceiptCount: '2', unavailableReceiptCount: '0' };
  assert.deepEqual(summarized, { ...page, totals: summedReceipts });
  assert.deepEqual(await exportBankStatementImportReceipts(db, controller, { ...filters, cursor: page.nextCursor, summarize: '1' }), {
    schemaVersion: 1, filters: { accountCode: 'B01', cursor: page.nextCursor, limit: 1, summarize: '1' }, ...next, totals: summedReceipts,
  });
  const matchedSummary = await listBankStatementImportReceipts(db, controller, { ...filters, reconciliationStatus: 'MATCHED', summarize: '1' });
  assert.equal(matchedSummary.totals.receiptCount, '0');
  assert.equal(matchedSummary.totals.insertedLineCount, '0');
  assert.deepEqual(await exportBankStatementImportReceipts(db, controller, { ...filters, cursor: page.nextCursor }), {
    schemaVersion: 1, filters: { accountCode: 'B01', cursor: page.nextCursor, limit: 1 }, ...next,
  });
  const foundReceipts = { limit: 1, reference: '  l1  ', reconciliationStatus: 'UNMATCHED' };
  assert.deepEqual(await listBankStatementImportReceipts(db, controller, foundReceipts), {
    ...page, receipts: [{ ...page.receipts[0], referenceMatchLineCount: '2' }],
  });
  assert.deepEqual(await exportBankStatementImportReceipts(db, controller, { ...foundReceipts, cursor: page.nextCursor }), {
    schemaVersion: 1, filters: { accountCode: null, cursor: page.nextCursor, limit: 1, reference: 'l1', reconciliationStatus: 'UNMATCHED' },
    ...next, receipts: [{ ...next.receipts[0], referenceMatchLineCount: '2' }],
  });
  assert.deepEqual((await listBankStatementImportReceipts(db, controller, { reference: '%_' })).receipts, []);
  await assert.rejects(listBankStatementImportReceipts(db, controller, { reference: 'B2', cursor: page.nextCursor }),
    { code: 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_CURSOR' });
  await assert.rejects(listBankStatementImportReceipts(null, controller, { reference: ['L1'] }),
    { code: 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH' });
  for (const isolated of [remote, external]) {
    assert.deepEqual(await listBankStatementImportReceipts(db, isolated), { receipts: [], truncated: false, nextCursor: null });
    await assert.rejects(listBankStatementImportReceipts(db, isolated, { cursor: page.nextCursor }),
      { code: 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_CURSOR' });
    await assert.rejects(getBankStatementImportReceiptDossier(db, isolated, first.receipt.id),
      { code: 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND' });
  }
  await assert.rejects(listBankStatementImportReceipts(db, { ...controller, role: 'requester' }), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(getBankStatementImportReceiptDossier(db, { ...controller, role: 'requester' }, first.receipt.id),
    { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(getBankStatementImportReceiptDossier(db, controller, 'invalido'),
    { code: 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND' });
  await assert.rejects(db.query('UPDATE erp_bank_statement_import_receipt SET repeated = 4 WHERE id = $1', [repeat.receipt.id]),
    { message: 'The bank statement import receipt is immutable' });

  const legacyId = randomUUID();
  await db.query(`INSERT INTO erp_bank_statement_import_receipt
    (id, company_id, branch_id, account_id, imported_by, imported_at, inserted, repeated, summary)
    SELECT $1, company_id, branch_id, account_id, imported_by, imported_at, inserted, repeated, summary
    FROM erp_bank_statement_import_receipt WHERE id = $2`, [legacyId, first.receipt.id]);
  assert.deepEqual((await listBankStatementImportReceipts(db, controller, {
    reference: 'L1', reconciliationStatus: 'UNAVAILABLE',
  })).receipts, []);
  assert.deepEqual(await getBankStatementImportReceiptDossier(db, controller, legacyId), {
    schemaVersion: 1, receipt: { ...first.receipt, id: legacyId }, lineEvidenceStatus: 'UNAVAILABLE',
    filters: { reconciliationStatus: null }, lines: [], reconciliationSummary: [],
  });
  const pendingPage = await listBankStatementImportReceipts(db, controller, { ...filters, reconciliationStatus: 'UNMATCHED' });
  assert.deepEqual(pendingPage, page);
  assert.deepEqual(await exportBankStatementImportReceipts(db, controller, { ...filters, reconciliationStatus: 'UNMATCHED' }), {
    schemaVersion: 1, filters: { accountCode: 'B01', cursor: null, limit: 1, reconciliationStatus: 'UNMATCHED' }, ...pendingPage,
  });
  assert.deepEqual(await listBankStatementImportReceipts(db, controller, { reconciliationStatus: 'UNAVAILABLE' }), {
    receipts: [{ ...first.receipt, id: legacyId, reconciliationStatus: 'UNAVAILABLE', unmatchedLineCount: null }],
    truncated: false, nextCursor: null,
  });
  await assert.rejects(listBankStatementImportReceipts(db, controller, { reconciliationStatus: 'INVALID' }),
    { code: 'INVALID_BANK_STATEMENT_RECEIPT_RECONCILIATION_STATUS' });

  const outside = await importEntries([{ ...base, reference: 'L-FORA-DO-LOTE', postedOn: '2026-11-01' }]);
  const scopedWorklist = { asOf: '2026-12-20', receiptId: first.receipt.id.toUpperCase(), limit: 1 };
  const scopedReport = await listBankReconciliationWorklist(db, treasury, scopedWorklist);
  const uniqueTotals = [{ currency: 'BRL', direction: 'DEBIT', source: 'STATEMENT', count: '2',
    amountMinor: String(BigInt(base.amountMinor) * 2n) }];
  assert.deepEqual(scopedReport.summary, uniqueTotals);
  assert.deepEqual(scopedReport.agingBuckets, uniqueTotals.map(row => ({ ...row, bucket: 'DAYS_0_7' })));
  assert.deepEqual(scopedReport.lines.map(row => row.statementEntryId), [first.entries[0].id]);
  assert.equal(scopedReport.truncated, true);
  assert.deepEqual(await exportBankReconciliationWorklist(db, controller, scopedWorklist), {
    schemaVersion: 1, ...scopedReport, filters: { asOf: scopedWorklist.asOf, currency: null, direction: null, source: null,
      accountCode: null, ageBucket: null, limit: 1, receiptId: first.receipt.id },
  });
  const emptyWorklist = { asOf: scopedWorklist.asOf, summary: [], agingBuckets: [], lines: [], truncated: false };
  for (const filters of [{ source: 'SUPPLIER_PAYMENT' }, { accountCode: 'B02' }, { reference: 'L-FORA' }]) {
    assert.deepEqual(await listBankReconciliationWorklist(db, controller, { ...scopedWorklist, ...filters }), emptyWorklist);
  }
  for (const isolated of [remote, external]) {
    await assert.rejects(listBankReconciliationWorklist(db, isolated, scopedWorklist),
      { statusCode: 404, code: 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND' });
  }
  await assert.rejects(listBankReconciliationWorklist(db, controller, { ...scopedWorklist, receiptId: randomUUID() }),
    { statusCode: 404, code: 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND' });
  await assert.rejects(exportBankReconciliationWorklist(db, controller, { ...scopedWorklist, receiptId: legacyId }),
    { statusCode: 409, code: 'BANK_STATEMENT_IMPORT_RECEIPT_EVIDENCE_UNAVAILABLE' });

  const singleEntry = await importEntries([entries[0]]);
  const purchase = {
    id: randomUUID(), companyId: controller.companyId, branchId: controller.branchId, currency: 'BRL',
    payments: [{ id: 'PAY-1', status: 'RECORDED', amountMinor: base.amountMinor }],
  };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [purchase.id, purchase.companyId, purchase.branchId, purchase]);
  const statementEntryId = first.entries[0].id;
  await transaction(db, client => matchBankStatementEntry(client, controller, { statementEntryId, purchase, paymentId: 'PAY-1' }));
  const matchedEntryDossier = await getBankStatementEntryDossier(db, controller, statementEntryId);
  assert.equal(matchedEntryDossier.reconciliationStatus, 'MATCHED');
  assert.equal(matchedEntryDossier.entry.matchedPaymentId, 'PAY-1');
  assert.equal(matchedEntryDossier.entry.matchedBy, controller.id);
  const auditEvent = ({ action, documentType, orderId, documentId, actorId }) => ({ action, documentType, orderId, documentId, actorId });
  const paymentEvidence = { documentType: 'PURCHASE_PAYMENT', orderId: purchase.id, documentId: 'PAY-1', actorId: controller.id };
  assert.deepEqual(matchedEntryDossier.reconciliationHistory.map(auditEvent), [{ ...paymentEvidence, action: 'MATCHED' }]);
  const auditedMatch = await getBankStatementEntryDossier(db, controller, statementEntryId, { auditLink: '1' });
  const latestMatchId = matchedEntryDossier.reconciliationHistory[0].id;
  assert.deepEqual(auditedMatch.linkAudit, { status: 'CONSISTENT', latestEventId: latestMatchId, differences: [] });
  const auditedDocument = await getBankStatementEntryDossier(db, controller, statementEntryId, { auditDocument: '1' });
  assert.deepEqual(auditedDocument.documentAudit, { status: 'DIVERGENT',
    document: { documentType: 'PURCHASE_PAYMENT', orderId: purchase.id, documentId: 'PAY-1' },
    differences: [{ field: 'statementEntryId', statement: statementEntryId, document: null },
      { field: 'paymentStatus', statement: 'RECONCILED', document: 'RECORDED' }] });
  const missingLedger = await getBankStatementEntryDossier(db, controller, statementEntryId, { auditLedger: '1' });
  assert.deepEqual(missingLedger.ledgerAudit, { status: 'MISSING_ENTRY', entry: null, differences: [] });
  const missingRegistry = await exportBankStatementRegistry(db, controller, { accountCode: account.accountCode, ledgerStatus: 'MISSING_ENTRY' });
  assert.deepEqual(missingRegistry.entries.map(row => [row.id, row.ledgerAudit]),
    [[statementEntryId, { status: 'MISSING_ENTRY', entryId: null }]]);
  assert.deepEqual(missingRegistry.ledgerAuditSummary, { consistent: '0', divergent: '0', missingEntry: '1', ambiguous: '0', unmatched: '2' });
  await assert.rejects(readBankStatementRegistry(null, treasury, { ledgerStatus: 'ALL' }), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await transaction(db, async client => {
    await client.query('SAVEPOINT bank_ledger_audit');
    const paymentEntry = { id: 'J-BANK-AUDIT', currency: 'BRL', occurredAt: '2026-12-19T12:00:00Z',
      sourceType: 'payment', sourceId: 'PAY-1', lines: [
        { account: 'ACCOUNTS_PAYABLE', debitMinor: base.amountMinor, creditMinor: 0 },
        { account: 'BANK', debitMinor: 0, creditMinor: base.amountMinor },
      ] };
    const source = { module: 'purchase', documentId: purchase.id };
    await postJournalDelta(client, controller, { ...source, entries: [paymentEntry] });
    const matching = await getBankStatementEntryDossier(client, controller, statementEntryId, { auditLedger: '1' });
    assert.equal(matching.ledgerAudit.status, 'CONSISTENT');
    assert.equal(matching.ledgerAudit.entry.amountMinor, String(base.amountMinor));
    const matchedRegistry = await readBankStatementRegistry(client, controller, { accountCode: account.accountCode, ledgerStatus: 'CONSISTENT' });
    assert.deepEqual(matchedRegistry.entries.map(row => [row.id, row.ledgerAudit.entryId]), [[statementEntryId, matching.ledgerAudit.entry.id]]);
    const reversal = { ...paymentEntry, id: 'J-BANK-REVERSAL', reversalOf: paymentEntry.id,
      lines: paymentEntry.lines.map(({ account, debitMinor, creditMinor }) => ({ account, debitMinor: creditMinor, creditMinor: debitMinor })) };
    await postJournalDelta(client, controller, { ...source, previousEntries: [paymentEntry], entries: [paymentEntry, reversal] });
    const reversed = await getBankStatementEntryDossier(client, controller, statementEntryId, { auditLedger: '1' });
    assert.deepEqual(reversed.ledgerAudit.differences, [{ field: 'reversed', expected: false, recorded: true }]);
    assert.equal(reversed.ledgerAudit.status, 'DIVERGENT');
    const divergentRegistry = await readBankStatementRegistry(client, controller, { accountCode: account.accountCode, ledgerStatus: 'DIVERGENT' });
    assert.deepEqual(divergentRegistry.entries.map(row => row.ledgerAudit.status), ['DIVERGENT']);
    await client.query('ROLLBACK TO SAVEPOINT bank_ledger_audit');
  });
  await assert.rejects(getBankStatementEntryDossier(null, treasury, statementEntryId, { auditLedger: '1' }),
    { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await transaction(db, async client => {
    await client.query("UPDATE erp_bank_statement_entry SET matched_payment_id = 'PAY-OTHER' WHERE id = $1", [statementEntryId]);
    assert.equal((await getBankStatementEntryDossier(client, controller, statementEntryId, { auditDocument: '1' }))
      .documentAudit.status, 'DOCUMENT_MISSING');
    const audit = await getBankStatementEntryDossier(client, controller, statementEntryId, { auditLink: '1' });
    assert.deepEqual(audit.linkAudit, { status: 'DIVERGENT', latestEventId: latestMatchId, differences: ['documentId'] });
    const divergent = await readBankStatementRegistry(client, controller, { status: 'MATCHED', linkStatus: 'DIVERGENT', limit: '1' });
    assert.deepEqual(divergent.entries.map(row => [row.id, row.linkAudit.status, row.linkAudit.latestEventId]),
      [[statementEntryId, 'DIVERGENT', latestMatchId]]);
    assert.deepEqual(divergent.linkAuditSummary, { consistent: '0', divergent: '1', noHistory: '0' });
    await client.query("UPDATE erp_bank_statement_entry SET matched_payment_id = 'PAY-1' WHERE id = $1", [statementEntryId]);
  });
  assert.deepEqual(await listBankStatementImportReceipts(db, controller, { reconciliationStatus: 'MATCHED' }), {
    receipts: [{ ...singleEntry.receipt, reconciliationStatus: 'MATCHED', unmatchedLineCount: '0' }],
    truncated: false, nextCursor: null,
  });
  const pendingAfterMatch = await listBankStatementImportReceipts(db, controller, {
    ...filters, reconciliationStatus: 'UNMATCHED', cursor: outside.receipt.id,
  });
  assert.deepEqual(pendingAfterMatch.receipts, [{ ...repeat.receipt, reconciliationStatus: 'UNMATCHED', unmatchedLineCount: '1' }]);
  assert.deepEqual(await listBankReconciliationWorklist(db, controller, { ...scopedWorklist, receiptId: singleEntry.receipt.id }),
    emptyWorklist);
  assert.deepEqual((await listBankReconciliationWorklist(db, controller, scopedWorklist)).lines.map(row => row.statementEntryId),
    [first.entries[1].id]);

  const matched = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { reconciliationStatus: 'MATCHED' });
  const matchedByReference = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, {
    reconciliationStatus: 'MATCHED', reference: 'L2',
  });
  assert.deepEqual(matchedByReference.lines, []);
  assert.deepEqual(matched, {
    ...firstDossier, filters: { reconciliationStatus: 'MATCHED' },
    lines: [firstDossier.lines[0], firstDossier.lines[2]].map(line => ({ ...line, reconciliationStatus: 'MATCHED' })),
    reconciliationSummary: [
      { currency: 'BRL', direction: 'DEBIT', reconciliationStatus: 'MATCHED', count: '2', amountMinor: String(BigInt(base.amountMinor) * 2n) },
    ],
  });
  await assert.rejects(getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { reconciliationStatus: 'INVALID' }),
    { code: 'INVALID_BANK_STATEMENT_RECEIPT_RECONCILIATION_STATUS' });
  await transaction(db, client => unmatchPurchaseBankStatementEntry(client, controller,
    { statementEntryId, purchaseId: purchase.id, paymentId: 'PAY-1' }));
  const releasedDossier = await getBankStatementEntryDossier(db, treasury, statementEntryId);
  assert.equal(releasedDossier.reconciliationStatus, 'UNMATCHED');
  await transaction(db, async client => {
    await client.query('SAVEPOINT pending_age_fixture');
    const historicImport = '2020-01-01T00:00:00.000Z';
    await client.query('UPDATE erp_bank_statement_entry SET imported_at = $2 WHERE id = ANY($1::uuid[])',
      [[statementEntryId, first.entries[1].id], historicImport]);
    const filters = { accountCode: account.accountCode, pendingAge: '1', limit: '100' };
    const ages = await readBankStatementRegistry(client, controller, filters);
    const released = ages.entries.find(row => row.id === statementEntryId);
    assert.equal(released.pendingSince, releasedDossier.reconciliationHistory[0].occurredAt.toISOString());
    assert.equal(released.pendingHours, '0');
    assert.equal(ages.entries.find(row => row.id === first.entries[1].id).pendingSince, historicImport);
    const aged = await exportBankStatementRegistry(client, controller, { ...filters, minimumPendingHours: '24', linkStatus: 'NO_HISTORY' });
    assert.deepEqual(aged.entries.map(row => row.id), [first.entries[1].id]);
    assert.deepEqual(aged.linkAuditSummary, { consistent: '0', divergent: '0', noHistory: '1' });
    assert.equal(aged.filters.minimumPendingHours, 24);
    const pending = await readBankStatementRegistry(client, controller, { accountCode: account.accountCode, pendingOrigin: 'ALL', limit: 1 });
    assert.deepEqual(pending.pendingOriginSummary, [
      { origin: 'IMPORTED', currency: 'BRL', direction: 'DEBIT', count: '2', amountMinor: String(BigInt(base.amountMinor) * 2n) },
      { origin: 'REOPENED', currency: 'BRL', direction: 'DEBIT', count: '1', amountMinor: String(base.amountMinor) },
    ]);
    assert.ok(pending.nextCursor);
    const reopened = await exportBankStatementRegistry(client, controller, { accountCode: account.accountCode, pendingOrigin: 'REOPENED' });
    assert.deepEqual(reopened.entries.map(row => [row.id, row.pendingOrigin]), [[statementEntryId, 'REOPENED']]);
    assert.equal(reopened.filters.pendingOrigin, 'REOPENED');
    assert.deepEqual(reopened.pendingOriginSummary, pending.pendingOriginSummary);
    await client.query(`INSERT INTO erp_bank_statement_reconciliation_event
      (statement_entry_id, action, document_type, order_id, document_id, actor_id)
      VALUES ($1, 'MATCHED', 'PURCHASE_PAYMENT', $2, 'PAY-TEST', $3)`,
    [first.entries[1].id, purchase.id, controller.id]);
    const mismatched = await readBankStatementRegistry(client, controller, { accountCode: account.accountCode,
      pendingOrigin: 'DIVERGENT', linkStatus: 'DIVERGENT', ledgerStatus: 'UNMATCHED' });
    assert.deepEqual(mismatched.entries.map(row => [row.id, row.pendingOrigin]), [[first.entries[1].id, 'DIVERGENT']]);
    assert.deepEqual(mismatched.pendingOriginSummary, [
      { origin: 'DIVERGENT', currency: 'BRL', direction: 'DEBIT', count: '1', amountMinor: String(base.amountMinor) },
    ]);
    await client.query('ROLLBACK TO SAVEPOINT pending_age_fixture');
  });
  await assert.rejects(readBankStatementRegistry(null, controller, { minimumPendingHours: '87601' }),
    { code: 'INVALID_BANK_STATEMENT_PENDING_AGE' });
  await assert.rejects(readBankStatementRegistry(null, controller, { pendingOrigin: 'INVALID' }),
    { code: 'INVALID_BANK_STATEMENT_PENDING_ORIGIN' });
  assert.deepEqual(releasedDossier.reconciliationHistory.map(auditEvent), [
    { ...paymentEvidence, action: 'UNMATCHED' }, { ...paymentEvidence, action: 'MATCHED' },
  ]);
  assert.equal(releasedDossier.reconciliationHistoryTruncated, false);
  assert.deepEqual((await getBankStatementEntryDossier(db, treasury, statementEntryId, { auditLink: '1' })).linkAudit,
    { status: 'CONSISTENT', latestEventId: releasedDossier.reconciliationHistory[0].id, differences: [] });
  const firstHistoryPage = await getBankStatementEntryDossier(db, treasury, statementEntryId, { auditLink: '1', historyLimit: '1' });
  const historyCursor = firstHistoryPage.historyPage.nextCursor;
  assert.deepEqual(firstHistoryPage.historyPage, { action: null, limit: 1, cursor: null, total: '2', nextCursor: releasedDossier.reconciliationHistory[0].id });
  const secondHistoryPage = await getBankStatementEntryDossier(db, treasury, statementEntryId, { auditLink: '1', historyLimit: '1', historyCursor });
  assert.deepEqual(secondHistoryPage.reconciliationHistory.map(auditEvent), [{ ...paymentEvidence, action: 'MATCHED' }]);
  assert.deepEqual(secondHistoryPage.historyPage, { action: null, limit: 1, cursor: historyCursor, total: '2', nextCursor: null });
  assert.deepEqual(secondHistoryPage.linkAudit, firstHistoryPage.linkAudit);
  const matchedHistory = await getBankStatementEntryDossier(db, treasury, statementEntryId, { auditLink: '1', historyAction: 'MATCHED' });
  assert.equal(matchedHistory.historyPage.total, '1');
  assert.equal(matchedHistory.reconciliationHistory[0].id, latestMatchId);
  assert.deepEqual(matchedHistory.linkAudit, firstHistoryPage.linkAudit);
  await assert.rejects(getBankStatementEntryDossier(db, treasury, statementEntryId, { historyAction: 'MATCHED', historyCursor }),
    { code: 'INVALID_BANK_STATEMENT_HISTORY_CURSOR' });
  await assert.rejects(getBankStatementEntryDossier(db, treasury, first.entries[1].id, { historyCursor }),
    { code: 'INVALID_BANK_STATEMENT_HISTORY_CURSOR' });
  await transaction(db, async client => {
    await client.query('SAVEPOINT history_date_fixture');
    await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
    const { rows: [start, end, outside] } = await client.query(`INSERT INTO erp_bank_statement_reconciliation_event
      (statement_entry_id, action, document_type, order_id, document_id, actor_id, occurred_at)
      VALUES ($1, 'MATCHED', 'PURCHASE_PAYMENT', $2, 'PAY-1', $3, '2001-01-15T00:00:00Z'),
        ($1, 'UNMATCHED', 'PURCHASE_PAYMENT', $2, 'PAY-1', $3, '2001-01-15T23:59:59.999Z'),
        ($1, 'UNMATCHED', 'PURCHASE_PAYMENT', $2, 'PAY-1', $3, '2001-01-16T00:00:00Z')
      RETURNING id::text`, [statementEntryId, purchase.id, controller.id]);
    const dates = { historyFrom: '2001-01-15', historyTo: '2001-01-15' };
    const page = await getBankStatementEntryDossier(client, treasury, statementEntryId, { ...dates, auditLink: '1', historyLimit: '1' });
    assert.deepEqual(page.historyPage, { action: null, limit: 1, cursor: null, from: dates.historyFrom, to: dates.historyTo,
      total: '2', nextCursor: end.id });
    assert.deepEqual(page.reconciliationHistory.map(event => event.id), [end.id]);
    assert.deepEqual(page.linkAudit, { status: 'CONSISTENT', latestEventId: outside.id, differences: [] });
    const next = await getBankStatementEntryDossier(client, treasury, statementEntryId, { ...dates, historyLimit: '1', historyCursor: end.id });
    assert.deepEqual(next.reconciliationHistory.map(event => event.id), [start.id]);
    assert.equal(next.historyPage.nextCursor, null);
    const action = await getBankStatementEntryDossier(client, treasury, statementEntryId, { historyTo: dates.historyTo, historyAction: 'MATCHED' });
    assert.deepEqual(action.reconciliationHistory.map(event => event.id), [start.id]);
    await assert.rejects(getBankStatementEntryDossier(client, treasury, statementEntryId, { ...dates, historyCursor: outside.id }),
      { code: 'INVALID_BANK_STATEMENT_HISTORY_CURSOR' });
    await client.query('ROLLBACK TO SAVEPOINT history_date_fixture');
  });
  for (const filters of [{ historyFrom: '2001-02-29' }, { historyTo: ['2001-01-15'] },
    { historyFrom: '2001-01-16', historyTo: '2001-01-15' }]) {
    await assert.rejects(getBankStatementEntryDossier(null, treasury, statementEntryId, filters),
      { code: 'INVALID_BANK_STATEMENT_HISTORY_DATES' });
  }
  await assert.rejects(db.query('DELETE FROM erp_bank_statement_reconciliation_event WHERE statement_entry_id = $1', [statementEntryId]), /immutable/);
  assert.deepEqual(await getBankStatementImportReceiptDossier(db, controller, first.receipt.id), firstDossier);
  assert.deepEqual(await listBankReconciliationWorklist(db, controller, scopedWorklist), scopedReport);

  await db.query('DELETE FROM erp_bank_statement_entry WHERE id = $1', [first.entries[1].id]);
  const unavailable = await getBankStatementImportReceiptDossier(db, controller, first.receipt.id, { reconciliationStatus: 'UNAVAILABLE' });
  assert.deepEqual(unavailable.lines, [{ ...firstDossier.lines[1], reference: null, reconciliationStatus: 'UNAVAILABLE' }]);
  assert.deepEqual(unavailable.reconciliationSummary, [
    { currency: 'BRL', direction: 'DEBIT', reconciliationStatus: 'UNAVAILABLE', count: '1', amountMinor: String(base.amountMinor) },
  ]);

  await transaction(db, client => matchBankStatementEntry(client, controller, { statementEntryId, purchase, paymentId: 'PAY-1' }));
  const eventScope = { accountCode: account.accountCode, currency: 'BRL', limit: '1' };
  const auditPage = await listBankReconciliationEvents(db, treasury, eventScope);
  assert.equal(auditPage.truncated, true);
  assert.equal(auditPage.events[0].action, 'MATCHED');
  assert.equal(auditPage.events[0].statementEntryId, statementEntryId);
  assert.equal(auditPage.events[0].amountMinor, String(base.amountMinor));
  assert.equal(auditPage.events[0].direction, 'DEBIT');
  assert.equal(auditPage.events[0].entryUnmatchedEventCount, '1');
  const debitActivity = { currency: 'BRL', direction: 'DEBIT', statementEntryCount: '1', matchedEventCount: '2',
    matchedAmountMinor: String(BigInt(base.amountMinor) * 2n), unmatchedEventCount: '1', unmatchedAmountMinor: String(base.amountMinor) };
  assert.deepEqual(auditPage.activityByDirection, [debitActivity]);
  assert.deepEqual(auditPage.summary, [
    { action: 'MATCHED', documentType: 'PURCHASE_PAYMENT', currency: 'BRL', eventCount: '2', statementEntryCount: '1',
      amountMinor: String(BigInt(base.amountMinor) * 2n) },
    { action: 'UNMATCHED', documentType: 'PURCHASE_PAYMENT', currency: 'BRL', eventCount: '1', statementEntryCount: '1',
      amountMinor: String(base.amountMinor) },
  ]);
  const nextAuditPage = await listBankReconciliationEvents(db, controller, { ...eventScope, cursor: auditPage.nextCursor });
  assert.equal(nextAuditPage.events[0].action, 'UNMATCHED');
  assert.deepEqual(nextAuditPage.summary, auditPage.summary);
  assert.deepEqual(nextAuditPage.activityByDirection, auditPage.activityByDirection);
  const exactAmount = String(base.amountMinor);
  const amountScope = { ...eventScope, minAmountMinor: exactAmount, maxAmountMinor: exactAmount };
  const amountPage = await listBankReconciliationEvents(db, treasury, amountScope);
  assert.deepEqual(amountPage, { ...auditPage,
    filters: { ...auditPage.filters, minAmountMinor: exactAmount, maxAmountMinor: exactAmount } });
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...amountScope, cursor: amountPage.nextCursor })).summary, auditPage.summary);
  const aboveAmount = await listBankReconciliationEvents(db, controller, { ...eventScope, minAmountMinor: String(BigInt(exactAmount) + 1n) });
  assert.deepEqual(aboveAmount.events, []);
  assert.deepEqual(aboveAmount.activityByDirection, []);
  await assert.rejects(listBankReconciliationEvents(null, controller, { minAmountMinor: '1' }), { code: 'INVALID_BANK_EVENT_AMOUNT_RANGE' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { currency: 'BRL', minAmountMinor: '2', maxAmountMinor: '1' }),
    { code: 'INVALID_BANK_EVENT_AMOUNT_RANGE' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { currency: 'BRL', minAmountMinor: '1.50' }),
    { code: 'INVALID_BANK_EVENT_AMOUNT_RANGE' });
  await transaction(db, async client => {
    await client.query('SAVEPOINT first_match_clock');
    await client.query(`UPDATE erp_bank_statement_entry SET imported_at = (
      SELECT occurred_at - interval '127 minutes 59 seconds'
      FROM erp_bank_statement_reconciliation_event WHERE id = $2
    ) WHERE id = $1`, [statementEntryId, latestMatchId]);
    const timingScope = { ...eventScope, firstMatchTiming: '1' };
    const timing = await listBankReconciliationEvents(client, treasury, timingScope);
    assert.deepEqual(timing.firstMatchTiming, [{ accountCode: account.accountCode, currency: 'BRL', direction: 'DEBIT',
      measuredCount: '1', invalidChronologyCount: '0', minimumMinutes: '127', averageMinutes: '127', maximumMinutes: '127' }]);
    const timingNext = await listBankReconciliationEvents(client, treasury, { ...timingScope, cursor: timing.nextCursor });
    assert.deepEqual(timingNext.firstMatchTiming, timing.firstMatchTiming);
    assert.equal(timing.events[0].isFirstMatch, false);
    assert.equal(timing.events[0].firstMatchMinutes, null);
    const delayed = await listBankReconciliationEvents(client, treasury, { ...eventScope, minimumFirstMatchMinutes: '127' });
    assert.deepEqual(delayed.events.map(row => [row.id, row.isFirstMatch, row.firstMatchMinutes]), [[latestMatchId, true, '127']]);
    assert.equal(delayed.summary[0].eventCount, '1');
    assert.equal(delayed.filters.minimumFirstMatchMinutes, 127);
    assert.deepEqual(delayed.firstMatchTiming, timing.firstMatchTiming);
    assert.deepEqual((await listBankReconciliationEvents(client, treasury, { ...eventScope, minimumFirstMatchMinutes: '128' })).events, []);
    assert.deepEqual((await listBankReconciliationEvents(client, treasury, { ...timingScope, action: 'UNMATCHED' })).firstMatchTiming, []);
    await client.query(`UPDATE erp_bank_statement_entry SET imported_at = (
      SELECT occurred_at + interval '1 minute' FROM erp_bank_statement_reconciliation_event WHERE id = $2
    ) WHERE id = $1`, [statementEntryId, latestMatchId]);
    const invalid = await listBankReconciliationEvents(client, treasury, timingScope);
    assert.deepEqual(invalid.firstMatchTiming, [{ accountCode: account.accountCode, currency: 'BRL', direction: 'DEBIT',
      measuredCount: '0', invalidChronologyCount: '1', minimumMinutes: null, averageMinutes: null, maximumMinutes: null }]);
    assert.deepEqual((await listBankReconciliationEvents(client, treasury, { ...eventScope, minimumFirstMatchMinutes: '0' })).events, []);
    await client.query('ROLLBACK TO SAVEPOINT first_match_clock');
  });
  await assert.rejects(listBankReconciliationEvents(null, controller, { firstMatchTiming: '0' }),
    { code: 'INVALID_BANK_EVENT_FIRST_MATCH_TIMING' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { minimumFirstMatchMinutes: '5256001' }),
    { code: 'INVALID_BANK_EVENT_FIRST_MATCH_MINIMUM' });
  const latestDay = auditPage.events[0].occurredAt.slice(0, 10);
  const matchedToday = await listBankReconciliationEvents(db, controller, { action: 'MATCHED', eventFrom: latestDay, eventTo: latestDay });
  assert.equal(matchedToday.events[0].id, auditPage.events[0].id);
  assert.deepEqual(matchedToday.activityByDirection, [{ ...debitActivity, unmatchedEventCount: '0', unmatchedAmountMinor: '0' }]);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { eventTo: '2000-01-01' })).events, []);
  for (const isolated of [remote, external]) {
    const report = await listBankReconciliationEvents(db, isolated, eventScope);
    assert.deepEqual(report.events, []);
    assert.deepEqual(report.summary, []);
    assert.deepEqual(report.activityByDirection, []);
  }
  const withCredits = await importEntries([
    { ...base, reference: 'CRED-BRL', direction: 'CREDIT', amountMinor: 17 },
    { ...base, reference: 'CRED-USD', direction: 'CREDIT', currency: 'USD', amountMinor: 15 },
  ]);
  await db.query(`INSERT INTO erp_bank_statement_reconciliation_event
      (statement_entry_id, action, document_type, order_id, document_id, actor_id)
    SELECT entry_id, 'MATCHED', 'SALE_RECEIPT', $2, 'REC-1', $3 FROM unnest($1::uuid[]) AS entry_id`,
    [withCredits.entries.map(entry => entry.id), randomUUID(), controller.id]);
  const creditReport = await listBankReconciliationEvents(db, controller, { accountCode: account.accountCode, direction: 'CREDIT', limit: 1 });
  assert.equal(creditReport.filters.direction, 'CREDIT');
  assert.ok(creditReport.nextCursor);
  assert.equal(creditReport.events[0].direction, 'CREDIT');
  assert.deepEqual(creditReport.activityByDirection, [['BRL', '17'], ['USD', '15']].map(([currency, matchedAmountMinor]) => ({
    currency, direction: 'CREDIT', statementEntryCount: '1', matchedEventCount: '1', matchedAmountMinor,
    unmatchedEventCount: '0', unmatchedAmountMinor: '0',
  })));
  const allDirections = await listBankReconciliationEvents(db, controller, eventScope);
  assert.deepEqual(allDirections.activityByDirection, [creditReport.activityByDirection[0], debitActivity]);
  assert.deepEqual((await listBankReconciliationEvents(db, controller,
    { ...eventScope, direction: 'CREDIT', minAmountMinor: '15', maxAmountMinor: '17' })).activityByDirection,
  [creditReport.activityByDirection[0]]);
  await transaction(db, client => unmatchPurchaseBankStatementEntry(client, controller,
    { statementEntryId, purchaseId: purchase.id, paymentId: 'PAY-1' }));
  const repeatedScope = { ...eventScope, action: 'MATCHED', minimumUnmatches: '2' };
  const repeatedPage = await listBankReconciliationEvents(db, treasury, repeatedScope);
  assert.equal(repeatedPage.filters.minimumUnmatches, 2);
  assert.equal(repeatedPage.events[0].statementEntryId, statementEntryId);
  assert.equal(repeatedPage.events[0].entryUnmatchedEventCount, '2');
  assert.equal(repeatedPage.events[0].action, 'MATCHED');
  assert.deepEqual(repeatedPage.activityByDirection, [{ ...debitActivity, unmatchedEventCount: '0', unmatchedAmountMinor: '0' }]);
  const repeatedNext = await listBankReconciliationEvents(db, controller, { ...repeatedScope, cursor: repeatedPage.nextCursor });
  assert.deepEqual(repeatedNext.activityByDirection, repeatedPage.activityByDirection);
  assert.equal(repeatedNext.events[0].entryUnmatchedEventCount, '2');
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...repeatedScope, minimumUnmatches: '3' })).events, []);
  assert.deepEqual((await listBankReconciliationEvents(db, remote, repeatedScope)).events, []);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...repeatedScope, eventTo: '2000-01-01' })).events, []);
  const byStatement = { statementEntryId: statementEntryId.toUpperCase(), limit: '2' };
  const statementEvents = await listBankReconciliationEvents(db, treasury, byStatement);
  assert.equal(statementEvents.filters.statementEntryId, statementEntryId);
  assert.ok(statementEvents.nextCursor);
  assert.ok(statementEvents.events.every(row => row.statementEntryId === statementEntryId && row.entryUnmatchedEventCount === '2'));
  const olderStatement = await listBankReconciliationEvents(db, controller, { ...byStatement, cursor: statementEvents.nextCursor });
  assert.equal(olderStatement.events.length, 2);
  assert.equal(olderStatement.nextCursor, null);
  assert.deepEqual(olderStatement.summary, statementEvents.summary);
  assert.ok(olderStatement.events.every(row => row.statementEntryId === statementEntryId && row.entryUnmatchedEventCount === '2'));
  const byDocument = { ...repeatedScope, documentType: 'PURCHASE_PAYMENT', orderId: purchase.id.toUpperCase() };
  const documentEvents = await listBankReconciliationEvents(db, treasury, byDocument);
  assert.equal(documentEvents.filters.orderId, purchase.id);
  assert.equal(documentEvents.filters.documentType, 'PURCHASE_PAYMENT');
  assert.deepEqual(documentEvents.events, repeatedPage.events);
  assert.deepEqual((await listBankReconciliationEvents(db, treasury, { ...byDocument, cursor: documentEvents.nextCursor })).summary,
    documentEvents.summary);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...byDocument, documentType: 'SALE_RECEIPT' })).events, []);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...byDocument, orderId: randomUUID() })).summary, []);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { documentType: 'SALE_RECEIPT', limit: 1 })).activityByDirection,
    creditReport.activityByDirection);
  assert.deepEqual((await listBankReconciliationEvents(db, remote, byDocument)).events, []);
  await assert.rejects(listBankReconciliationEvents(null, controller, { documentType: 'REFUND' }), { code: 'INVALID_BANK_EVENT_DOCUMENT_TYPE' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { orderId: 'inválido' }), { code: 'INVALID_BANK_EVENT_ORDER' });
  assert.deepEqual((await listBankReconciliationEvents(db, remote, byStatement)).events, []);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...byStatement, direction: 'CREDIT' })).summary, []);
  await db.query(`INSERT INTO erp_bank_statement_reconciliation_event
    (statement_entry_id, action, document_type, order_id, document_id, actor_id)
    VALUES ($1, 'UNMATCHED', 'PURCHASE_PAYMENT', $2, 'PAY-2', $3)`, [statementEntryId, purchase.id, controller.id]);
  const referenceScope = { ...byDocument, documentId: ' PAY-1 ', reference: ' l1 ', minimumUnmatches: 3 };
  const referencePage = await listBankReconciliationEvents(db, treasury, referenceScope);
  assert.equal(referencePage.filters.reference, 'l1');
  assert.equal(referencePage.filters.documentId, 'PAY-1');
  assert.deepEqual(referencePage.summary, documentEvents.summary);
  assert.deepEqual(referencePage.events, documentEvents.events.map(row => ({ ...row, entryUnmatchedEventCount: '3' })));
  const referenceNext = await listBankReconciliationEvents(db, controller, { ...referenceScope, cursor: referencePage.nextCursor });
  assert.deepEqual(referenceNext.summary, referencePage.summary);
  assert.ok(referenceNext.events.every(row => row.documentId === 'PAY-1' && row.entryUnmatchedEventCount === '3'));
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...referenceScope, documentId: 'pay-1' })).events, []);
  assert.deepEqual((await listBankReconciliationEvents(db, controller, { ...referenceScope, reference: '%' })).events, []);
  assert.deepEqual((await listBankReconciliationEvents(db, remote, referenceScope)).events, []);
  await assert.rejects(listBankReconciliationEvents(null, controller, { documentId: 'PAY-1\n' }), { code: 'INVALID_BANK_EVENT_DOCUMENT_ID' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { reference: 'x'.repeat(121) }),
    { code: 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { statementEntryId: `${statementEntryId}\n` }),
    { code: 'INVALID_BANK_EVENT_STATEMENT_ENTRY' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { cursor: '9223372036854775808' }), { code: 'INVALID_BANK_EVENT_CURSOR' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { eventFrom: '2030-02-30' }), { code: 'INVALID_BANK_EVENT_FILTER' });
  await assert.rejects(listBankReconciliationEvents(null, controller, { direction: 'INVALID' }), { code: 'INVALID_BANK_EVENT_FILTER' });
  for (const minimumUnmatches of ['0', '01', '1001', '2\n']) {
    await assert.rejects(listBankReconciliationEvents(null, controller, { minimumUnmatches }),
      { code: 'INVALID_BANK_EVENT_MINIMUM_UNMATCHES' });
  }
  await assert.rejects(listBankReconciliationEvents(null, { ...controller, role: 'requester' }), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
});

test('filtra recibos por data UTC, inclusive na virada do dia', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const { receipt } = await transaction(db, client => importBankStatement(client, treasury, {
    accountCode: 'B01', accountLabel: 'Conta de teste',
    entries: [{ reference: 'DATA-LOTE', currency: 'BRL', direction: 'DEBIT', amountMinor: 17, postedOn: '2026-12-18' }],
  }));
  const older = randomUUID();
  const inRange = randomUUID();
  const newer = randomUUID();
  await db.query(`INSERT INTO erp_bank_statement_import_receipt
    (id, company_id, branch_id, account_id, imported_by, imported_at, inserted, repeated, summary, line_evidence)
    SELECT moment.id, receipt.company_id, receipt.branch_id, receipt.account_id, receipt.imported_by,
      moment.imported_at, receipt.inserted, receipt.repeated, receipt.summary, receipt.line_evidence
    FROM erp_bank_statement_import_receipt receipt
    CROSS JOIN (VALUES ($2::uuid, '2026-08-31T23:59:59.999999Z'::timestamptz),
      ($3::uuid, '2026-09-01T00:00:00Z'::timestamptz), ($4::uuid, '2026-09-02T00:00:00Z'::timestamptz)) moment(id, imported_at)
    WHERE receipt.id = $1`, [receipt.id, older, inRange, newer]);
  const filters = { accountCode: 'B01', from: '2026-09-01', to: '2026-09-01', reconciliationStatus: 'UNMATCHED', limit: 1 };
  const report = await listBankStatementImportReceipts(db, controller, filters);
  assert.deepEqual(report.receipts.map(row => row.id), [inRange]);
  assert.equal(report.truncated, false);
  assert.deepEqual(await exportBankStatementImportReceipts(db, controller, filters), {
    schemaVersion: 1, filters: { ...filters, cursor: null }, ...report,
  });
  assert.deepEqual((await listBankStatementImportReceipts(db, remote, filters)).receipts, []);
  await assert.rejects(listBankStatementImportReceipts(db, controller, { ...filters, cursor: older }),
    { code: 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_CURSOR' });
  for (const invalid of [{ from: '2026-02-30' }, { from: '2026-09-02', to: '2026-09-01' }]) {
    await assert.rejects(listBankStatementImportReceipts(null, controller, invalid),
      { code: 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_DATES' });
  }
});

test('busca o trecho literal da referência do extrato antes do limite e no escopo da conta', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  const base = { postedOn: '2026-12-19', currency: 'BRL', direction: 'DEBIT', amountMinor: Number.MAX_SAFE_INTEGER };
  const add = (actor, accountCode, entries) => transaction(db, client =>
    importBankStatement(client, actor, { accountCode, accountLabel: accountCode, entries }));
  const { entries: [expected] } = await add(treasury, 'B01', [{ ...base, reference: 'Conciliação %_ 01' }]);
  await add(treasury, 'B01', Array.from({ length: 100 }, (_, index) => ({
    ...base, postedOn: '2026-12-20', reference: `CONCILIAÇÃO AA ${index}`,
  })));
  await add(treasury, 'B02', [{ ...base, reference: 'Conciliação %_ 01' }]);
  await add({ ...treasury, branchId: 'other' }, 'B01', [{ ...base, reference: 'Conciliação %_ 01' }]);
  await add({ ...treasury, companyId: 'other' }, 'B01', [{ ...base, reference: 'Conciliação %_ 01' }]);

  assert.equal((await listBankStatementEntries(db, controller, { accountCode: 'B01' })).some(row => row.id === expected.id), false);
  const query = { accountCode: 'B01', reference: '  CONCILIAÇÃO %_  ' };
  assert.deepEqual((await listBankStatementEntries(db, controller, query)).map(row => row.id), [expected.id]);
  assert.ok((await listBankStatementEntries(db, remote, query)).every(row => row.id !== expected.id));
  assert.ok((await listBankStatementEntries(db, external, query)).every(row => row.id !== expected.id));
  assert.equal((await listBankStatementEntries(db, controller, { reference: '%_' })).length, 2);
  await assert.rejects(listBankStatementEntries(db, controller, { reference: 'x'.repeat(121) }),
    { code: 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH' });
  await assert.rejects(listBankStatementEntries(db, { ...controller, role: 'requester' }, query), { code: 'BANK_STATEMENT_ACCESS_DENIED' });

  const purchase = {
    id: randomUUID(), companyId: controller.companyId, branchId: controller.branchId, currency: 'BRL',
    payments: [{ id: 'P-1', status: 'RECORDED', amountMinor: base.amountMinor }],
  };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [purchase.id, purchase.companyId, purchase.branchId, purchase]);
  await transaction(db, client => matchBankStatementEntry(client, controller, { statementEntryId: expected.id, purchase, paymentId: 'P-1' }));
  await add(treasury, 'B01', [{ ...base, currency: 'EUR', direction: 'CREDIT', amountMinor: 30, reference: 'C-EUR' }]);

  const registry = await readBankStatementRegistry(db, controller, { accountCode: 'B01' });
  assert.equal(registry.entries.length, 100);
  assert.equal(registry.truncated, true);
  assert.deepEqual(registry.summary, [
    { currency: 'BRL', direction: 'DEBIT', status: 'MATCHED', count: '1', amountMinor: String(base.amountMinor) },
    { currency: 'BRL', direction: 'DEBIT', status: 'UNMATCHED', count: '100', amountMinor: String(BigInt(base.amountMinor) * 100n) },
    { currency: 'EUR', direction: 'CREDIT', status: 'UNMATCHED', count: '1', amountMinor: '30' },
  ]);
  assert.deepEqual(registry.netByCurrency, [
    { currency: 'BRL', netMinor: String(-101n * BigInt(base.amountMinor)) },
    { currency: 'EUR', netMinor: '30' },
  ]);
  const accountFilters = { limit: '1', accountTotals: '1' };
  const accountRegistry = await readBankStatementRegistry(db, controller, accountFilters);
  const debitTotal = String(101n * BigInt(base.amountMinor));
  assert.deepEqual(accountRegistry.movementsByAccount, [
    { accountCode: 'B01', currency: 'BRL', entryCount: '101', unmatchedCount: '100',
      creditMinor: '0', debitMinor: debitTotal, netMinor: `-${debitTotal}` },
    { accountCode: 'B01', currency: 'EUR', entryCount: '1', unmatchedCount: '1',
      creditMinor: '30', debitMinor: '0', netMinor: '30' },
    { accountCode: 'B02', currency: 'BRL', entryCount: '1', unmatchedCount: '1',
      creditMinor: '0', debitMinor: String(base.amountMinor), netMinor: String(-base.amountMinor) },
  ]);
  const accountPage = await readBankStatementRegistry(db, controller, { ...accountFilters, cursor: accountRegistry.nextCursor });
  assert.deepEqual(accountPage.movementsByAccount, accountRegistry.movementsByAccount);
  const auditedRegistry = await readBankStatementRegistry(db, controller, { accountCode: 'B01', linkStatus: 'NO_HISTORY', limit: '1' });
  assert.deepEqual(auditedRegistry.linkAuditSummary, { consistent: '1', divergent: '0', noHistory: '101' });
  assert.ok(auditedRegistry.entries.every(row => row.linkAudit.status === 'NO_HISTORY' && row.linkAudit.latestEventId === null));
  const auditedPage = await readBankStatementRegistry(db, controller, {
    accountCode: 'B01', linkStatus: 'NO_HISTORY', limit: '1', cursor: auditedRegistry.nextCursor,
  });
  await add(treasury, 'NEAR', ['18', '19', '20', '21', '22'].map(day => ({
    ...base, postedOn: `2026-12-${day}`, reference: `DIA-${day}`,
  })));
  const nearFilters = { accountCode: 'NEAR', nearDate: '2026-12-20', maxDays: '1', limit: '2' };
  const nearPage = await readBankStatementRegistry(db, controller, nearFilters);
  assert.deepEqual(nearPage.entries.map(row => [row.reference, row.daysFromReference]), [['DIA-20', 0], ['DIA-21', 1]]);
  assert.equal(nearPage.summary[0].count, '3');
  const nextNear = { ...nearFilters, cursor: nearPage.nextCursor };
  const nearTail = await readBankStatementRegistry(db, controller, nextNear);
  assert.deepEqual(nearTail.entries.map(row => [row.reference, row.daysFromReference]), [['DIA-19', -1]]);
  assert.deepEqual(nearTail.summary, nearPage.summary);
  const nearExport = await exportBankStatementRegistry(db, controller, nextNear);
  assert.equal(nearExport.filters.maxDays, 1);
  assert.equal(nearExport.filters.nearDate, nearFilters.nearDate);
  assert.deepEqual(nearExport.entries, nearTail.entries);
  await assert.rejects(readBankStatementRegistry(null, controller, { maxDays: '0' }), { code: 'INVALID_BANK_STATEMENT_DATE_WINDOW' });
  assert.deepEqual(auditedPage.linkAuditSummary, auditedRegistry.linkAuditSummary);
  assert.notEqual(auditedPage.entries[0].id, auditedRegistry.entries[0].id);
  await assert.rejects(readBankStatementRegistry(null, controller, { linkStatus: 'INVALID' }), { code: 'INVALID_BANK_STATEMENT_LINK_STATUS' });
  await assert.rejects(readBankStatementRegistry(null, controller, { accountTotals: '0' }),
    { code: 'INVALID_BANK_STATEMENT_ACCOUNT_TOTALS' });
  const exact = { accountCode: 'B01', currency: 'EUR', direction: 'CREDIT', amountMinor: '30', status: 'UNMATCHED', limit: 1 };
  const exactRegistry = await readBankStatementRegistry(db, controller, exact);
  assert.deepEqual(exactRegistry.entries.map(row => row.reference), ['C-EUR']);
  assert.deepEqual(exactRegistry.summary, [registry.summary[2]]);
  assert.equal(exactRegistry.nextCursor, null);
  assert.deepEqual(await exportBankStatementRegistry(db, controller, exact), {
    schemaVersion: 1, filters: { ...exact, reference: null }, ...exactRegistry,
  });
  for (const selection of [{ amountMinor: '9007199254740992' }, { amountMinor: '030' }, { currency: ['EUR'] }, { direction: 'OUT' }]) {
    await assert.rejects(readBankStatementRegistry(null, controller, selection), { code: 'INVALID_BANK_STATEMENT_AMOUNT_FILTER' });
  }
  const last = registry.entries.at(-1);
  assert.equal(registry.nextCursor, `${last.postedOn}:${last.id}`);
  const oldest = await readBankStatementRegistry(db, controller, { accountCode: 'B01', cursor: registry.nextCursor });
  assert.equal(oldest.entries.length, 2);
  assert.ok(oldest.entries.every(row => row.postedOn === '2026-12-19'));
  assert.ok(oldest.entries.some(row => row.id === expected.id));
  assert.equal(oldest.nextCursor, null);
  assert.equal(oldest.truncated, false);
  assert.deepEqual(oldest.summary, registry.summary);
  assert.deepEqual(oldest.netByCurrency, registry.netByCurrency);

  const filters = { ...query, status: 'MATCHED' };
  const matched = await readBankStatementRegistry(db, treasury, filters);
  assert.deepEqual(matched.entries.map(row => row.id), [expected.id]);
  assert.deepEqual(matched.summary, [registry.summary[0]]);
  assert.equal(matched.truncated, false);
  assert.deepEqual(await exportBankStatementRegistry(db, treasury, filters), {
    schemaVersion: 1, filters: { ...filters, reference: filters.reference.trim() }, ...matched,
  });
  const matchedFilters = { accountCode: 'B01', matchedOrderId: purchase.id.toUpperCase(), matchedDocumentType: 'PURCHASE_PAYMENT' };
  assert.deepEqual(await readBankStatementRegistry(db, controller, matchedFilters), matched);
  assert.deepEqual(await exportBankStatementRegistry(db, controller, matchedFilters), {
    schemaVersion: 1, filters: { ...matchedFilters, matchedOrderId: purchase.id, status: null, reference: null }, ...matched,
  });
  assert.deepEqual((await readBankStatementRegistry(db, controller, { ...matchedFilters, matchedDocumentType: 'SALE_REFUND' })).summary, []);
  assert.deepEqual((await readBankStatementRegistry(db, remote, matchedFilters)).entries, []);
  await assert.rejects(readBankStatementRegistry(null, controller, { matchedOrderId: 'invalid' }), { code: 'INVALID_BANK_STATEMENT_MATCH_FILTER' });
  for (const isolated of [remote, external]) {
    assert.deepEqual(await readBankStatementRegistry(db, isolated, filters),
      { entries: [], summary: [], netByCurrency: [], truncated: false, nextCursor: null });
  }
  const datedFilters = { ...filters, from: '2026-12-19', to: '2026-12-19' };
  assert.deepEqual(await readBankStatementRegistry(db, treasury, datedFilters), matched);
  assert.deepEqual(await exportBankStatementRegistry(db, treasury, datedFilters), {
    schemaVersion: 1, filters: { ...datedFilters, reference: filters.reference.trim() }, ...matched,
  });
  const since = await readBankStatementRegistry(db, controller, { accountCode: 'B01', from: '2026-12-20' });
  assert.equal(since.entries.length, 100);
  assert.equal(since.truncated, false);
  assert.deepEqual(since.summary, [registry.summary[1]]);
  const until = await readBankStatementRegistry(db, controller, { accountCode: 'B01', to: '2026-12-19' });
  assert.deepEqual(until.summary, [registry.summary[0], registry.summary[2]]);
  const pageFilters = { accountCode: 'B01', to: '2026-12-19', limit: '1' };
  const first = await readBankStatementRegistry(db, controller, pageFilters);
  assert.deepEqual(first.entries, until.entries.slice(0, 1));
  assert.ok(first.truncated && first.nextCursor);
  const secondFilters = { ...pageFilters, cursor: first.nextCursor.toUpperCase() };
  const second = await readBankStatementRegistry(db, controller, secondFilters);
  assert.deepEqual(second.entries, until.entries.slice(1));
  assert.deepEqual(second.summary, first.summary);
  assert.equal(second.truncated, false);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(await exportBankStatementRegistry(db, controller, secondFilters), {
    schemaVersion: 1, filters: { accountCode: 'B01', reference: null, status: null, to: '2026-12-19', limit: 1, cursor: first.nextCursor },
    ...second,
  });
  const [tail] = second.entries;
  const exhausted = await readBankStatementRegistry(db, controller, { ...pageFilters, cursor: `${tail.postedOn}:${tail.id}` });
  assert.deepEqual(exhausted,
    { entries: [], summary: until.summary, netByCurrency: until.netByCurrency, truncated: false, nextCursor: null });
  await add(treasury, 'B01', [{ ...base, direction: 'CREDIT', reference: 'Crédito compensado' }]);
  const balanced = await readBankStatementRegistry(db, controller, { accountCode: 'B01', to: base.postedOn, currency: 'BRL' });
  assert.deepEqual(balanced.netByCurrency, [{ currency: 'BRL', netMinor: '0' }]);
  for (const cursor of [null, '', expected.id, `2026-02-30:${expected.id}`, `2026-12-19:${expected.id.slice(1)}\n`]) {
    await assert.rejects(readBankStatementRegistry(null, controller, { cursor }), { code: 'INVALID_BANK_STATEMENT_CURSOR' });
  }
  for (const limit of [null, '', 0, '101', 1.5, '01', '1\n']) {
    await assert.rejects(readBankStatementRegistry(null, controller, { limit }), { code: 'INVALID_BANK_STATEMENT_LIMIT' });
  }
  for (const dates of [{ from: '2026-02-30' }, { to: '' }, { from: '2026-12-20', to: '2026-12-19' }]) {
    await assert.rejects(readBankStatementRegistry(null, controller, dates), { code: 'INVALID_BANK_STATEMENT_DATE_RANGE' });
  }
  await assert.rejects(readBankStatementRegistry(db, controller, { status: 'PENDING' }), { code: 'INVALID_BANK_STATEMENT_STATUS' });
  await assert.rejects(exportBankStatementRegistry(db, { ...controller, role: 'requester' }), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
});

test('desconcilia débito de compra uma vez, preserva o diário e protege vínculos refeitos', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const store = createPurchaseStore(db);
  const purchase = {
    id: randomUUID(), companyId: controller.companyId, branchId: controller.branchId, status: 'APPROVED', currency: 'BRL',
    payments: [{ id: 'P-1', status: 'RECORDED', amountMinor: 200 }],
    journal: [{ id: 'J-1', lines: [{ account: 'CASH', creditMinor: 200 }, { account: 'PAYABLE', debitMinor: 200 }] }], timeline: [],
  };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [purchase.id, purchase.companyId, purchase.branchId, purchase]);
  const { entries: [debit] } = await transaction(db, client => importBankStatement(client, treasury, {
    accountCode: 'B01', accountLabel: 'Conta de teste',
    entries: [{ reference: 'D-1', postedOn: '2026-12-20', currency: 'BRL', amountMinor: 200, direction: 'DEBIT' }],
  }));
  const base = { paymentId: 'P-1', statementEntryId: debit.id };
  const mutate = (actor, action, payload, key = randomUUID()) => store.mutate({ actor, id: purchase.id, action, payload, key });
  const matched = await mutate(controller, 'reconcile', base);
  assert.equal(matched.payments[0].reconciliation.version, 1);
  delete matched.payments[0].reconciliation.version;
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchase.id, matched]);
  const undo = { ...base, version: 1, reason: 'Débito selecionado incorretamente' };
  await assert.rejects(mutate(remote, 'unreconcile', undo), { statusCode: 404 });
  await assert.rejects(mutate(treasury, 'unreconcile', undo), { statusCode: 403 });
  const keys = [randomUUID(), randomUUID()];
  const attempts = await Promise.allSettled(keys.map(key => mutate(controller, 'unreconcile', undo, key)));
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.statusCode, 409);
  const successful = attempts.findIndex(attempt => attempt.status === 'fulfilled');
  const undone = attempts[successful].value;
  assert.equal(undone.payments[0].status, 'RECORDED');
  assert.equal(undone.payments[0].reconciliation, undefined);
  assert.equal(undone.payments[0].reconciliationHistory[0].unmatchReason, undo.reason);
  assert.deepEqual(undone.journal, purchase.journal);
  assert.equal((await listBankStatementEntries(db, controller))[0].matchedPurchaseId, null);
  const linkedAgain = await mutate(controller, 'reconcile', base);
  assert.equal(linkedAgain.payments[0].reconciliation.version, 2);
  assert.deepEqual(linkedAgain.payments[0].reconciliationHistory, undone.payments[0].reconciliationHistory);
  assert.deepEqual(await mutate(controller, 'unreconcile', undo, keys[successful]), undone);
  await assert.rejects(mutate(controller, 'unreconcile', undo), { statusCode: 409 });
  assert.equal((await listBankStatementEntries(db, controller))[0].matchedPurchaseId, purchase.id);
});

test('reembolso concilia apenas débito livre com valor exato e retorna para a fila após desconciliação', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const sales = createSalesStore(db);
  const refundId = 'REF-1';
  const order = {
    id: randomUUID(), companyId: controller.companyId, branchId: controller.branchId, currency: 'BRL', status: 'CONFIRMED',
    receipts: [], refunds: [{ id: refundId, amountMinor: 250, occurredAt: '2026-12-20T00:30:00Z' }],
    journal: [], stockEffects: [], timeline: [],
  };
  await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [order.id, order.companyId, order.branchId, order]);
  const raw = { postedOn: '2026-12-19', currency: 'BRL', direction: 'DEBIT', amountMinor: 250 };
  const { entries: [debit, credit, wrongAmount, wrongCurrency] } = await transaction(db, client =>
    importBankStatement(client, treasury, { accountCode: 'B01', accountLabel: 'Reembolsos', entries: [
      { ...raw, reference: 'D-1' },
      { ...raw, reference: 'C-1', direction: 'CREDIT' },
      { ...raw, reference: 'D-2', amountMinor: 251 },
      { ...raw, reference: 'D-3', currency: 'EUR' },
    ] }));
  const payload = { refundId, statementEntryId: debit.id, reason: 'Débito conferido' };
  const mutate = (actor, action, details = payload, key = randomUUID()) =>
    sales.mutate({ actor, id: order.id, action, payload: details, key });
  await assert.rejects(mutate(treasury, 'reconcile'), { statusCode: 403 });
  await assert.rejects(mutate(remote, 'reconcile'), { statusCode: 404 });
  await assert.rejects(mutate(external, 'reconcile'), { statusCode: 404 });
  await assert.rejects(mutate(controller, 'reconcile', { ...payload, receiptId: 'R-1' }), { statusCode: 400 });
  for (const { id } of [credit, wrongAmount, wrongCurrency]) {
    await assert.rejects(mutate(controller, 'reconcile', { ...payload, statementEntryId: id }), { code: 'BANK_STATEMENT_REFUND_MISMATCH' });
  }
  const purchase = { id: randomUUID(), companyId: controller.companyId, branchId: controller.branchId, currency: 'BRL',
    payments: [{ id: 'P-1', status: 'RECORDED', amountMinor: 250 }] };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [purchase.id, purchase.companyId, purchase.branchId, purchase]);
  const bindPurchase = () => transaction(db, client => matchBankStatementEntry(client, controller,
    { statementEntryId: debit.id, purchase, paymentId: 'P-1' }));
  const key = randomUUID();
  const matched = await mutate(controller, 'reconcile', payload, key);
  assert.deepEqual(await mutate(controller, 'reconcile', payload, key), matched);
  await assert.rejects(bindPurchase(), { code: 'BANK_STATEMENT_ALREADY_MATCHED' });
  assert.equal(matched.refunds[0].reconciliation.refundId, refundId);
  assert.equal(matched.timeline.at(-1).targetType, 'REFUND');
  assert.deepEqual(matched.journal, order.journal);
  const entries = await listBankStatementEntries(db, controller);
  const matchedDebit = entries.find(({ id }) => id === debit.id);
  assert.equal(matchedDebit.matchedSaleId, order.id);
  assert.equal(matchedDebit.matchedRefundId, refundId);
  assert.equal(matchedDebit.matchedReceiptId, null);
  const auditRefund = await getBankStatementEntryDossier(db, controller, debit.id, { auditLink: '1', auditDocument: '1' });
  assert.equal(auditRefund.reconciliationHistory[0].documentType, 'SALE_REFUND');
  assert.equal(auditRefund.linkAudit.status, 'CONSISTENT');
  assert.equal(auditRefund.documentAudit.status, 'CONSISTENT');
  assert.equal(auditRefund.documentAudit.document.documentType, 'SALE_REFUND');
  assert.deepEqual(auditRefund.documentAudit.differences, []);
  const worklist = async () => (await listBankReconciliationWorklist(db, controller, { asOf: '2026-12-20', direction: 'DEBIT' })).lines;
  assert.ok(!(await worklist()).some(line => line.reference === refundId || line.statementEntryId === debit.id));
  const undo = { ...payload, version: 1, reason: 'Conferência refeita' };
  const attempts = await Promise.allSettled([mutate(controller, 'unreconcile', undo), mutate(controller, 'unreconcile', undo)]);
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.statusCode, 409);
  const undone = attempts.find(attempt => attempt.status === 'fulfilled').value;
  assert.equal(undone.refunds[0].reconciliationHistory[0].unmatchReason, undo.reason);
  assert.deepEqual((await worklist()).filter(line => line.reference === refundId || line.statementEntryId === debit.id)
    .map(({ source, amountMinor, ageDays }) => [source, amountMinor, ageDays]), [['CUSTOMER_REFUND', '250', 1], ['STATEMENT', '250', 1]]);
  const refunds = await listBankReconciliationWorklist(db, controller, { asOf: '2026-12-20', source: 'CUSTOMER_REFUND' });
  assert.deepEqual(refunds.lines.map(line => line.reference), [refundId]);
  await bindPurchase();
  await assert.rejects(mutate(controller, 'reconcile'), { code: 'BANK_STATEMENT_ALREADY_MATCHED' });
});

test('candidatos de conciliação filtram o pedido e a referência literal antes do limite', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const [{ id: statementEntryId }] = (await transaction(db, client => importBankStatement(client, treasury, {
    accountCode: 'B01', accountLabel: 'Conta de teste',
    entries: [{ reference: 'DEBITO', direction: 'DEBIT', currency: 'BRL', amountMinor: 100, postedOn: '2026-12-20' }],
  }))).entries;
  const common = { status: 'RECORDED', amountMinor: 100, occurredAt: '2026-12-20T12:00:00Z' };
  const addOrder = async (branchId, payments) => {
    const id = randomUUID();
    await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [id, treasury.companyId, branchId, { supplier: 'Teste', currency: 'BRL', payments }]);
    return id;
  };
  const crowded = await addOrder(treasury.branchId, Array.from({ length: 100 }, (_, position) => ({
    ...common, id: `COMUM-${position}`,
  })));
  const reference = 'Pedido_100%';
  const older = { ...common, occurredAt: '2026-12-10T12:00:00Z' };
  const similar = `${reference}-AJUSTE`;
  const target = await addOrder(treasury.branchId, [{ ...older, id: reference }, { ...older, id: 'PedidoX100Y' }, { ...older, id: similar }]);
  await addOrder(remote.branchId, [{ ...older, id: reference }]);

  const match = filters => listBankStatementMatchCandidates(db, controller, statementEntryId, filters);
  const first = await match();
  assert.equal(first.candidates.length, 100);
  assert.equal(first.truncated, true);
  assert.ok(first.candidates.every(row => row.documentId === crowded));
  const byReference = await match({ reference: '  pedido_100%  ' });
  assert.equal(byReference.truncated, false);
  assert.deepEqual(byReference.candidates.map(row => [row.documentId, row.reference]), [[target, reference], [target, similar]]);
  const byOrder = await match({ documentId: target.toUpperCase() });
  assert.deepEqual(new Set(byOrder.candidates.map(row => row.reference)), new Set([reference, 'PedidoX100Y', similar]));
  assert.deepEqual(await match({ reference, documentId: target }), byReference);
  assert.deepEqual((await match({ reference, documentId: crowded })).candidates, []);
  const exactFilters = { reference, documentId: target, source: 'SUPPLIER_PAYMENT', referenceMode: 'EXACT' };
  const exact = await match(exactFilters);
  assert.deepEqual(exact.candidates.map(row => [row.documentId, row.reference]), [[target, reference]]);
  assert.equal(exact.truncated, false);
  assert.deepEqual((await match({ ...exactFilters, reference: reference.toLowerCase() })).candidates, []);
  assert.deepEqual((await match({ ...exactFilters, source: 'CUSTOMER_REFUND' })).candidates, []);
  await assert.rejects(match({ reference: '\0' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_REFERENCE' });
  await assert.rejects(match({ documentId: 'invalid' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_DOCUMENT' });
  await assert.rejects(match({ referenceMode: 'EXACT' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_REFERENCE_MODE' });
  await assert.rejects(match({ source: 'STATEMENT' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_SOURCE' });
  await assert.rejects(listBankStatementMatchCandidates(db, remote, statementEntryId, { reference }),
    { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  await db.query("UPDATE erp_accounting_policy SET time_zone = 'America/Sao_Paulo' WHERE company_id = 'co'");
  const dateOrder = await addOrder(treasury.branchId, [
    { ...common, id: 'DIA-ANTERIOR', occurredAt: '2026-12-20T02:59:59Z' },
    { ...common, id: 'DIA-EXATO', occurredAt: '2026-12-20T03:00:00Z' },
    { ...common, id: 'DIA-SEGUINTE', occurredAt: '2026-12-21T03:00:00Z' },
    { ...common, id: 'SEM-DATA-VALIDA', occurredAt: '2026-13-01T03:00:00Z' },
  ]);
  const near = await match({ documentId: dateOrder, maxDays: '1' });
  assert.deepEqual(near.dateEvidence, { statementOn: '2026-12-20', timeZone: 'America/Sao_Paulo', maxDays: 1, candidateCount: '3' });
  assert.deepEqual(near.candidates.map(row => [row.reference, row.documentOn, row.daysFromStatement]),
    [['DIA-EXATO', '2026-12-20', 0], ['DIA-SEGUINTE', '2026-12-21', 1], ['DIA-ANTERIOR', '2026-12-19', -1]]);
  assert.deepEqual((await match({ documentId: dateOrder, maxDays: '0' })).candidates.map(row => row.reference), ['DIA-EXATO']);
  const oneDayBand = await match({ documentId: dateOrder, minDays: '1', maxDays: '1', competingLines: '1' });
  assert.deepEqual(oneDayBand.candidates.map(row => [row.reference, row.daysFromStatement]),
    [['DIA-SEGUINTE', 1], ['DIA-ANTERIOR', -1]]);
  assert.equal(oneDayBand.dateEvidence.minDays, 1);
  assert.equal(oneDayBand.dateEvidence.candidateCount, '2');
  assert.deepEqual((await match({ documentId: dateOrder, minDays: '1', datePosition: 'SAME_DAY' })).candidates, []);
  await assert.rejects(match({ minDays: '2', maxDays: '1' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_DATE_WINDOW' });
  assert.equal((await match({ documentId: dateOrder, dateEvidence: '1' })).candidates.at(-1).documentOn, null);
  for (const [datePosition, expected] of [['BEFORE', 'DIA-ANTERIOR'], ['SAME_DAY', 'DIA-EXATO'], ['AFTER', 'DIA-SEGUINTE']]) {
    const report = await match({ documentId: dateOrder, datePosition });
    assert.deepEqual(report.candidates.map(row => row.reference), [expected]);
    assert.equal(report.dateEvidence.datePosition, datePosition);
    assert.equal(report.dateEvidence.candidateCount, '1');
  }
  assert.deepEqual((await match({ documentId: dateOrder, datePosition: 'AFTER', through: '2026-12-20' })).candidates, []);
  assert.deepEqual((await match({ documentId: dateOrder, datePosition: 'BEFORE', maxDays: '0' })).candidates, []);
  const limited = await match({ maxDays: '0' });
  assert.equal(limited.dateEvidence.candidateCount, '101');
  assert.equal(limited.truncated, true);
  await assert.rejects(match({ maxDays: '367' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_DATE_WINDOW' });
  await assert.rejects(match({ datePosition: 'ALL' }), { code: 'INVALID_BANK_MATCH_CANDIDATE_DATE_POSITION' });
});

test('fila de conciliação valida autorização, data e filtros antes da consulta', async () => {
  const db = { query() { assert.fail('Parâmetros inválidos não consultam o banco'); } };
  const actor = { role: 'controller' };
  await assert.rejects(listBankReconciliationWorklist(db, { role: 'requester' }, { asOf: '2026-12-20' }),
    { code: 'BANK_WORKLIST_ACCESS_DENIED' });
  for (const filters of [{ asOf: '2026-02-29' }, { limit: '1000' }, { limit: 0 }, { currency: 'usd' }, { direction: 'BOTH' },
    { from: '' }, { from: '2026-02-29' }, { from: '2026-12-21' }, { from: ['2026-12-18'] },
    { to: '' }, { to: '2026-02-29' }, { to: '2026-12-21' }, { to: ['2026-12-18'] }, { from: '2026-12-19', to: '2026-12-18' },
    { ageBucket: 'DAYS_7_60' }, { ageBucket: ['DAYS_0_7'] }, { source: 'ALL' }, { source: ['STATEMENT'] },
    { accountCode: 'b01' }, { accountCode: '' }, { accountCode: ['B01'] },
    { reference: ['D-01'] }, { reference: 'A'.repeat(121) }, { reference: '\0' },
    { receiptId: '' }, { receiptId: 'invalido' }, { receiptId: [randomUUID()] },
    { documentId: 'invalido' }, { documentId: [randomUUID()] }]) {
    await assert.rejects(listBankReconciliationWorklist(db, actor, { asOf: '2026-12-20', ...filters }),
      { code: 'INVALID_BANK_WORKLIST_FILTER' });
  }
  for (const cursor of ['', '%', ['eA'], 'eA', Buffer.from(JSON.stringify(['2026-12-20', 'ALL', 'REF', randomUUID()])).toString('base64url')]) {
    await assert.rejects(listBankReconciliationWorklist(db, actor, { asOf: '2026-12-20', cursor }),
      { code: 'INVALID_BANK_WORKLIST_CURSOR' });
  }
});

test('fila confronta fontes atuais por moeda e idade local com totais exatos e escopo de filial', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const amountMinor = Number.MAX_SAFE_INTEGER;
  const postedOn = '2026-12-18';
  const upload = (actor, entries) => transaction(db, client => importBankStatement(client, actor,
    { accountCode: 'B01', accountLabel: 'Conta de teste', entries }));
  const base = { postedOn, currency: 'BRL', amountMinor, direction: 'DEBIT' };
  const { entries: [matched, firstPending], receipt: bankReceipt } = await upload(treasury, [
    { ...base, reference: 'D-QUITADO' },
    { ...base, reference: 'D-01' },
    { ...base, reference: 'D-02' },
    { ...base, reference: 'C-01', direction: 'CREDIT', currency: 'USD', amountMinor: 500 },
    { ...base, reference: 'D-FUTURO', postedOn: '2026-12-22' },
  ]);
  await upload({ ...remote, role: 'treasury' }, [{ ...base, reference: 'OUTRA-FILIAL' }]);
  const purchase = {
    id: randomUUID(), companyId: treasury.companyId, branchId: treasury.branchId, currency: 'BRL', payments: [
      { id: 'P-01', invoiceId: 'FAT-1', status: 'RECORDED', amountMinor: 50, occurredAt: '2026-12-20T01:00:00Z' },
      { id: 'P-QUITADO', status: 'RECORDED', amountMinor, occurredAt: '2026-12-20T01:00:00Z' },
      { id: 'P-ESTORNADO', status: 'REVERSED', amountMinor: 100, occurredAt: '2026-12-18T17:00:00Z' },
    ],
  };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [purchase.id, purchase.companyId, purchase.branchId, purchase]);
  await transaction(db, client => matchBankStatementEntry(client, controller,
    { statementEntryId: matched.id, purchase, paymentId: 'P-QUITADO' }));
  purchase.payments[1].status = 'RECONCILED';
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchase.id, purchase]);
  const receipts = [
    { id: 'C-ERP', invoiceId: 'FAT-1', amountMinor: 500, occurredAt: '2026-12-19T02:30:00Z' },
    { id: 'C-CONCILIADO', amountMinor: 400, occurredAt: '2026-12-19T10:00:00Z', reconciliation: { statementEntryId: randomUUID() } },
    { id: 'C-FUTURO', amountMinor: 999, occurredAt: '2026-12-20T03:00:00Z' },
  ];
  await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4), ($5,$6,$3,$4)',
    [randomUUID(), controller.companyId, controller.branchId, { currency: 'USD', receipts }, randomUUID(), external.companyId]);
  const asOf = '2026-12-19';
  await transaction(db, async client => {
    await client.query('SAVEPOINT bank_candidate_coverage');
    const report = { ...purchase, payments: [...purchase.payments,
      { ...purchase.payments[0], id: 'P-MULTI', amountMinor }] };
    await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchase.id, report]);
    const coverage = await listBankReconciliationWorklist(client, treasury, { asOf, candidateCoverage: '1', limit: '1' });
    assert.deepEqual(coverage.candidateSummary, { none: '1', unique: '1', multiple: '1' });
    const multiple = await exportBankReconciliationWorklist(client, treasury, { asOf, candidateState: 'MULTIPLE', limit: '1' });
    assert.deepEqual(multiple.lines.map(row => [row.reference, row.candidateCount, row.candidateState]), [['P-MULTI', '2', 'MULTIPLE']]);
    assert.deepEqual(multiple.candidateSummary, coverage.candidateSummary);
    const unique = await listBankReconciliationWorklist(client, treasury, { asOf, candidateState: 'UNIQUE' });
    assert.deepEqual(unique.lines.map(row => [row.reference, row.candidateCount]), [['C-ERP', '1']]);
    const byDocumentDate = await exportBankReconciliationWorklist(client, treasury, { asOf, candidateMaxDays: '0' });
    assert.deepEqual(byDocumentDate.candidateSummary, { none: '2', unique: '1', multiple: '0' });
    assert.equal(byDocumentDate.filters.candidateMaxDays, 0);
    assert.equal(byDocumentDate.lines.find(row => row.reference === 'P-MULTI').candidateCount, '0');
    assert.equal(byDocumentDate.lines.find(row => row.reference === 'C-ERP').candidateCount, '1');
    assert.deepEqual((await listBankReconciliationWorklist(client, remote, { asOf, candidateState: 'MULTIPLE' })).lines, []);

    const statementSelection = { asOf, candidatePerspective: 'STATEMENT', receiptId: bankReceipt.id, limit: '1' };
    const statementPage = await exportBankReconciliationWorklist(client, treasury, statementSelection);
    assert.deepEqual(statementPage.candidateSummary, { none: '0', unique: '3', multiple: '0' });
    assert.deepEqual(statementPage.lines.map(row => [row.reference, row.candidateCount]), [['C-01', '1']]);
    assert.equal(statementPage.filters.source, 'STATEMENT');
    assert.equal(statementPage.filters.candidatePerspective, 'STATEMENT');
    assert.ok(statementPage.nextCursor);
    const nextStatementPage = await listBankReconciliationWorklist(client, treasury, { ...statementSelection, cursor: statementPage.nextCursor });
    assert.deepEqual(nextStatementPage.lines.map(row => [row.reference, row.candidateState]), [['D-01', 'UNIQUE']]);
    assert.deepEqual(nextStatementPage.candidateSummary, statementPage.candidateSummary);
    const overlaps = await exportBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateOverlap: 'SHARED' });
    assert.deepEqual(overlaps.candidateOverlapSummary, { none: '0', shared: '2', exclusive: '1' });
    assert.equal(overlaps.filters.candidateOverlap, 'SHARED');
    assert.deepEqual(overlaps.lines.map(row => [row.reference, row.candidateCount, row.sharedCandidateCount, row.candidateOverlap]),
      [['D-01', '1', '1', 'SHARED']]);
    const nextOverlap = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateOverlap: 'SHARED', cursor: overlaps.nextCursor });
    assert.deepEqual(nextOverlap.lines.map(row => row.reference), ['D-02']);
    assert.deepEqual(nextOverlap.candidateOverlapSummary, overlaps.candidateOverlapSummary);
    const overlapAmounts = await exportBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateOverlap: 'SHARED', candidateAmounts: '1' });
    assert.equal(overlapAmounts.filters.candidateAmounts, '1');
    assert.equal(overlapAmounts.lines.length, 1);
    const brlDebitAmount = String(BigInt(amountMinor) * 2n);
    assert.deepEqual(overlapAmounts.candidateAmounts, [
      { kind: 'AVAILABILITY', category: 'UNIQUE', currency: 'BRL', direction: 'DEBIT', count: '2', amountMinor: brlDebitAmount },
      { kind: 'AVAILABILITY', category: 'UNIQUE', currency: 'USD', direction: 'CREDIT', count: '1', amountMinor: '500' },
      { kind: 'OVERLAP', category: 'SHARED', currency: 'BRL', direction: 'DEBIT', count: '2', amountMinor: brlDebitAmount },
      { kind: 'OVERLAP', category: 'EXCLUSIVE', currency: 'USD', direction: 'CREDIT', count: '1', amountMinor: '500' },
    ]);
    const documentAmounts = await listBankReconciliationWorklist(client, treasury, { asOf, candidateAmounts: '1', candidateState: 'MULTIPLE' });
    assert.deepEqual(documentAmounts.candidateAmounts, [
      { kind: 'AVAILABILITY', category: 'MULTIPLE', currency: 'BRL', direction: 'DEBIT', count: '1', amountMinor: String(amountMinor) },
      { kind: 'AVAILABILITY', category: 'NONE', currency: 'BRL', direction: 'DEBIT', count: '1', amountMinor: '50' },
      { kind: 'AVAILABILITY', category: 'UNIQUE', currency: 'USD', direction: 'CREDIT', count: '1', amountMinor: '500' },
    ]);
    const exclusiveOverlap = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateOverlap: 'EXCLUSIVE' });
    assert.deepEqual(exclusiveOverlap.lines.map(row => [row.reference, row.sharedCandidateCount]), [['C-01', '0']]);
    const narrowedOverlap = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateOverlap: 'SHARED', reference: 'D-01' });
    assert.deepEqual(narrowedOverlap.candidateOverlapSummary, { none: '0', shared: '1', exclusive: '0' });
    assert.equal(narrowedOverlap.lines[0].sharedCandidateCount, '1');
    const noOverlap = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateOverlap: 'SHARED', candidateMaxDays: '0' });
    assert.deepEqual(noOverlap.candidateOverlapSummary, { none: '2', shared: '0', exclusive: '1' });
    assert.deepEqual(noOverlap.lines, []);
    const sameDay = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, limit: '5', candidateMaxDays: '0' });
    assert.deepEqual(sameDay.candidateSummary, { none: '2', unique: '1', multiple: '0' });
    assert.deepEqual(sameDay.lines.map(row => [row.reference, row.candidateCount]), [['C-01', '1'], ['D-01', '0'], ['D-02', '0']]);
    const gapSelection = { ...statementSelection, candidateMaxDays: '0', candidateGap: 'ALL' };
    const gapPage = await exportBankReconciliationWorklist(client, treasury, gapSelection);
    assert.deepEqual(gapPage.candidateGapSummary, { outsideWindow: '2', noCompatibleDocument: '0' });
    assert.deepEqual(gapPage.lines.map(row => [row.reference, row.candidateGap]), [['D-01', 'OUTSIDE_WINDOW']]);
    assert.equal(gapPage.filters.candidateGap, 'ALL');
    const gapNext = await listBankReconciliationWorklist(client, treasury, { ...gapSelection, cursor: gapPage.nextCursor });
    assert.deepEqual(gapNext.lines.map(row => [row.reference, row.candidateGap]), [['D-02', 'OUTSIDE_WINDOW']]);
    assert.deepEqual(gapNext.candidateGapSummary, gapPage.candidateGapSummary);
    const noCompatible = await listBankReconciliationWorklist(client, treasury, { ...gapSelection, candidateGap: 'NO_COMPATIBLE_DOCUMENT' });
    assert.deepEqual(noCompatible.lines, []);
    assert.deepEqual(noCompatible.candidateGapSummary, gapPage.candidateGapSummary);
    const afterSelection = { ...statementSelection, candidateDatePosition: 'AFTER', candidateOverlap: 'SHARED' };
    const afterStatement = await exportBankReconciliationWorklist(client, treasury, afterSelection);
    assert.equal(afterStatement.filters.candidateDatePosition, 'AFTER');
    assert.deepEqual(afterStatement.candidateSummary, { none: '1', unique: '2', multiple: '0' });
    assert.deepEqual(afterStatement.candidateOverlapSummary, { none: '1', shared: '2', exclusive: '0' });
    assert.deepEqual(afterStatement.lines.map(row => [row.reference, row.sharedCandidateCount]), [['D-01', '1']]);
    const afterPageTwo = await listBankReconciliationWorklist(client, treasury, { ...afterSelection, cursor: afterStatement.nextCursor });
    assert.deepEqual(afterPageTwo.lines.map(row => row.reference), ['D-02']);
    assert.deepEqual(afterPageTwo.candidateSummary, afterStatement.candidateSummary);
    const beforeGap = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, candidateDatePosition: 'BEFORE', candidateGap: 'OUTSIDE_WINDOW' });
    assert.deepEqual(beforeGap.candidateGapSummary, { outsideWindow: '3', noCompatibleDocument: '0' });
    const afterDocuments = await listBankReconciliationWorklist(client, treasury,
      { asOf: '2026-12-22', documentId: purchase.id, candidateDatePosition: 'AFTER', candidateMaxDays: '1' });
    assert.deepEqual(afterDocuments.lines.map(row => [row.reference, row.candidateCount]), [['P-01', '0'], ['P-MULTI', '2']]);
    const matchingSelection = {
      nearDate: '2026-12-19', datePosition: 'AFTER', maxDays: '1', status: 'UNMATCHED',
      currency: 'BRL', direction: 'DEBIT', amountMinor: String(amountMinor), limit: '1',
    };
    const matchingStatements = await exportBankStatementRegistry(client, controller, matchingSelection);
    assert.equal(matchingStatements.filters.datePosition, 'AFTER');
    assert.equal(matchingStatements.summary[0].count, '2');
    assert.ok(matchingStatements.nextCursor);
    const nextMatchingStatements = await exportBankStatementRegistry(client, controller,
      { ...matchingSelection, cursor: matchingStatements.nextCursor });
    assert.deepEqual(nextMatchingStatements.summary, matchingStatements.summary);
    assert.deepEqual([...matchingStatements.entries, ...nextMatchingStatements.entries].map(row => row.reference).sort(),
      ['D-01', 'D-02']);
    const beforeDocuments = await listBankReconciliationWorklist(client, treasury,
      { asOf: '2026-12-22', documentId: purchase.id, candidateDatePosition: 'BEFORE' });
    assert.deepEqual(beforeDocuments.lines.map(row => [row.reference, row.candidateCount]), [['P-01', '0'], ['P-MULTI', '1']]);
    report.payments.push({ ...purchase.payments[0], id: 'P-FUTURO', amountMinor, occurredAt: '2026-12-20T03:00:00Z' });
    await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchase.id, report]);
    const followingDay = await listBankReconciliationWorklist(client, treasury, { ...statementSelection, asOf: '2026-12-20', candidateState: 'MULTIPLE' });
    assert.deepEqual(followingDay.lines.map(row => [row.reference, row.candidateCount]), [['D-01', '2']]);
    assert.deepEqual(followingDay.candidateSummary, { none: '0', unique: '1', multiple: '2' });
    const details = await listBankStatementMatchCandidates(client, controller, firstPending.id, { through: asOf });
    assert.deepEqual(details.candidates.map(row => row.reference), ['P-MULTI']);
    assert.equal(details.dateEvidence.through, asOf);
    assert.equal(details.candidates[0].competingLineCount, undefined);
    const competing = await listBankStatementMatchCandidates(client, controller, firstPending.id,
      { through: asOf, maxDays: '1', competingLines: '1' });
    assert.deepEqual(competing.candidates.map(row => [row.reference, row.competingLineCount]), [['P-MULTI', '1']]);
    const [line] = competing.candidates[0].competingLines;
    assert.deepEqual(line, { id: nextOverlap.lines[0].statementEntryId, accountCode: 'B01', postedOn, reference: 'D-02' });
    const wideCompetition = { through: '2026-12-22', competition: 'SHARED', reference: 'P-MULTI' };
    const wideDetails = await listBankStatementMatchCandidates(client, controller, firstPending.id, wideCompetition);
    assert.deepEqual(wideDetails.candidates[0].competingLines.map(row => row.reference), ['D-02', 'D-FUTURO']);
    const laterDetails = await listBankStatementMatchCandidates(client, controller, firstPending.id,
      { ...wideCompetition, datePosition: 'AFTER' });
    assert.deepEqual(laterDetails.candidates[0].competingLines, [line]);
    const sharedDetails = await listBankStatementMatchCandidates(client, controller, firstPending.id,
      { through: asOf, maxDays: '1', competition: 'SHARED' });
    assert.deepEqual(sharedDetails, { ...competing, competition: 'SHARED' });
    const oneDayCompetition = await listBankStatementMatchCandidates(client, controller, firstPending.id,
      { through: asOf, minDays: '1', maxDays: '1', competition: 'SHARED' });
    assert.deepEqual(oneDayCompetition, { ...sharedDetails, dateEvidence: { ...sharedDetails.dateEvidence, minDays: 1 } });
    const exclusiveDetails = await listBankStatementMatchCandidates(client, controller, firstPending.id,
      { through: asOf, maxDays: '1', competition: 'EXCLUSIVE' });
    assert.deepEqual(exclusiveDetails.candidates, []);
    assert.equal(exclusiveDetails.dateEvidence.candidateCount, '0');
    const creditDetails = await listBankStatementMatchCandidates(client, controller, sameDay.lines[0].statementEntryId,
      { through: asOf, maxDays: '0', competition: 'EXCLUSIVE' });
    assert.deepEqual(creditDetails.candidates.map(row => [row.competingLineCount, row.competingLines]), [['0', []]]);
    assert.equal(creditDetails.dateEvidence.candidateCount, '1');
    await assert.rejects(listBankStatementMatchCandidates(client, controller, firstPending.id, { competition: 'ALL' }),
      { code: 'INVALID_BANK_MATCH_CANDIDATE_COMPETITION' });
    await assert.rejects(listBankStatementMatchCandidates(client, remote, firstPending.id, { competingLines: '1' }),
      { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
    const oneDay = await listBankReconciliationWorklist(client, treasury,
      { ...statementSelection, asOf: '2026-12-20', reference: 'D-01', candidateMaxDays: '1' });
    const oneDayDetails = await listBankStatementMatchCandidates(client, controller, firstPending.id, { through: '2026-12-20', maxDays: '1' });
    assert.equal(oneDay.lines[0].candidateCount, oneDayDetails.dateEvidence.candidateCount);
    assert.deepEqual(oneDayDetails.candidates.map(row => row.reference), ['P-MULTI']);
    const remoteStatementPage = await listBankReconciliationWorklist(client, remote, { asOf, candidatePerspective: 'STATEMENT', candidateState: 'NONE' });
    assert.deepEqual(remoteStatementPage.lines.map(row => [row.reference, row.candidateCount]), [['OUTRA-FILIAL', '0']]);
    const remoteGapPage = await listBankReconciliationWorklist(client, remote,
      { asOf, candidatePerspective: 'STATEMENT', candidateMaxDays: '0', candidateGap: 'ALL' });
    assert.deepEqual(remoteGapPage.lines.map(row => [row.reference, row.candidateGap]), [['OUTRA-FILIAL', 'NO_COMPATIBLE_DOCUMENT']]);
    await client.query('ROLLBACK TO SAVEPOINT bank_candidate_coverage');
  });
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, candidateState: 'INVALID' }),
    { code: 'INVALID_BANK_WORKLIST_CANDIDATE_COVERAGE' });
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, candidateDatePosition: 'ALL' }),
    { code: 'INVALID_BANK_WORKLIST_CANDIDATE_DATE_POSITION' });
  await assert.rejects(readBankStatementRegistry(null, treasury, { datePosition: 'BEFORE' }),
    { code: 'INVALID_BANK_STATEMENT_DATE_POSITION' });
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, candidateOverlap: 'SHARED' }),
    { code: 'INVALID_BANK_WORKLIST_CANDIDATE_OVERLAP' });
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, candidateGap: 'ALL', candidatePerspective: 'STATEMENT' }),
    { code: 'INVALID_BANK_WORKLIST_CANDIDATE_GAP' });
  for (const candidateMaxDays of ['367', '-1', '01', ['0']]) {
    await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, candidateMaxDays }),
      { code: 'INVALID_BANK_WORKLIST_CANDIDATE_DATE_WINDOW' });
  }
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, candidatePerspective: 'STATEMENT', source: 'SUPPLIER_PAYMENT' }),
    { code: 'INVALID_BANK_WORKLIST_CANDIDATE_PERSPECTIVE' });
  const { summary, agingBuckets, lines, truncated } = await listBankReconciliationWorklist(db, treasury, { asOf, limit: '1' });
  assert.equal(truncated, true);
  assert.equal(lines.length, 1);
  assert.deepEqual(summary, [
    { currency: 'BRL', direction: 'DEBIT', source: 'STATEMENT', count: '2', amountMinor: '18014398509481982' },
    { currency: 'BRL', direction: 'DEBIT', source: 'SUPPLIER_PAYMENT', count: '1', amountMinor: '50' },
    { currency: 'USD', direction: 'CREDIT', source: 'CUSTOMER_RECEIPT', count: '1', amountMinor: '500' },
    { currency: 'USD', direction: 'CREDIT', source: 'STATEMENT', count: '1', amountMinor: '500' },
  ]);
  assert.deepEqual(agingBuckets, summary.map(row => ({ ...row, bucket: 'DAYS_0_7' })));
  const currencySelection = { asOf, limit: 1, currencyTotals: '1' };
  const currencyPage = await listBankReconciliationWorklist(db, treasury, currencySelection);
  assert.deepEqual(currencyPage.currencyTotals, [
    { currency: 'BRL', creditCount: '0', debitCount: '3', creditMinor: '0', debitMinor: '18014398509482032', netMinor: '-18014398509482032' },
    { currency: 'USD', creditCount: '2', debitCount: '0', creditMinor: '1000', debitMinor: '0', netMinor: '1000' },
  ]);
  const currencyNext = { ...currencySelection, cursor: currencyPage.nextCursor };
  const currencyNextPage = await listBankReconciliationWorklist(db, treasury, currencyNext);
  assert.deepEqual(currencyNextPage.currencyTotals, currencyPage.currencyTotals);
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, currencyNext), {
    schemaVersion: 1, ...currencyNextPage,
    filters: { ...currencyNext, currency: null, direction: null, source: null, accountCode: null, ageBucket: null },
  });
  const filteredCurrencyPage = await listBankReconciliationWorklist(db, treasury, { ...currencySelection, ageBucket: 'DAYS_8_30' });
  assert.deepEqual(filteredCurrencyPage.currencyTotals, []);
  assert.deepEqual(filteredCurrencyPage.agingBuckets, agingBuckets);
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, currencyTotals: '0' }),
    { code: 'INVALID_BANK_WORKLIST_CURRENCY_TOTALS' });
  const range = { asOf, currency: 'BRL', minAmountMinor: '9007199254740991', maxAmountMinor: '9007199254740991', limit: 1 };
  const ranged = await listBankReconciliationWorklist(db, treasury, range);
  assert.deepEqual(ranged.lines.map(row => row.reference), ['D-01']);
  assert.deepEqual(ranged.summary, [summary[0]]);
  assert.deepEqual(ranged.agingBuckets, [agingBuckets[0]]);
  const rangedNext = await exportBankReconciliationWorklist(db, treasury, { ...range, cursor: ranged.nextCursor });
  assert.deepEqual(rangedNext.lines.map(row => row.reference), ['D-02']);
  assert.equal(rangedNext.filters.minAmountMinor, range.minAmountMinor);
  assert.equal(rangedNext.filters.maxAmountMinor, range.maxAmountMinor);
  assert.deepEqual(rangedNext.summary, ranged.summary);
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { asOf, minAmountMinor: '9007199254740992' })).lines, []);
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { asOf, maxAmountMinor: '50' })).lines.map(row => row.reference), ['P-01']);
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, minAmountMinor: '51', maxAmountMinor: '50' }),
    { code: 'INVALID_BANK_WORKLIST_AMOUNT_RANGE' });
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, maxAmountMinor: '50.1' }),
    { code: 'INVALID_BANK_WORKLIST_AMOUNT_RANGE' });
  const whole = await listBankReconciliationWorklist(db, treasury, { asOf });
  const collected = [];
  let cursor;
  for (let page = 0; page < whole.lines.length; page++) {
    const selection = { asOf, limit: '1', cursor };
    const report = await listBankReconciliationWorklist(db, treasury, selection);
    assert.deepEqual(report.summary, summary);
    assert.deepEqual(report.agingBuckets, agingBuckets);
    assert.equal(report.lines.length, 1);
    collected.push(...report.lines);
    if (cursor) {
      const exported = await exportBankReconciliationWorklist(db, treasury, selection);
      assert.deepEqual(exported, { schemaVersion: 1, ...report, filters: { asOf, currency: null, direction: null, source: null,
        accountCode: null, ageBucket: null, limit: 1, cursor } });
    }
    cursor = report.nextCursor;
  }
  assert.equal(cursor, undefined);
  assert.deepEqual(collected, whole.lines);
  const credits = await listBankReconciliationWorklist(db, controller, { asOf, currency: 'USD', direction: 'CREDIT' });
  assert.equal(credits.truncated, false);
  assert.deepEqual(credits.lines.map(({ reference, recordedOn, ageDays }) => [reference, recordedOn, ageDays]),
    [['C-ERP', '2026-12-18', 1], ['C-01', '2026-12-18', 1]]);
  assert.deepEqual(credits.agingBuckets, agingBuckets.filter(row => row.currency === 'USD' && row.direction === 'CREDIT'));
  const day = { asOf, from: asOf };
  const singleDay = await listBankReconciliationWorklist(db, treasury, day);
  assert.deepEqual(singleDay.lines.map(({ reference, recordedOn, ageDays }) => [reference, recordedOn, ageDays]), [['P-01', asOf, 0]]);
  assert.deepEqual(singleDay.summary, [summary[1]]);
  assert.deepEqual(singleDay.agingBuckets, [agingBuckets[1]]);
  const earlierDay = { asOf, from: postedOn, to: postedOn };
  const earlier = await listBankReconciliationWorklist(db, treasury, earlierDay);
  assert.deepEqual(earlier.lines.map(line => line.reference).sort(), ['C-01', 'C-ERP', 'D-01', 'D-02']);
  assert.ok(earlier.lines.every(line => line.recordedOn === postedOn && line.ageDays === 1));
  assert.deepEqual(earlier.summary, [summary[0], summary[2], summary[3]]);
  const exactAge = { asOf, source: 'STATEMENT', minAgeDays: '1', maxAgeDays: '1', limit: 1 };
  const firstAgePage = await listBankReconciliationWorklist(db, treasury, exactAge);
  assert.equal(firstAgePage.truncated, true);
  assert.equal(firstAgePage.lines[0].ageDays, 1);
  assert.deepEqual(firstAgePage.summary, [summary[0], summary[3]]);
  assert.deepEqual(firstAgePage.agingBuckets, [agingBuckets[0], agingBuckets[3]]);
  const nextAgeSelection = { ...exactAge, cursor: firstAgePage.nextCursor };
  const nextAgePage = await listBankReconciliationWorklist(db, treasury, nextAgeSelection);
  assert.equal(nextAgePage.lines[0].ageDays, 1);
  assert.notEqual(nextAgePage.lines[0].statementEntryId, firstAgePage.lines[0].statementEntryId);
  assert.deepEqual(nextAgePage.summary, firstAgePage.summary);
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, nextAgeSelection), {
    schemaVersion: 1, ...nextAgePage, filters: { ...nextAgeSelection, minAgeDays: 1, maxAgeDays: 1,
      currency: null, direction: null, accountCode: null, ageBucket: null },
  });
  assert.deepEqual(await listBankReconciliationWorklist(db, treasury, { asOf, maxAgeDays: '0' }), singleDay);
  for (const filters of [{ minAgeDays: '2', maxAgeDays: '1' }, { maxAgeDays: '1.5' }, { minAgeDays: ['1', '2'] }]) {
    await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, ...filters }),
      { code: 'INVALID_BANK_WORKLIST_AGE_RANGE' });
  }
  assert.deepEqual(earlier.agingBuckets, [agingBuckets[0], agingBuckets[2], agingBuckets[3]]);
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, earlierDay), {
    schemaVersion: 1, ...earlier,
    filters: { ...earlierDay, currency: null, direction: null, source: null, accountCode: null, ageBucket: null, limit: 50 },
  });
  const documentQueue = await listBankReconciliationWorklist(db, treasury, { asOf, documentId: purchase.id.toUpperCase() });
  assert.deepEqual(documentQueue, singleDay);
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, { asOf, documentId: purchase.id.toUpperCase() }), {
    schemaVersion: 1, ...documentQueue,
    filters: { asOf, documentId: purchase.id, currency: null, direction: null, source: null, accountCode: null, ageBucket: null, limit: 50 },
  });
  assert.deepEqual((await listBankReconciliationWorklist(db, remote, { asOf, documentId: purchase.id })).lines, []);
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { asOf, documentId: purchase.id, source: 'STATEMENT' })).lines, []);
  const invoiceSelection = { asOf, documentId: purchase.id, invoiceId: 'FAT-1', candidateCoverage: '1' };
  const invoicePage = await listBankReconciliationWorklist(db, treasury, invoiceSelection);
  assert.deepEqual(invoicePage.lines.map(row => [row.reference, row.invoiceId, row.candidateState]), [['P-01', 'FAT-1', 'NONE']]);
  assert.deepEqual(invoicePage.candidateSummary, { none: '1', unique: '0', multiple: '0' });
  assert.equal((await exportBankReconciliationWorklist(db, treasury, invoiceSelection)).filters.invoiceId, 'FAT-1');
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { ...invoiceSelection, invoiceId: 'FAT' })).lines, []);
  assert.deepEqual((await listBankReconciliationWorklist(db, remote, invoiceSelection)).lines, []);
  const customerInvoice = await listBankReconciliationWorklist(db, treasury, { asOf, invoiceId: 'FAT-1', source: 'CUSTOMER_RECEIPT' });
  assert.deepEqual(customerInvoice.lines.map(row => row.reference), ['C-ERP']);
  await assert.rejects(listBankReconciliationWorklist(null, treasury, { asOf, invoiceId: '  ' }),
    { code: 'INVALID_BANK_WORKLIST_FILTER' });
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, day), {
    schemaVersion: 1, ...singleDay, filters: { ...day, currency: null, direction: null, source: null, accountCode: null, ageBucket: null, limit: 50 },
  });
  const statements = await listBankReconciliationWorklist(db, treasury, {
    asOf, currency: 'BRL', direction: 'DEBIT', source: 'STATEMENT', ageBucket: 'DAYS_0_7', limit: 1,
  });
  assert.equal(statements.truncated, true);
  assert.deepEqual(statements.lines.map(line => line.reference), ['D-01']);
  assert.deepEqual(statements.summary, [summary[0]]);
  assert.deepEqual(statements.agingBuckets, [agingBuckets[0]]);
  const statementFilters = { asOf, currency: 'BRL', direction: 'DEBIT', source: 'STATEMENT', ageBucket: 'DAYS_0_7' };
  const evidence = await exportBankReconciliationWorklist(db, treasury, { ...statementFilters, limit: '1' });
  assert.deepEqual(JSON.parse(JSON.stringify(evidence)), { schemaVersion: 1, ...statements, filters: { ...statementFilters, accountCode: null, limit: 1 } });
  const remoteEvidence = await exportBankReconciliationWorklist(db, remote, { asOf });
  assert.deepEqual(remoteEvidence.lines.map(line => line.reference), ['OUTRA-FILIAL']);
  assert.deepEqual(remoteEvidence.filters, { asOf, currency: null, direction: null, source: null, accountCode: null, ageBucket: null, limit: 50 });
  await assert.rejects(exportBankReconciliationWorklist(db, { ...treasury, role: 'requester' }, { asOf }),
    { code: 'BANK_WORKLIST_ACCESS_DENIED' });
  const olderPayments = await listBankReconciliationWorklist(db, treasury, { asOf, source: 'SUPPLIER_PAYMENT', ageBucket: 'DAYS_8_30' });
  assert.deepEqual(olderPayments.lines, []);
  assert.deepEqual(olderPayments.summary, []);
  assert.deepEqual(olderPayments.agingBuckets, [agingBuckets[1]]);
  const receiptsOnly = await listBankReconciliationWorklist(db, treasury, { asOf, source: 'CUSTOMER_RECEIPT' });
  assert.deepEqual(receiptsOnly.lines.map(line => line.reference), ['C-ERP']);
  assert.deepEqual((await listBankReconciliationWorklist(db, remote, { asOf })).lines.map(line => line.reference), ['OUTRA-FILIAL']);
  assert.deepEqual((await listBankReconciliationWorklist(db, external, { asOf })).lines.map(line => line.reference), ['C-ERP']);
  assert.deepEqual((await listBankReconciliationWorklist(db, remote, { asOf, currency: 'USD' })).agingBuckets, []);

  await transaction(db, client => importBankStatement(client, treasury, {
    accountCode: 'B02', accountLabel: 'Segunda conta', entries: [
      { ...base, reference: 'D-OUTRA-CONTA', postedOn: '2026-11-24' },
    ],
  }));
  const accountFilters = { asOf, limit: 1, accountCode: 'B01', ageBucket: 'DAYS_0_7' };
  const accountReport = await listBankReconciliationWorklist(db, treasury, accountFilters);
  assert.deepEqual(accountReport.summary, [summary[0], summary[3]]);
  assert.deepEqual(accountReport.agingBuckets, [agingBuckets[0], agingBuckets[3]]);
  assert.deepEqual(accountReport.lines.map(row => [row.reference, row.accountCode]), [['C-01', 'B01']]);
  assert.equal(accountReport.truncated, true);
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, accountFilters), {
    schemaVersion: 1, ...accountReport, filters: { currency: null, direction: null, source: null, ...accountFilters },
  });
  for (const [actor, filters] of [[treasury, { accountCode: 'B01', source: 'CUSTOMER_RECEIPT' }],
    [treasury, { accountCode: 'B99' }], [remote, { accountCode: 'B02' }], [external, { accountCode: 'B01' }]]) {
    assert.deepEqual(await listBankReconciliationWorklist(db, actor, { asOf, ...filters }),
      { asOf, summary: [], agingBuckets: [], lines: [], truncated: false });
  }

  const referenceFilters = { ...accountFilters, reference: ' d-0 ' };
  const referenceReport = await listBankReconciliationWorklist(db, treasury, referenceFilters);
  assert.deepEqual(referenceReport.lines.map(row => row.reference), ['D-01']);
  assert.equal(referenceReport.truncated, true);
  assert.deepEqual(referenceReport.summary, [summary[0]]);
  assert.deepEqual(referenceReport.agingBuckets, [agingBuckets[0]]);
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, referenceFilters), {
    schemaVersion: 1, ...referenceReport, filters: { currency: null, direction: null, source: null, ...referenceFilters, reference: 'd-0' },
  });
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { asOf, reference: 'c-' })).lines.map(row => row.reference), ['C-01']);
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { asOf, reference: 'c-', source: 'CUSTOMER_RECEIPT' })).lines, []);
  assert.deepEqual((await listBankReconciliationWorklist(db, remote, referenceFilters)).lines, []);
  assert.deepEqual((await listBankReconciliationWorklist(db, treasury, { asOf, reference: 'D-_' })).lines, []);
});

test('as faixas da conciliação cobrem seus dias limite sem depender da página', { skip: !url }, async t => {
  const { db, treasury } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const asOf = '2026-12-19';
  const entries = ['2026-12-19', '2026-12-12', '2026-12-11', '2026-11-19', '2026-11-18', '2026-10-20', '2026-10-19']
    .map((postedOn, index) => ({ postedOn, reference: `A-${index}`, currency: 'BRL', direction: 'CREDIT', amountMinor: index + 1 }));
  await transaction(db, client => importBankStatement(client, treasury, { accountCode: 'B01', accountLabel: 'Conta de teste', entries }));
  const { agingBuckets, lines, truncated } = await listBankReconciliationWorklist(db, treasury, { asOf, limit: 1 });
  assert.equal(truncated, true);
  assert.equal(lines.length, 1);
  assert.deepEqual(agingBuckets.map(({ bucket, count, amountMinor }) => [bucket, count, amountMinor]), [
    ['DAYS_0_7', '2', '3'], ['DAYS_8_30', '2', '7'], ['DAYS_31_60', '2', '11'], ['DAYS_61_PLUS', '1', '7'],
  ]);
  const recent = await listBankReconciliationWorklist(db, treasury, { asOf, limit: 1, ageBucket: 'DAYS_0_7' });
  assert.equal(recent.truncated, true);
  assert.deepEqual(recent.lines.map(({ reference }) => reference), ['A-1']);
  assert.deepEqual(recent.summary, [{ currency: 'BRL', direction: 'CREDIT', source: 'STATEMENT', count: '2', amountMinor: '3' }]);
  assert.deepEqual(recent.agingBuckets, agingBuckets);
  const oldest = await listBankReconciliationWorklist(db, treasury, { asOf, limit: 1, ageBucket: 'DAYS_61_PLUS' });
  assert.equal(oldest.truncated, false);
  assert.deepEqual(oldest.lines.map(({ ageDays }) => ageDays), [61]);
  const empty = await listBankReconciliationWorklist(db, treasury, { asOf: '2026-10-19', ageBucket: 'DAYS_31_60' });
  assert.equal(empty.truncated, false);
  assert.deepEqual(empty.lines, []);
  assert.deepEqual(empty.summary, []);
  assert.deepEqual(empty.agingBuckets.map(({ bucket }) => bucket), ['DAYS_0_7']);

  await transaction(db, client => importBankStatement(client, treasury, { accountCode: 'B02', accountLabel: 'Segunda conta',
    entries: [entries[0]] }));
  const page1 = await listBankReconciliationWorklist(db, treasury, { asOf, reference: 'A-0', limit: 1 });
  const page2 = await listBankReconciliationWorklist(db, treasury, { asOf, reference: 'A-0', limit: 1, cursor: page1.nextCursor });
  assert.equal(page1.lines[0].reference, page2.lines[0].reference);
  assert.notEqual(page1.lines[0].statementEntryId, page2.lines[0].statementEntryId);
  assert.deepEqual(page1.summary, page2.summary);
  assert.equal(page2.truncated, false);
});

test('a fila prioriza valores na mesma moeda sem alterar totais ou perder empates entre páginas', { skip: !url }, async t => {
  const { db, treasury } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const base = { postedOn: '2026-12-19', currency: 'BRL', direction: 'CREDIT', amountMinor: 100 };
  const entries = [
    { ...base, reference: 'ANTIGA', postedOn: '2026-12-10' },
    { ...base, reference: 'MAIOR-B', amountMinor: Number.MAX_SAFE_INTEGER },
    { ...base, reference: 'MAIOR-A', amountMinor: Number.MAX_SAFE_INTEGER },
    { ...base, reference: 'OUTRA-MOEDA', currency: 'USD', amountMinor: Number.MAX_SAFE_INTEGER },
  ];
  await transaction(db, client => importBankStatement(client, treasury, { accountCode: 'B01', accountLabel: 'Conta de teste', entries }));
  const filters = { asOf: base.postedOn, currency: base.currency, limit: 1 };
  const byDate = await listBankReconciliationWorklist(db, treasury, filters);
  assert.deepEqual(byDate.lines.map(row => row.reference), ['ANTIGA']);
  const priority = { ...filters, sort: 'HIGHEST_AMOUNT' };
  const first = await listBankReconciliationWorklist(db, treasury, priority);
  const second = await listBankReconciliationWorklist(db, treasury, { ...priority, cursor: first.nextCursor });
  const last = await listBankReconciliationWorklist(db, treasury, { ...priority, cursor: second.nextCursor });
  assert.deepEqual([first, second, last].map(page => page.lines[0].reference), ['MAIOR-A', 'MAIOR-B', 'ANTIGA']);
  assert.equal(last.nextCursor, undefined);
  assert.equal(last.summary[0].amountMinor, '18014398509482082');
  for (const page of [first, second, last]) {
    assert.deepEqual(page.summary, byDate.summary);
    assert.deepEqual(page.agingBuckets, byDate.agingBuckets);
  }
  assert.deepEqual(await exportBankReconciliationWorklist(db, treasury, { ...priority, cursor: first.nextCursor }), {
    schemaVersion: 1, ...second, filters: { ...priority, cursor: first.nextCursor,
      direction: null, source: null, accountCode: null, ageBucket: null },
  });
  await assert.rejects(listBankReconciliationWorklist(db, treasury, { ...priority, currency: undefined }),
    { code: 'INVALID_BANK_WORKLIST_SORT' });
  for (const selection of [{ ...priority, cursor: byDate.nextCursor }, { ...priority, currency: 'USD', cursor: first.nextCursor },
    { ...filters, cursor: first.nextCursor }]) {
    await assert.rejects(listBankReconciliationWorklist(db, treasury, selection), { code: 'INVALID_BANK_WORKLIST_CURSOR' });
  }
});

test('prévia do extrato confere referências, totaliza exatamente e preserva a filial sem gravar', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  const account = { accountCode: 'TES-01', accountLabel: 'Conta de teste' };
  const existing = { reference: 'EXISTENTE', postedOn: '2026-12-21', direction: 'DEBIT', amountMinor: Number.MAX_SAFE_INTEGER, currency: 'BRL' };
  const first = { ...existing, reference: 'NOVO-1' };
  const second = { ...existing, reference: 'NOVO-2' };
  const preview = (actor, entries, opts = account) => previewBankStatementImport(db, actor, { ...opts, entries });
  await assert.rejects(preview(controller, [first]), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(preview(treasury, [{ ...first, amountMinor: -1 }]), { code: 'INVALID_BANK_STATEMENT_ENTRY' });
  assert.equal((await preview(treasury, [existing])).ready, true);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_bank_statement_account')).rows[0].count, 0);
  await transaction(db, client => importBankStatement(client, treasury, { ...account, entries: [existing] }));
  const snapshot = await listBankStatementEntries(db, controller);

  const report = await preview(treasury, [first, second, existing, first, { ...existing, amountMinor: 1 }, { ...first, amountMinor: 2 }]);
  assert.equal(report.ready, false);
  assert.deepEqual(report.scope, { companyId: 'co', branchId: 'main', accountCode: 'TES-01' });
  assert.deepEqual(report.blockers, ['BANK_STATEMENT_ENTRY_CONFLICT']);
  assert.deepEqual(report.counts, { new: 2, repeated: 2, conflict: 2 });
  assert.deepEqual(report.lines.map(({ status, sources }) => [status, sources]), [
    ['NEW', []], ['NEW', []], ['REPEATED', ['REGISTRY']], ['REPEATED', ['FILE']],
    ['CONFLICT', ['FILE', 'REGISTRY']], ['CONFLICT', ['FILE']],
  ]);
  assert.deepEqual(report.summary, [
    { currency: 'BRL', direction: 'DEBIT', status: 'CONFLICT', count: '2', amountMinor: '3' },
    { currency: 'BRL', direction: 'DEBIT', status: 'NEW', count: '2', amountMinor: '18014398509481982' },
    { currency: 'BRL', direction: 'DEBIT', status: 'REPEATED', count: '2', amountMinor: '18014398509481982' },
  ]);
  assert.deepEqual((await preview(treasury, [existing], { ...account, accountLabel: 'Outro rótulo' })).blockers,
    ['BANK_STATEMENT_ACCOUNT_CONFLICT']);
  for (const actor of [remote, external]) {
    const isolated = await preview({ ...actor, role: 'treasury' }, [existing], { ...account, accountLabel: 'Outro rótulo' });
    assert.equal(isolated.ready, true);
    assert.deepEqual(isolated.counts, { new: 1, repeated: 0, conflict: 0 });
  }
  const accepted = await preview(treasury, [first, existing, first, { ...second, currency: 'EUR', direction: 'CREDIT' }]);
  assert.equal(accepted.ready, true);
  assert.ok(accepted.summary.some(row => row.currency === 'EUR' && row.direction === 'CREDIT'));
  assert.deepEqual(await listBankStatementEntries(db, controller), snapshot);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_bank_statement_account')).rows[0].count, 1);
});

test('saldo do extrato compara valores exatos por conta, moeda e período', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  const account = { accountCode: 'HML', accountLabel: 'Conta sintética' };
  const credit = { reference: 'C-01', postedOn: '2026-12-20', direction: 'CREDIT', amountMinor: Number.MAX_SAFE_INTEGER, currency: 'BRL' };
  const debit = { ...credit, reference: 'D-01', postedOn: '2026-12-21', direction: 'DEBIT', amountMinor: 25 };
  const entries = [credit, { ...credit, reference: 'C-02' }, debit,
    { ...debit, reference: 'OUTRO-DIA', postedOn: '2026-12-22' },
    { ...debit, reference: 'OUTRA-MOEDA', currency: 'EUR' }];
  await transaction(db, async client => {
    await importBankStatement(client, treasury, { ...account, entries });
    await importBankStatement(client, treasury, { ...account, accountCode: 'OUTRA', entries: [credit] });
    await importBankStatement(client, { ...treasury, branchId: remote.branchId }, { ...account, entries: [credit] });
    await client.query("INSERT INTO erp_purchase (company_id, branch_id, id, snapshot) VALUES ('co', 'main', $1, '{}')",
      ['c90fb291-9fca-455b-9e52-33e2ad86e1f6']);
    await client.query(`UPDATE erp_bank_statement_entry SET matched_purchase_id = 'c90fb291-9fca-455b-9e52-33e2ad86e1f6',
      matched_payment_id = 'P-01', matched_by = 'controller', matched_at = now() WHERE reference = 'D-01'`);
  });
  const filters = { accountCode: 'HML', currency: 'BRL', from: '2026-12-20', to: '2026-12-21',
    openingMinor: '-10', declaredClosingMinor: '18014398509481947' };
  const report = await readBankStatementBalance(db, treasury, filters);
  assert.deepEqual(report, { schemaVersion: 1, ...filters, status: 'CONSISTENT', entryCount: '3',
    creditMinor: '18014398509481982', debitMinor: '25', netMinor: '18014398509481957',
    calculatedClosingMinor: '18014398509481947', differenceMinor: '0', unmatchedCount: '2',
    unmatchedCreditMinor: '18014398509481982', unmatchedDebitMinor: '0' });
  const { dailyBalances, ...dailyReport } = await readBankStatementBalance(db, treasury, { ...filters, daily: '1' });
  assert.deepEqual(dailyReport, report);
  assert.deepEqual(dailyBalances, [
    { postedOn: '2026-12-20', openingMinor: '-10', creditMinor: '18014398509481982', debitMinor: '0',
      netMinor: '18014398509481982', closingMinor: '18014398509481972', entryCount: '2', unmatchedCount: '2',
      unmatchedCreditMinor: '18014398509481982', unmatchedDebitMinor: '0' },
    { postedOn: '2026-12-21', openingMinor: '18014398509481972', creditMinor: '0', debitMinor: '25',
      netMinor: '-25', closingMinor: '18014398509481947', entryCount: '1', unmatchedCount: '0',
      unmatchedCreditMinor: '0', unmatchedDebitMinor: '0' },
  ]);
  await t.test('reconstitui saldos e conciliações no fim do dia UTC', async () => {
    await transaction(db, async client => {
      await client.query('SAVEPOINT historical_bank_balance_fixture');
      const purchaseId = 'c90fb291-9fca-455b-9e52-33e2ad86e1f6';
      await client.query(`UPDATE erp_bank_statement_entry entry SET imported_at =
          CASE WHEN reference = 'C-02' THEN '2000-01-02T00:00:00Z'::timestamptz ELSE '2000-01-01T12:00:00Z'::timestamptz END
        FROM erp_bank_statement_account account WHERE account.id = entry.account_id AND account.code = 'HML'
          AND entry.company_id = 'co' AND entry.branch_id = 'main'`);
      await client.query(`INSERT INTO erp_bank_statement_reconciliation_event
        (statement_entry_id, action, document_type, order_id, document_id, actor_id, occurred_at)
        SELECT id, 'MATCHED', 'PURCHASE_PAYMENT', $1, 'P-01', 'controller', '2000-01-01T23:59:59.999999Z'
        FROM erp_bank_statement_entry WHERE company_id = 'co' AND branch_id = 'main' AND reference = 'D-01'`, [purchaseId]);
      await client.query(`INSERT INTO erp_bank_statement_reconciliation_event
        (statement_entry_id, action, document_type, order_id, document_id, actor_id, occurred_at)
        SELECT id, 'UNMATCHED', 'PURCHASE_PAYMENT', $1, 'P-01', 'controller', '2000-01-02T00:00:00Z'
        FROM erp_bank_statement_entry WHERE company_id = 'co' AND branch_id = 'main' AND reference = 'D-01'`, [purchaseId]);
      const selection = { ...filters, asOf: '2000-01-01', daily: '1' };
      const historical = await readBankStatementBalance(client, treasury, selection);
      assert.equal(historical.asOf, '2000-01-01');
      assert.equal(historical.entryCount, '2');
      assert.equal(historical.creditMinor, String(Number.MAX_SAFE_INTEGER));
      assert.equal(historical.unmatchedDebitMinor, '0');
      assert.equal(historical.dailyBalances[1].unmatchedCount, '0');
      const checkpoints = [{ date: filters.to, closingMinor: filters.declaredClosingMinor }];
      const nextDay = await compareBankStatementClosingBalances(client, treasury, { ...selection, asOf: '2000-01-02', checkpoints });
      assert.equal(nextDay.asOf, '2000-01-02');
      assert.equal(nextDay.entryCount, '3');
      assert.equal(nextDay.unmatchedDebitMinor, '25');
      assert.equal(nextDay.checkpoints[0].status, 'CONSISTENT');
      await client.query('ROLLBACK TO SAVEPOINT historical_bank_balance_fixture');
    });
    await assert.rejects(readBankStatementBalance(null, treasury, { ...filters, asOf: '2000-02-30' }),
      { code: 'INVALID_BANK_STATEMENT_BALANCE_CUTOFF' });
    await assert.rejects(createBankBalanceEvidence(null, treasury, { ...filters, asOf: '2000-01-01', sourceReference: 'HISTÓRICO' }),
      { code: 'BANK_BALANCE_EVIDENCE_HISTORICAL' });
  });
  assert.deepEqual((await readBankStatementBalance(db, controller, { ...filters, currency: 'USD', daily: '1' })).dailyBalances, []);
  const checkpoints = [{ date: '2026-12-21', closingMinor: filters.declaredClosingMinor },
    { date: '2026-12-19', closingMinor: '-10' }, { date: '2026-12-20', closingMinor: '18014398509481973' }];
  const compared = await compareBankStatementClosingBalances(db, treasury, { ...filters, from: '2026-12-19', checkpoints });
  assert.equal(compared.status, 'CONSISTENT');
  assert.deepEqual(compared.checkpointSummary, { compared: 3, consistent: 2, divergent: 1 });
  assert.deepEqual(compared.checkpoints, [
    { date: '2026-12-19', entryCount: '0', declaredClosingMinor: '-10', calculatedClosingMinor: '-10', differenceMinor: '0', status: 'CONSISTENT' },
    { date: '2026-12-20', entryCount: '2', declaredClosingMinor: '18014398509481973', calculatedClosingMinor: '18014398509481972', differenceMinor: '-1', status: 'DIVERGENT' },
    { date: '2026-12-21', entryCount: '1', declaredClosingMinor: '18014398509481947', calculatedClosingMinor: '18014398509481947', differenceMinor: '0', status: 'CONSISTENT' },
  ]);
  const movementReport = await compareBankStatementClosingBalances(db, treasury, { ...filters, from: '2026-12-19',
    checkpoints: [{ ...checkpoints[0], creditMinor: '1', debitMinor: '26' },
      { ...checkpoints[1], creditMinor: '0', debitMinor: '0' },
      { date: '2026-12-20', closingMinor: '18014398509481972', creditMinor: '18014398509481982', debitMinor: '0' }] });
  assert.deepEqual(movementReport.checkpointSummary, { compared: 3, consistent: 3, divergent: 0 });
  assert.deepEqual(movementReport.movementSummary, { compared: 3, consistent: 2, divergent: 1 });
  assert.deepEqual(movementReport.checkpoints.at(-1).movements, {
    status: 'DIVERGENT', declaredCreditMinor: '1', calculatedCreditMinor: '0', creditDifferenceMinor: '-1',
    declaredDebitMinor: '26', calculatedDebitMinor: '25', debitDifferenceMinor: '-1',
  });
  assert.equal(movementReport.checkpoints[0].movements.calculatedCreditMinor, '0');
  assert.equal(movementReport.checkpoints[1].movements.calculatedCreditMinor, '18014398509481982');
  for (const values of [{ creditMinor: '0' }, { creditMinor: '-1', debitMinor: '0' }, { creditMinor: '0', debitMinor: 1 }]) {
    await assert.rejects(compareBankStatementClosingBalances(db, treasury, { ...filters,
      checkpoints: [{ ...checkpoints[0], ...values }] }), { code: 'INVALID_BANK_STATEMENT_CHECKPOINT_MOVEMENTS' });
  }
  for (const invalid of [[], [checkpoints[0], checkpoints[0]], [checkpoints[1]], [{ ...checkpoints[0], closingMinor: 12 }]]) {
    await assert.rejects(compareBankStatementClosingBalances(db, treasury, { ...filters, checkpoints: invalid }),
      { code: 'INVALID_BANK_STATEMENT_CHECKPOINTS' });
  }
  await assert.rejects(compareBankStatementClosingBalances(db, controller,
    { ...filters, checkpoints: [{ ...checkpoints[0], closingMinor: '1' }] }), { code: 'BANK_STATEMENT_CHECKPOINT_CLOSING_CONFLICT' });
  await assert.rejects(compareBankStatementClosingBalances(db, external, { ...filters, checkpoints: [checkpoints[0]] }),
    { code: 'BANK_STATEMENT_ACCOUNT_NOT_FOUND' });
  for (const selection of [{ ...filters, daily: '0' }, { ...filters, from: '2024-12-20', daily: '1' }]) {
    await assert.rejects(readBankStatementBalance(null, treasury, selection), { code: 'INVALID_BANK_STATEMENT_BALANCE_DAILY' });
  }
  const divergent = await readBankStatementBalance(db, controller, { ...filters, declaredClosingMinor: '18014398509481948' });
  assert.equal(divergent.status, 'DIVERGENT');
  assert.equal(divergent.differenceMinor, '-1');
  const empty = await readBankStatementBalance(db, controller, { ...filters, currency: 'USD', declaredClosingMinor: '-10' });
  assert.equal(empty.status, 'NO_ENTRIES');
  assert.equal(empty.differenceMinor, '0');
  assert.equal((await readBankStatementBalance(db, remote, filters)).entryCount, '1');
  await assert.rejects(readBankStatementBalance(db, external, filters), { code: 'BANK_STATEMENT_ACCOUNT_NOT_FOUND' });
  await assert.rejects(readBankStatementBalance(null, { ...controller, role: 'requester' }, filters), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  for (const value of ['1.10', '-0', '5\n', 5]) {
    await assert.rejects(readBankStatementBalance(null, controller, { ...filters, openingMinor: value }),
      { code: 'INVALID_BANK_STATEMENT_BALANCE_AMOUNT' });
  }
});

test('evidência de saldo preserva a conferência e exige autorização e revalidação na aprovação', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const account = { accountCode: 'HML', accountLabel: 'Conta sintética' };
  const date = '2026-12-20';
  const credit = { reference: 'C-01', postedOn: date, currency: 'BRL', direction: 'CREDIT', amountMinor: 100 };
  const importEntries = entries => transaction(db, client => importBankStatement(client, treasury, { ...account, entries }));
  await importEntries([credit]);
  const payload = { sourceReference: 'EXTRATO-SINTETICO', accountCode: account.accountCode, currency: 'BRL', from: date, to: date,
    openingMinor: '-10', declaredClosingMinor: '90', checkpoints: [{ date, closingMinor: '90', creditMinor: '100', debitMinor: '0' }] };
  const create = input => transaction(db, client => createBankBalanceEvidence(client, treasury, input));
  const approve = (id, actor = controller) => transaction(db,
    client => reviewBankBalanceEvidence(client, actor, id, { decision: 'approve', reason: 'Extrato conferido' }));
  const ready = await create(payload);
  const reviewActions = { reviewActions: '1' };
  const allowed = { allowed: true, blocker: null };
  const denied = blocker => ({ allowed: false, blocker });
  const actionsFor = async (actor, id = ready.id) => (await compareBankBalanceEvidence(db, actor, id, reviewActions)).reviewActions;
  assert.deepEqual(await actionsFor(controller), { approve: allowed, reject: allowed });
  assert.deepEqual(await actionsFor(treasury), { approve: denied('BANK_STATEMENT_ACCESS_DENIED'), reject: denied('BANK_STATEMENT_ACCESS_DENIED') });
  assert.deepEqual(await actionsFor({ ...controller, id: treasury.id }),
    { approve: denied('BANK_BALANCE_EVIDENCE_SEGREGATION'), reject: denied('BANK_BALANCE_EVIDENCE_SEGREGATION') });
  await assert.rejects(compareBankBalanceEvidence(db, controller, ready.id, { reviewActions: '0' }),
    { code: 'INVALID_BANK_BALANCE_EVIDENCE_REVIEW_ACTIONS' });
  await assert.rejects(getBankBalanceEvidence(db, remote, ready.id), { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  const detail = { approvalDetail: '1' };
  const readyComparison = await compareBankBalanceEvidence(db, controller, ready.id, detail);
  const readyAssessment = { ready: true, closingStatus: 'CONSISTENT', missingMovementDates: [],
    divergentClosingDates: [], divergentMovementDates: [] };
  assert.deepEqual(readyComparison.approvalDetail, { recorded: readyAssessment, current: readyAssessment, evidenceBlocker: null });
  await assert.rejects(compareBankBalanceEvidence(db, remote, ready.id, detail), { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  await assert.rejects(compareBankBalanceEvidence(db, controller, ready.id, { approvalDetail: '0' }),
    { code: 'INVALID_BANK_BALANCE_EVIDENCE_APPROVAL_DETAIL' });
  assert.deepEqual((await listBankBalanceEvidence(db, remote)).evidence, []);
  assert.deepEqual((await listBankBalanceEvidence(db, controller)).evidence.map(item => item.id), [ready.id]);
  await assert.rejects(approve(ready.id, treasury), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(approve(ready.id, { ...controller, id: treasury.id }), { code: 'BANK_BALANCE_EVIDENCE_SEGREGATION' });
  const approved = await approve(ready.id);
  assert.equal(approved.decision, 'approve');
  assert.deepEqual(await actionsFor(controller), { approve: denied('BANK_BALANCE_EVIDENCE_REVIEWED'), reject: denied('BANK_BALANCE_EVIDENCE_REVIEWED') });
  assert.deepEqual(approved.report, ready.report);
  assert.deepEqual((await compareBankBalanceEvidence(db, controller, ready.id)).changes, []);
  await assert.rejects(compareBankBalanceEvidence(db, remote, ready.id), { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  const awaitingLink = await create(payload);
  const saleId = randomUUID();
  await db.query("INSERT INTO erp_sales_order (company_id, branch_id, id, snapshot) VALUES ('co', 'main', $1, '{}')", [saleId]);
  await db.query(`UPDATE erp_bank_statement_entry SET matched_sale_id = $1, matched_receipt_id = 'R-01',
      sale_matched_by = 'controller', sale_matched_at = now() WHERE reference = 'C-01'`, [saleId]);
  const reconciled = await compareBankBalanceEvidence(db, controller, ready.id);
  assert.equal(reconciled.status, 'CURRENT');
  assert.equal(reconciled.changes[0].movementsChanged, false);
  assert.equal(reconciled.changes[0].reconciliationChanged, true);
  assert.equal(reconciled.changes[0].recorded.unmatchedCount, '1');
  assert.equal(reconciled.changes[0].current.unmatchedCount, '0');
  assert.equal((await approve(awaitingLink.id)).decision, 'approve');
  const currentRegistry = await listBankBalanceEvidence(db, controller, { validity: '1', reviewStatus: 'APPROVED' });
  assert.deepEqual(currentRegistry.validitySummary, { current: 2, outdated: 0 });
  assert.deepEqual(currentRegistry.evidence.map(row => row.validity), ['CURRENT', 'CURRENT']);
  await assert.rejects(approve(ready.id), { code: 'BANK_BALANCE_EVIDENCE_REVIEWED' });
  await assert.rejects(db.query('DELETE FROM erp_bank_balance_evidence_review WHERE evidence_id = $1', [ready.id]), { code: '55000' });

  const incomplete = await create({ ...payload, checkpoints: [{ date, closingMinor: '90' }] });
  assert.deepEqual(await actionsFor(controller, incomplete.id), { approve: denied('BANK_BALANCE_EVIDENCE_NOT_READY'), reject: allowed });
  const incompleteComparison = await compareBankBalanceEvidence(db, controller, incomplete.id, detail);
  const incompleteAssessment = { ...readyAssessment, ready: false, missingMovementDates: [date] };
  assert.deepEqual(incompleteComparison.approvalDetail, { recorded: incompleteAssessment, current: incompleteAssessment,
    evidenceBlocker: 'BANK_BALANCE_EVIDENCE_NOT_READY' });
  await assert.rejects(approve(incomplete.id), { code: 'BANK_BALANCE_EVIDENCE_NOT_READY' });
  const rejected = await transaction(db, client =>
    reviewBankBalanceEvidence(client, controller, incomplete.id, { decision: 'reject', reason: 'Sem totais brutos' }));
  assert.equal(rejected.decision, 'reject');
  const outdated = await create(payload);
  await importEntries([{ ...credit, reference: 'C-02', amountMinor: 20 },
    { ...credit, reference: 'D-01', direction: 'DEBIT', amountMinor: 20 }]);
  const changed = await compareBankBalanceEvidence(db, controller, outdated.id, detail);
  assert.equal(changed.status, 'OUTDATED');
  assert.equal(changed.recordedClosingMinor, changed.currentClosingMinor);
  assert.equal(changed.changes[0].current.creditMinor, '120');
  assert.equal(changed.changes[0].current.debitMinor, '20');
  assert.deepEqual(changed.approvalDetail, { recorded: readyAssessment,
    current: { ...readyAssessment, ready: false, divergentMovementDates: [date] }, evidenceBlocker: 'BANK_BALANCE_EVIDENCE_OUTDATED' });
  await assert.rejects(approve(outdated.id), { code: 'BANK_BALANCE_EVIDENCE_OUTDATED' });
  assert.deepEqual((await getBankBalanceEvidence(db, controller, outdated.id)).report, outdated.report);
  const approvedSelection = { accountCode: 'HML', currency: 'BRL', reviewStatus: 'APPROVED', limit: '1' };
  const approvedPage = await listBankBalanceEvidence(db, controller, approvedSelection);
  assert.deepEqual(approvedPage.reviewSummary, { pending: '1', approved: '2', rejected: '1' });
  assert.equal(approvedPage.filteredCount, '2');
  assert.ok(approvedPage.nextCursor);
  const nextApproved = await listBankBalanceEvidence(db, controller, { ...approvedSelection, cursor: approvedPage.nextCursor });
  assert.deepEqual(nextApproved.reviewSummary, approvedPage.reviewSummary);
  assert.equal(nextApproved.filteredCount, '2');
  assert.equal(nextApproved.nextCursor, null);
  assert.deepEqual(new Set([...approvedPage.evidence, ...nextApproved.evidence].map(row => row.id)), new Set([ready.id, awaitingLink.id]));
  assert.doesNotMatch(JSON.stringify(approvedPage), /checkpoints|dailyBalances/);
  const validityPage = await listBankBalanceEvidence(db, controller, { ...approvedSelection, validity: '1' });
  assert.deepEqual(validityPage.validitySummary, { current: 0, outdated: 1 });
  assert.equal(validityPage.evidence[0].validity, 'OUTDATED');
  assert.equal(validityPage.nextCursor, approvedPage.nextCursor);
  assert.doesNotMatch(JSON.stringify(validityPage), /frozenReport|checkpoints|dailyBalances/);
  const allWithValidity = await listBankBalanceEvidence(db, controller, { validity: '1' });
  assert.deepEqual(allWithValidity.validitySummary, { current: 0, outdated: 2 });
  assert.equal(allWithValidity.evidence.filter(row => row.validity === undefined).length, 2);
  await assert.rejects(listBankBalanceEvidence(db, controller, { validity: '1', limit: '11' }),
    { code: 'INVALID_BANK_BALANCE_EVIDENCE_LIMIT' });
  await assert.rejects(listBankBalanceEvidence(db, controller, { ...approvedSelection, cursor: outdated.id }),
    { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  assert.deepEqual((await listBankBalanceEvidence(db, remote, approvedSelection)).reviewSummary,
    { pending: '0', approved: '0', rejected: '0' });

  await db.query(`INSERT INTO erp_bank_balance_evidence (id, company_id, branch_id, source_reference, report, created_by, created_at)
      SELECT gen_random_uuid(), company_id, branch_id, "tag", report, created_by, "at" FROM erp_bank_balance_evidence
      CROSS JOIN (VALUES ('ANTES', '2020-03-28T23:59:59.999Z'::timestamptz), ('NO-CORTE', '2020-03-29T00:00:00Z'),
        ('DEPOIS', '2020-03-30T00:00:00Z')) AS boundary("tag", "at") WHERE id = $1`, [ready.id]);
  const historic = await listBankBalanceEvidence(db, controller, { recordedFrom: '2020-03-29', recordedTo: '2020-03-29' });
  assert.deepEqual(historic.evidence.map(row => row.sourceReference), ['NO-CORTE']);
  assert.deepEqual(historic.reviewSummary, { pending: '1', approved: '0', rejected: '0' });
  await db.query(`INSERT INTO erp_bank_balance_evidence_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
    SELECT evidence.id, fixture.decision, fixture.reason, 'historical-reviewer', fixture.reviewed_at
    FROM erp_bank_balance_evidence evidence
    JOIN (VALUES ('ANTES', 'reject', 'Parecer no corte', '2020-03-29T23:59:59.999999Z'::timestamptz),
      ('NO-CORTE', 'approve', 'Parecer posterior', '2020-03-30T00:00:00Z'::timestamptz))
      AS fixture(reference, decision, reason, reviewed_at) ON evidence.source_reference = fixture.reference
    WHERE evidence.company_id = $1 AND evidence.branch_id = $2`, [controller.companyId, controller.branchId]);
  const atCutoff = await listBankBalanceEvidence(db, controller, { asOf: '2020-03-29', limit: '1' });
  assert.deepEqual(atCutoff.reviewSummary, { pending: '1', approved: '0', rejected: '1' });
  assert.equal(atCutoff.filters.asOf, '2020-03-29');
  assert.equal(atCutoff.evidence[0].sourceReference, 'NO-CORTE');
  for (const key of ['decision', 'reviewReason', 'reviewedBy', 'reviewedAt']) assert.equal(atCutoff.evidence[0][key], null);
  const cutoffNext = await listBankBalanceEvidence(db, controller, { ...atCutoff.filters, cursor: atCutoff.nextCursor });
  assert.equal(cutoffNext.evidence[0].decision, 'reject');
  assert.equal(cutoffNext.evidence[0].reviewReason, 'Parecer no corte');
  assert.deepEqual(cutoffNext.reviewSummary, atCutoff.reviewSummary);
  assert.equal((await listBankBalanceEvidence(db, controller, { asOf: '2020-03-29', reviewStatus: 'APPROVED' })).filteredCount, '0');
  const afterCutoff = await listBankBalanceEvidence(db, controller, { asOf: '2020-03-30', reviewStatus: 'APPROVED' });
  assert.equal(afterCutoff.evidence[0].reviewReason, 'Parecer posterior');
  const earlyDossier = await getBankBalanceEvidence(db, controller, atCutoff.evidence[0].id, { asOf: '2020-03-29' });
  assert.deepEqual(earlyDossier, { ...atCutoff.evidence[0], report: ready.report, asOf: '2020-03-29' });
  assert.deepEqual(await getBankBalanceEvidence(db, controller, cutoffNext.evidence[0].id, { asOf: '2020-03-29' }),
    { ...cutoffNext.evidence[0], report: ready.report, asOf: '2020-03-29' });
  assert.deepEqual(await getBankBalanceEvidence(db, controller, earlyDossier.id, { asOf: '2020-03-30' }),
    { ...afterCutoff.evidence[0], report: ready.report, asOf: '2020-03-30' });
  await assert.rejects(getBankBalanceEvidence(db, controller, earlyDossier.id, { asOf: '2020-03-28' }),
    { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  await assert.rejects(getBankBalanceEvidence(db, remote, earlyDossier.id, { asOf: '2020-03-29' }),
    { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  const reviewWindow = { reviewedFrom: '2020-03-29', reviewedTo: '2020-03-30', minReviewHours: '24', limit: '1' };
  const reviewed = await listBankBalanceEvidence(db, controller, reviewWindow);
  assert.deepEqual(reviewed.evidence.map(row => [row.sourceReference, row.reviewHours]), [['NO-CORTE', '24']]);
  assert.equal(reviewed.filteredCount, '2');
  assert.deepEqual(reviewed.reviewSummary, { pending: '0', approved: '1', rejected: '1' });
  assert.equal(reviewed.filters.minReviewHours, 24);
  const nextReviewed = await listBankBalanceEvidence(db, controller, { ...reviewWindow, cursor: reviewed.nextCursor });
  assert.deepEqual(nextReviewed.evidence.map(row => [row.sourceReference, row.reviewHours]), [['ANTES', '24']]);
  assert.equal(nextReviewed.filteredCount, reviewed.filteredCount);
  const reviewedAtCutoff = await listBankBalanceEvidence(db, controller, { ...reviewWindow, asOf: '2020-03-29', reviewedTo: '2020-03-29' });
  assert.deepEqual(reviewedAtCutoff.evidence.map(row => row.sourceReference), ['ANTES']);
  assert.deepEqual((await listBankBalanceEvidence(db, controller, { ...reviewWindow, minReviewHours: 25 })).evidence, []);
  assert.equal((await listBankBalanceEvidence(db, remote, reviewWindow)).filteredCount, '0');
  await assert.rejects(listBankBalanceEvidence(null, controller, { ...reviewWindow, reviewedFrom: '2020-03-31' }),
    { code: 'INVALID_BANK_BALANCE_EVIDENCE_REVIEW_WINDOW' });
  await assert.rejects(listBankBalanceEvidence(null, controller, { minReviewHours: '1.5' }),
    { code: 'INVALID_BANK_BALANCE_EVIDENCE_REVIEW_HOURS' });
  await assert.rejects(listBankBalanceEvidence(db, controller, { asOf: '2020-03-29', reviewStatus: 'APPROVED', cursor: afterCutoff.evidence[0].id }),
    { code: 'BANK_BALANCE_EVIDENCE_NOT_FOUND' });
  await assert.rejects(listBankBalanceEvidence(null, controller, { asOf: '2020-02-30' }), { code: 'INVALID_BANK_BALANCE_EVIDENCE_CUTOFF' });
  await assert.rejects(listBankBalanceEvidence(null, controller, { recordedTo: '2020-02-30' }),
    { code: 'INVALID_BANK_BALANCE_EVIDENCE_FILTER' });
});

test('extrato preserva repetições exatas, reverte lote divergente e concilia débitos válidos uma vez', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  const raw = { reference: 'A-203', postedOn: '2026-12-21', direction: 'DEBIT', amountMinor: Number.MAX_SAFE_INTEGER, currency: 'BRL' };
  const account = { accountCode: 'B01', accountLabel: 'Conta operacional de teste' };
  const upload = (actor, entries, opts = account) => transaction(db, client => importBankStatement(client, actor, { ...opts, entries }));
  const bind = (actor, statementEntryId, purchase) => transaction(db, client =>
    matchBankStatementEntry(client, actor, { statementEntryId, purchase, paymentId: 'P-1' }));

  await assert.rejects(upload(controller, [raw]), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(upload(treasury, [{ ...raw, amountMinor: -1 }]), { code: 'INVALID_BANK_STATEMENT_ENTRY' });
  await assert.rejects(upload(treasury, [{ ...raw, postedOn: '2026-02-30' }]), { code: 'INVALID_BANK_STATEMENT_ENTRY' });
  const batches = await Promise.all([upload(treasury, [raw]), upload(treasury, [raw])]);
  assert.deepEqual(batches.map(batch => batch.inserted).sort(), [0, 1]);
  const [debit] = batches[0].entries;
  assert.equal(debit.id, batches[1].entries[0].id);
  assert.equal(debit.amountMinor, Number.MAX_SAFE_INTEGER);
  assert.equal(debit.accountCode, account.accountCode);
  assert.deepEqual(await listBankStatementEntries(db, remote), []);
  assert.deepEqual(await listBankStatementEntries(db, external), []);
  await assert.rejects(upload(treasury, [{ ...raw, reference: 'ROLLBACK' }, { ...raw, amountMinor: 1 }]),
    { code: 'BANK_STATEMENT_ENTRY_CONFLICT' });
  assert.deepEqual((await listBankStatementEntries(db, controller)).map(entry => entry.reference), [raw.reference]);
  const { entries: [credit] } = await upload(treasury, [{ ...raw, direction: 'CREDIT' }],
    { ...account, accountCode: 'B02', accountLabel: 'Outra conta de teste' });
  assert.equal((await listBankStatementEntries(db, controller, { accountCode: 'B02' })).length, 1);

  async function purchase(actor) {
    const snapshot = {
      id: randomUUID(), companyId: actor.companyId, branchId: actor.branchId, currency: 'BRL',
      payments: [{ id: 'P-1', status: 'RECORDED', amountMinor: raw.amountMinor }],
    };
    await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
      [snapshot.id, actor.companyId, actor.branchId, snapshot]);
    return snapshot;
  }
  const first = await purchase(controller);
  const second = await purchase(controller);
  await assert.rejects(bind(remote, debit.id, await purchase(remote)), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  await assert.rejects(bind(treasury, debit.id, first), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(bind(controller, credit.id, first), { code: 'BANK_STATEMENT_PAYMENT_MISMATCH' });
  await assert.rejects(bind(controller, debit.id, { ...first, currency: 'EUR' }), { code: 'BANK_STATEMENT_PAYMENT_MISMATCH' });
  await assert.rejects(transaction(db, async client => {
    await matchBankStatementEntry(client, controller, { statementEntryId: debit.id, purchase: first, paymentId: 'P-1' });
    throw new Error('Falha posterior da compra');
  }), /Falha posterior da compra/);
  const attempts = await Promise.allSettled([bind(controller, debit.id, first), bind(controller, debit.id, second)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'BANK_STATEMENT_ALREADY_MATCHED');
  const matched = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(matched.matchedPaymentId, 'P-1');
  assert.ok([first.id, second.id].includes(matched.matchedPurchaseId));
  assert.equal((await upload(treasury, [raw])).entries[0].matchedPurchaseId, matched.matchedPurchaseId);
});

test('conciliação de recebimento de venda verifica crédito, moeda, valor, escopo e exclusividade', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const sales = createSalesStore(db);
  const receiptId = 'REC-1';
  const credit = { postedOn: '2026-12-21', direction: 'CREDIT', amountMinor: 1500, currency: 'BRL' };
  const upload = (actor, reference, detail = {}) => transaction(db, client => importBankStatement(client, actor, {
    accountCode: 'B01', accountLabel: 'Conta de recebimentos', entries: [{ ...credit, reference, ...detail }],
  })).then(result => result.entries[0]);
  async function sale(actor) {
    const snapshot = {
      id: randomUUID(), companyId: actor.companyId, branchId: actor.branchId, currency: 'BRL', status: 'CONFIRMED',
      receipts: [{ id: receiptId, invoiceId: 'FAT-1', amountMinor: 1500 }], journal: [], stockEffects: [], timeline: [],
    };
    await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
      [snapshot.id, actor.companyId, actor.branchId, snapshot]);
    return snapshot;
  }
  const bind = (actor, snapshot, statementEntryId, key = randomUUID()) => sales.mutate({
    actor, id: snapshot.id, action: 'reconcile', payload: { receiptId, statementEntryId, reason: 'Crédito conferido' }, key,
  });
  const first = await sale(controller);
  const second = await sale(controller);
  const elsewhere = await sale(remote);
  const correct = await upload(treasury, 'C-1');
  const alternate = await upload(treasury, 'C-2');
  await assert.rejects(bind(treasury, first, correct.id), { statusCode: 403 });
  await assert.rejects(bind(remote, elsewhere, correct.id), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  for (const [reference, detail] of [['DEBIT', { direction: 'DEBIT' }], ['EUR', { currency: 'EUR' }], ['AMOUNT', { amountMinor: 1501 }]]) {
    const wrong = await upload(treasury, reference, detail);
    await assert.rejects(bind(controller, first, wrong.id), { code: 'BANK_STATEMENT_RECEIPT_MISMATCH' });
  }

  const requests = [first, second].map(snapshot => ({ snapshot, key: randomUUID() }));
  const attempts = await Promise.allSettled(requests.map(request => bind(controller, request.snapshot, correct.id, request.key)));
  const winner = attempts.findIndex(result => result.status === 'fulfilled');
  assert.ok(winner >= 0);
  const loser = attempts[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert.equal(loser.reason.code, 'BANK_STATEMENT_ALREADY_MATCHED');
  const { snapshot, key } = requests[winner];
  const matched = attempts[winner].value;
  assert.deepEqual(await bind(controller, snapshot, correct.id, key), matched);
  await assert.rejects(bind(controller, snapshot, alternate.id), { statusCode: 409 });
  assert.equal((await sales.get(controller, requests[1 - winner].snapshot.id)).receipts[0].reconciliation, undefined);
  assert.deepEqual(matched.journal, snapshot.journal);
  assert.equal(matched.timeline.at(-1).action, 'reconcile');
  assert.equal(matched.receipts[0].reconciliation.statementEntryId, correct.id);
  const entries = await listBankStatementEntries(db, controller);
  const matchedEntry = entries.find(entry => entry.id === correct.id);
  assert.equal(matchedEntry.matchedSaleId, matched.id);
  assert.equal(matchedEntry.matchedReceiptId, receiptId);
  assert.equal(matchedEntry.matchedBy, controller.id);
  assert.equal(entries.find(entry => entry.id === alternate.id).matchedSaleId, null);

  const undo = (actor, version, key = randomUUID(), statementEntryId = correct.id) => sales.mutate({
    actor, id: snapshot.id, action: 'unreconcile',
    payload: { receiptId, statementEntryId, version, reason: 'Vínculo lançado no recebimento errado' }, key,
  });
  // Reproduz uma conciliação gravada antes da introdução das versões.
  const legacy = structuredClone(matched);
  delete legacy.receipts[0].reconciliation.version;
  await db.query('UPDATE erp_sales_order SET snapshot = $2 WHERE id = $1', [snapshot.id, legacy]);
  await assert.rejects(undo(treasury, 1), { statusCode: 403 });
  await assert.rejects(undo(remote, 1), { statusCode: 404 });
  await assert.rejects(undo(controller, 1, randomUUID(), alternate.id), { statusCode: 409 });

  const undoKeys = [randomUUID(), randomUUID()];
  const undos = await Promise.allSettled(undoKeys.map(undoKey => undo(controller, 1, undoKey)));
  const undoneIndex = undos.findIndex(result => result.status === 'fulfilled');
  assert.ok(undoneIndex >= 0);
  assert.equal(undos[1 - undoneIndex].status, 'rejected');
  assert.equal(undos[1 - undoneIndex].reason.statusCode, 409);
  const undone = undos[undoneIndex].value;
  assert.deepEqual(await undo(controller, 1, undoKeys[undoneIndex]), undone);
  assert.equal(undone.receipts[0].reconciliation, undefined);
  const [history] = undone.receipts[0].reconciliationHistory;
  assert.equal(history.statementEntryId, correct.id);
  assert.equal(history.matchedBy, controller.id);
  assert.equal(history.unmatchedBy, controller.id);
  assert.equal(history.unmatchReason, 'Vínculo lançado no recebimento errado');
  assert.equal(history.version, 1);
  assert.equal(undone.timeline.at(-1).action, 'unreconcile');
  assert.deepEqual(undone.journal, matched.journal);
  assert.equal((await listBankStatementEntries(db, controller)).find(entry => entry.id === correct.id).matchedSaleId, null);

  const rebound = await bind(controller, snapshot, correct.id);
  assert.equal(rebound.receipts[0].reconciliation.version, 2);
  await assert.rejects(undo(controller, 1), { statusCode: 409 });
  const undoneAgain = await undo(controller, 2);
  assert.equal(undoneAgain.receipts[0].reconciliationHistory.length, 2);
  const linkedElsewhere = await bind(controller, requests[1 - winner].snapshot, correct.id);
  assert.equal(linkedElsewhere.receipts[0].reconciliation.statementEntryId, correct.id);
  assert.equal((await listBankStatementEntries(db, controller)).find(entry => entry.id === correct.id).matchedSaleId, linkedElsewhere.id);
});
