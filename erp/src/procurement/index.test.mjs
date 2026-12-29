import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectPurchaseInvoiceBankCoverage } from './invoice-bank-coverage.mjs';
import { applyPurchaseAction, exportPurchaseInvoiceDossier, exportPurchasePaymentDossier, exportPurchaseTimeline,
  readPurchaseInvoicePaymentCoverage, readPurchaseInvoiceReleaseReadiness } from './index.mjs';

const branch = { companyId: 'company-1', branchId: 'branch-1' };
const actor = (role, scope = branch) => ({ id: role, role, ...scope });
const apply = (purchase, action, role, payload = {}) => applyPurchaseAction(purchase, action, payload, actor(role));
const items = (quantity, unitPriceMinor) => [{ sku: 'BLOCO', quantity, unitPriceMinor }];
const createPayload = { id: 'PO-1', supplier: 'Fornecedor', items: items(100, 1_000) };

test('a conferência de pagamentos recorta a data UTC independentemente da data no extrato', async () => {
  const statementId = 'd11f6f8a-4016-4ea0-af88-e7db76830be7';
  const purchase = { ...branch, id: 'PO-1', currency: 'BRL', invoices: [{ id: 'N1' }], payments: [
    { id: 'ANTERIOR', invoiceId: 'N1', status: 'RECORDED', amountMinor: 1, occurredAt: '2026-12-20T23:59:59.999Z' },
    { id: 'VINCULADO', invoiceId: 'N1', status: 'RECONCILED', amountMinor: '9007199254740992',
      occurredAt: '2026-12-20T21:00:00-03:00', reconciliation: { bankStatement: { id: statementId } } },
    { id: 'SEM-EXTRATO', invoiceId: 'N1', status: 'RECORDED', amountMinor: 2, occurredAt: '2026-12-21T23:59:59.999Z' },
    { id: 'LEGADO', invoiceId: 'N1', status: 'RECORDED', amountMinor: 3 },
    { id: 'POSTERIOR', invoiceId: 'N1', status: 'RECORDED', amountMinor: 4, occurredAt: '2026-12-22T00:00:00Z' },
  ] };
  const db = { query: async () => ({ rows: [{ id: statementId, currency: 'BRL', direction: 'DEBIT',
    amountMinor: '9007199254740992', purchaseId: purchase.id, paymentId: 'VINCULADO', postedOn: '2026-12-22' }] }) };
  const inspect = filters => inspectPurchaseInvoiceBankCoverage(db, actor('controller'), purchase, 'N1', filters);
  const filters = { paymentFrom: '2026-12-21', paymentTo: '2026-12-21', limit: '1' };
  const first = await inspect(filters);
  assert.deepEqual(first.filters, { ...filters, limit: 1 });
  assert.deepEqual(first.records.map(row => [row.paymentId, row.paymentOn, row.statement.postedOn]),
    [['VINCULADO', '2026-12-21', '2026-12-22']]);
  assert.deepEqual(first.selection, { count: 2, amountMinor: '9007199254740994' });
  const second = await inspect({ ...filters, cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.records.map(row => [row.paymentId, row.paymentOn, row.statement]),
    [['SEM-EXTRATO', '2026-12-21', null]]);
  assert.deepEqual(second.selection, first.selection);
  const complete = await inspect();
  assert.equal(complete.records.find(row => row.paymentId === 'LEGADO').paymentOn, null);
  assert.deepEqual(second.summary, complete.summary);
  const combined = await inspect({ ...filters, postedFrom: '2026-12-22', postedTo: '2026-12-22' });
  assert.deepEqual(combined.records, first.records);
  assert.deepEqual(combined.selection, { count: 1, amountMinor: '9007199254740992' });
  await assert.rejects(inspect({ paymentTo: '2026-02-30' }), { code: 'INVALID_PURCHASE_INVOICE_BANK_PAYMENT_RANGE' });
  await assert.rejects(inspect({ paymentFrom: '2026-12-22', paymentTo: '2026-12-21' }),
    { code: 'INVALID_PURCHASE_INVOICE_BANK_PAYMENT_RANGE' });
  const divergentDb = { query: async () => ({ rows: [{ id: statementId, currency: 'USD', direction: 'DEBIT',
    amountMinor: '9007199254740993', purchaseId: purchase.id, paymentId: 'VINCULADO', postedOn: '2026-12-22' }] }) };
  const issueSummary = await inspectPurchaseInvoiceBankCoverage(divergentDb, actor('controller'), purchase, 'N1',
    { ...filters, issue: 'AMOUNT_MISMATCH', issueBreakdown: '1' });
  assert.deepEqual(issueSummary.issueSummary, [
    { issue: 'AMOUNT_MISMATCH', count: 1, amountMinor: '9007199254740992' },
    { issue: 'CURRENCY_MISMATCH', count: 1, amountMinor: '9007199254740992' },
  ]);
  assert.equal(issueSummary.selection.count, 1);
  await assert.rejects(inspect({ issueBreakdown: '0' }), { code: 'INVALID_PURCHASE_INVOICE_BANK_ISSUE_BREAKDOWN' });
});

test('a conferência de pagamentos localiza ambos os lados de um vínculo divergente', async () => {
  const recordedId = 'd11f6f8a-4016-4ea0-af88-e7db76830be7';
  const linkedId = '35be0852-7c26-4aed-9314-4a475fa986b6';
  const purchase = { ...branch, id: 'PO-1', currency: 'BRL', invoices: [{ id: 'N1' }], payments: [
    { id: 'P-1', invoiceId: 'N1', status: 'RECONCILED', amountMinor: 200,
      reconciliation: { bankStatement: { id: recordedId } } },
    { id: 'P-2', invoiceId: 'N1', status: 'RECORDED', amountMinor: 300 },
  ] };
  const db = { query: async (_sql, parameters) => {
    assert.deepEqual(parameters, [branch.companyId, branch.branchId, purchase.id, [recordedId], ['P-1', 'P-2']]);
    return { rows: [{ id: linkedId, currency: 'BRL', direction: 'DEBIT', amountMinor: '200',
      purchaseId: purchase.id, paymentId: 'P-1', postedOn: '2026-12-22', accountCode: 'TES-01' }] };
  } };
  const inspect = filters => inspectPurchaseInvoiceBankCoverage(db, actor('controller'), purchase, 'N1', filters);
  const complete = await inspect();
  const selected = await inspect({ statementEntryId: recordedId.toUpperCase(), issue: 'STATEMENT_MISSING', limit: '1' });
  assert.deepEqual(selected.filters, { statementEntryId: recordedId, issue: 'STATEMENT_MISSING', limit: 1 });
  assert.deepEqual(selected.selection, { count: 1, amountMinor: '200' });
  assert.deepEqual(selected.summary, complete.summary);
  assert.equal(selected.nextCursor, null);
  assert.deepEqual(selected.records.map(row => [row.paymentId, row.statementEntryId, row.linkedStatementId]),
    [['P-1', recordedId, linkedId]]);
  const linked = await inspect({ statementEntryId: linkedId, postedFrom: '2026-12-22', postedTo: '2026-12-22' });
  assert.deepEqual(linked.records, selected.records);
  assert.deepEqual((await inspect({ statementEntryId: linkedId, paymentId: 'P-2' })).records, []);
  const accountFilters = { statementAccountCode: 'TES-01', statementEntryId: linkedId, limit: '1' };
  const account = await inspect(accountFilters);
  assert.deepEqual(account.filters, { ...accountFilters, limit: 1 });
  assert.deepEqual(account.summary, complete.summary);
  assert.deepEqual(account.selection, { count: 1, amountMinor: '200' });
  assert.deepEqual(account.records, [{ ...selected.records[0], statement: { ...selected.records[0].statement, accountCode: 'TES-01' } }]);
  assert.deepEqual((await inspect({ statementAccountCode: 'TES-02' })).records, []);
  await assert.rejects(inspect({ statementAccountCode: 'TES-01\n' }), { code: 'INVALID_PURCHASE_INVOICE_BANK_STATEMENT_ACCOUNT' });
  await assert.rejects(inspect({ statementEntryId: '35be0852' }), { code: 'INVALID_PURCHASE_INVOICE_BANK_STATEMENT_ID' });
});

function submitted() {
  return apply(apply(null, 'create', 'requester', createPayload), 'submit', 'requester');
}

function approved() {
  return apply(submitted(), 'approve', 'approver');
}

function receipt(purchase, id, quantity) {
  return apply(purchase, 'receive', 'warehouse', { receiptId: id, items: items(quantity) });
}

function invoice(purchase, quantity = 100, unitPriceMinor = 1_000) {
  return apply(purchase, 'invoice', 'accounts', { invoiceId: 'NF-1', items: items(quantity, unitPriceMinor) });
}

function netAccounts(purchase) {
  const amounts = {};
  for (const entry of purchase.journal) {
    let net = 0;
    for (const line of entry.lines) {
      const balance = line.debitMinor - line.creditMinor;
      net += balance;
      amounts[line.account] = (amounts[line.account] ?? 0) + balance;
    }
    assert.equal(net, 0, entry.id);
  }
  return amounts;
}

test('exporta o histórico da compra em ordem de registro com autoria e justificativa', () => {
  const reason = 'Preço acima do orçamento';
  const rejected = apply(submitted(), 'reject', 'approver', { reason });
  const report = JSON.parse(JSON.stringify(exportPurchaseTimeline(rejected)));
  assert.deepEqual(report, { schemaVersion: 1, purchaseId: rejected.id, status: 'REJECTED', timeline: rejected.timeline });
  assert.deepEqual(report.timeline.map(({ id, action, actorId, role }) => [id, action, actorId, role]), [
    ['T-1', 'create', 'requester', 'requester'], ['T-2', 'submit', 'requester', 'requester'],
    ['T-3', 'reject', 'approver', 'approver'],
  ]);
  assert.equal(report.timeline.at(-1).reason, reason);
  assert.deepEqual(exportPurchaseTimeline(rejected, { action: 'reject' }), {
    schemaVersion: 1, purchaseId: rejected.id, status: 'REJECTED', filters: { action: 'reject' }, timeline: [rejected.timeline.at(-1)],
  });
  const partialReceipts = receipt(receipt(approved(), 'REC-1', 10), 'REC-2', 20);
  const receiptExport = exportPurchaseTimeline(partialReceipts, { action: 'receive' });
  assert.deepEqual(receiptExport.timeline.map(event => [event.id, event.targetId, event.actorId]), [
    ['T-4', 'REC-1', 'warehouse'], ['T-5', 'REC-2', 'warehouse'],
  ]);
  assert.deepEqual(exportPurchaseTimeline(rejected, { action: 'pay' }).timeline, []);
  assert.throws(() => exportPurchaseTimeline(rejected, { action: ['reject', 'pay'] }), { code: 'INVALID_PURCHASE_TIMELINE_ACTION' });
  assert.deepEqual(exportPurchaseTimeline({ id: 'PO-LEGADO', status: 'DRAFT' }).timeline, []);
  const legacy = submitted();
  delete legacy.revision;
  assert.equal(apply(legacy, 'approve', 'approver').timeline.at(-1).reviewedPurchase.revision, 1);
});

test('filtra histórico de compras por intervalo UTC inclusivo e por evento', () => {
  const purchase = { id: 'PO-UTC', status: 'APPROVED', timeline: [
    { id: 'T-1', action: 'receive', occurredAt: '2026-12-24T23:59:59.999Z' },
    { id: 'T-2', action: 'receive', occurredAt: '2026-12-24T21:00:00-03:00' },
    { id: 'T-3', action: 'invoice', occurredAt: '2026-12-25T18:00:00.000Z' },
    { id: 'T-4', action: 'receive', occurredAt: '2026-12-25T23:59:59.999Z' },
    { id: 'T-5', action: 'receive', occurredAt: '2026-12-26T00:00:00.000Z' },
    { id: 'T-6', action: 'receive' },
  ] };
  const day = '2026-12-25';
  const filters = { action: 'receive', from: day, to: day };
  assert.deepEqual(exportPurchaseTimeline(purchase, filters), {
    schemaVersion: 1, purchaseId: purchase.id, status: purchase.status, filters, timeZone: 'UTC',
    timeline: [purchase.timeline[1], purchase.timeline[3]],
  });
  assert.deepEqual(exportPurchaseTimeline(purchase, { to: day }).timeline, purchase.timeline.slice(0, 4));
  assert.deepEqual(exportPurchaseTimeline(purchase, { from: day }).timeline, purchase.timeline.slice(1, 5));
  assert.throws(() => exportPurchaseTimeline(purchase, { from: '2026-02-30' }), { code: 'INVALID_PURCHASE_TIMELINE_DATES' });
  assert.throws(() => exportPurchaseTimeline(purchase, { from: day, to: '2026-12-24' }), { code: 'INVALID_PURCHASE_TIMELINE_DATES' });
});

test('concilia recebimento parcial, divergência justificada, pagamentos e estornos', () => {
  let purchase = receipt(approved(), 'NF-1', 80);
  assert.equal(purchase.status, 'PARTIALLY_RECEIVED');
  purchase = invoice(purchase, 100, 1_100);
  assert.equal(purchase.invoices[0].status, 'BLOCKED');
  assert.deepEqual(purchase.invoices[0].issues.map(({ code }) => code), ['QUANTITY', 'PRICE']);
  const blockedReadiness = readPurchaseInvoiceReleaseReadiness(purchase, 'NF-1');
  assert.equal(blockedReadiness.status, 'INSUFFICIENT_RECEIPTS');
  assert.deepEqual(blockedReadiness.currentIssues, [{ code: 'QUANTITY', sku: 'BLOCO', expected: '80', actual: '100' },
    { code: 'PRICE', sku: 'BLOCO', expected: '1000', actual: '1100' }]);
  assert.deepEqual(blockedReadiness.recordedIssues, blockedReadiness.currentIssues);
  const detailedReadiness = readPurchaseInvoiceReleaseReadiness(purchase, 'NF-1', { detail: '1' });
  assert.deepEqual(detailedReadiness.items, [{ sku: 'BLOCO', receivedQuantity: '80', invoicedQuantity: '0',
    availableQuantity: '80', invoiceQuantity: '100', shortageQuantity: '20' }]);
  assert.throws(() => readPurchaseInvoiceReleaseReadiness(purchase, 'NF-1', { releaseAction: '0' }, actor('controller')),
    { code: 'INVALID_PURCHASE_RELEASE_READINESS_ACTION' });
  const action = (role = 'controller', order = purchase) =>
    readPurchaseInvoiceReleaseReadiness(order, 'NF-1', { releaseAction: '1' }, actor(role)).releaseAction;
  assert.deepEqual(action(), { allowed: false, blocker: 'INSUFFICIENT_RECEIPTS' });
  assert.deepEqual(action('accounts'), { allowed: false, blocker: 'ACCESS_DENIED' });
  assert.deepEqual(action('controller', { ...purchase, status: 'CANCELLED' }), { allowed: false, blocker: 'PURCHASE_CANCELLED' });
  assert.deepEqual(action('controller', { ...purchase, status: 'SUBMITTED' }), { allowed: false, blocker: 'PURCHASE_APPROVAL_REQUIRED' });
  assert.deepEqual(exportPurchaseInvoiceDossier(purchase, 'NF-1'), {
    schemaVersion: 1, purchaseId: purchase.id, currency: purchase.currency, invoice: purchase.invoices[0], payments: [],
    timeline: [purchase.timeline.at(-1)], journal: [],
    paymentCoverage: { totalMinor: '110000', paidMinor: '0', registeredPaidMinor: '0', outstandingMinor: null,
      recordedMinor: '0', statementLinkedMinor: '0', referenceOnlyMinor: '0', reversedMinor: '0', status: 'NOT_PAYABLE', issues: [] },
  });
  assert.throws(() => apply(purchase, 'resolve', 'controller', { invoiceId: 'NF-1', reason: 'Preço renegociado' }),
    { statusCode: 409 });
  assert.throws(() => apply(purchase, 'pay', 'treasury', { invoiceId: 'NF-1', paymentId: 'P1' }), { statusCode: 409 });

  purchase = receipt(purchase, 'REC-20', 20);
  assert.equal(purchase.status, 'RECEIVED');
  const priceReadiness = readPurchaseInvoiceReleaseReadiness(purchase, 'NF-1');
  assert.equal(priceReadiness.status, 'PRICE_REVIEW_REQUIRED');
  assert.deepEqual(priceReadiness.currentIssues, [blockedReadiness.currentIssues[1]]);
  assert.deepEqual(priceReadiness.recordedIssues, blockedReadiness.recordedIssues);
  assert.equal(readPurchaseInvoiceReleaseReadiness(purchase, 'NF-1', { detail: '1' }).items[0].shortageQuantity, '0');
  assert.deepEqual(action(), { allowed: true, blocker: null });
  purchase = apply(purchase, 'resolve', 'controller', { invoiceId: 'NF-1', reason: 'Preço renegociado' });
  assert.equal(purchase.invoices[0].status, 'OPEN');
  assert.equal(purchase.invoices[0].resolution.acceptedIssues[0].code, 'PRICE');
  assert.equal(readPurchaseInvoiceReleaseReadiness(purchase, 'NF-1').status, 'NOT_BLOCKED');
  assert.deepEqual(action(), { allowed: false, blocker: 'NOT_BLOCKED' });
  const waiting = receipt(invoice(receipt(approved(), 'R80', 80)), 'R20', 20);
  assert.equal(readPurchaseInvoiceReleaseReadiness(waiting, 'NF-1').status, 'AWAITING_CONTROLLER');
  assert.deepEqual(readPurchaseInvoiceReleaseReadiness(waiting, 'NF-1').currentIssues, []);

  purchase = apply(purchase, 'pay', 'treasury', { invoiceId: 'NF-1', paymentId: 'P1', amountMinor: 10_000 });
  assert.equal(purchase.invoices[0].status, 'PARTIALLY_PAID');
  purchase = apply(purchase, 'pay', 'treasury', { invoiceId: 'NF-1', paymentId: 'P2' });
  assert.equal(purchase.invoices[0].status, 'PAID');
  assert.throws(() => apply(purchase, 'reconcile', 'controller', { paymentId: 'P2', reference: 'BANCO-2', amountMinor: 1 }),
    { statusCode: 409 });
  purchase = apply(purchase, 'reconcile', 'controller', { paymentId: 'P2', reference: 'BANCO-2', amountMinor: 100_000 });
  assert.equal(purchase.payments[1].status, 'RECONCILED');
  const coverage = readPurchaseInvoicePaymentCoverage(purchase, 'NF-1').coverage;
  assert.deepEqual(coverage, { totalMinor: '110000', paidMinor: '110000', registeredPaidMinor: '110000', outstandingMinor: '0',
    recordedMinor: '10000', statementLinkedMinor: '0', referenceOnlyMinor: '100000', reversedMinor: '0', status: 'CONSISTENT', issues: [] });
  const inconsistent = { ...purchase, invoices: [{ ...purchase.invoices[0], status: 'OPEN', paidMinor: 0 }] };
  assert.deepEqual(readPurchaseInvoicePaymentCoverage(inconsistent, 'NF-1').coverage.issues,
    ['PAID_AMOUNT_MISMATCH', 'INVOICE_STATUS_MISMATCH']);
  assert.deepEqual(netAccounts(purchase), {
    INVENTORY: 100_000, RECEIPT_CLEARING: 0, PURCHASE_PRICE_VARIANCE: 10_000, ACCOUNTS_PAYABLE: 0, BANK: -110_000,
  });

  const reversal = (type, id) => ({ type, id, reason: 'Estorno de aceite' });
  const inspectInvoiceReversal = () => readPurchaseInvoicePaymentCoverage(purchase, 'NF-1', { reversal: '1' });
  const pendingInvoiceReversal = inspectInvoiceReversal();
  assert.deepEqual(pendingInvoiceReversal.coverage, coverage);
  assert.deepEqual(pendingInvoiceReversal.reversalDependency, { status: 'DEPENDENT_PAYMENTS', payments: [
    { paymentId: 'P1', status: 'RECORDED', amountMinor: '10000', requiresBankReference: false },
    { paymentId: 'P2', status: 'RECONCILED', amountMinor: '100000', requiresBankReference: true },
  ] });
  assert.equal(readPurchaseInvoicePaymentCoverage(purchase, 'NF-1').reversalDependency, undefined);
  assert.throws(() => readPurchaseInvoicePaymentCoverage(purchase, 'NF-1', { reversal: '0' }),
    { code: 'INVALID_PURCHASE_INVOICE_REVERSAL_DEPENDENCY' });
  assert.throws(() => apply(purchase, 'reverse', 'controller', reversal('invoice', 'NF-1')), { statusCode: 409 });
  assert.throws(() => apply(purchase, 'reverse', 'controller', reversal('receipt', 'REC-20')), { statusCode: 409 });
  assert.throws(() => apply(purchase, 'reverse', 'controller', reversal('payment', 'P2')), { statusCode: 409 });
  purchase = apply(purchase, 'reverse', 'controller', { ...reversal('payment', 'P2'), reference: 'BANCO-2-ESTORNO' });
  assert.deepEqual(inspectInvoiceReversal().reversalDependency.payments.map(row => row.paymentId), ['P1']);
  purchase = apply(purchase, 'reverse', 'controller', reversal('payment', 'P1'));
  assert.deepEqual(inspectInvoiceReversal().reversalDependency, { status: 'NO_PAYMENT_DEPENDENCY', payments: [] });
  purchase = apply(purchase, 'reverse', 'controller', reversal('invoice', 'NF-1'));
  assert.deepEqual(inspectInvoiceReversal().reversalDependency, { status: 'ALREADY_REVERSED', payments: [] });
  const dossier = exportPurchasePaymentDossier(purchase, 'P2');
  assert.equal(dossier.payment.reversal.reference, 'BANCO-2-ESTORNO');
  assert.equal(dossier.payment.reconciliation.reference, 'BANCO-2');
  assert.equal(dossier.invoice.status, 'REVERSED');
  assert.equal(dossier.registered.role, 'treasury');
  assert.deepEqual(dossier.journal.map(({ id, reversalOf }) => [id, reversalOf]), [
    [dossier.payment.journalId, null], [dossier.payment.reversal.journalId, dossier.payment.journalId],
  ]);
  assert.throws(() => exportPurchasePaymentDossier(purchase, 'P3'), { statusCode: 404 });
  assert.throws(() => exportPurchasePaymentDossier(purchase, ['P2', 'P1']), { statusCode: 400 });
  purchase = apply(purchase, 'reverse', 'controller', reversal('receipt', 'REC-20'));
  purchase = apply(purchase, 'reverse', 'controller', reversal('receipt', 'NF-1'));
  const invoiceDossier = exportPurchaseInvoiceDossier(purchase, ' NF-1 ');
  assert.equal(invoiceDossier.invoice.status, 'REVERSED');
  assert.equal(invoiceDossier.paymentCoverage.reversedMinor, '110000');
  assert.equal(invoiceDossier.paymentCoverage.paidMinor, '0');
  assert.equal(invoiceDossier.paymentCoverage.outstandingMinor, null);
  assert.deepEqual(invoiceDossier.payments.map(payment => payment.id), ['P1', 'P2']);
  assert.deepEqual(invoiceDossier.timeline.map(({ action, targetId, targetType }) => [action, targetId, targetType ?? null]), [
    ['invoice', 'NF-1', null], ['resolve', 'NF-1', null], ['pay', 'P1', null], ['pay', 'P2', null], ['reconcile', 'P2', null],
    ['reverse', 'P2', 'payment'], ['reverse', 'P1', 'payment'], ['reverse', 'NF-1', 'invoice'],
  ]);
  assert.deepEqual(invoiceDossier.journal.map(({ id }) => id), [
    invoiceDossier.invoice.journalId, invoiceDossier.payments[0].journalId, invoiceDossier.payments[1].journalId,
    invoiceDossier.payments[1].reversal.journalId, invoiceDossier.payments[0].reversal.journalId, invoiceDossier.invoice.reversal.journalId,
  ]);
  assert.throws(() => exportPurchaseInvoiceDossier(purchase, 'NF-INEXISTENTE'), { statusCode: 404 });
  assert.throws(() => exportPurchaseInvoiceDossier(purchase, ['NF-1']), { statusCode: 400 });
  assert.equal(purchase.status, 'APPROVED');
  assert.equal(purchase.items[0].receivedQuantity, 0);
  assert.ok(Object.values(netAccounts(purchase)).every((balance) => balance === 0));
  purchase = apply(purchase, 'cancel', 'requester', { reason: 'Compra cancelada' });
  assert.equal(purchase.status, 'CANCELLED');
});

test('trava adulterações de escopo, alçada, repetição documental e quantidade', () => {
  const purchase = submitted();
  assert.throws(() => applyPurchaseAction(purchase, 'approve', {}, { ...actor('approver'), id: 'requester' }), { statusCode: 403 });
  assert.throws(() => applyPurchaseAction(purchase, 'approve', {}, { ...actor('approver'), approvalLimitMinor: 99_999 }), { statusCode: 403 });
  assert.throws(() => applyPurchaseAction(purchase, 'approve', {}, actor('approver', { ...branch, branchId: 'branch-2' })), { statusCode: 404 });
  assert.throws(() => applyPurchaseAction(purchase, 'approve', {}, actor('approver', { ...branch, companyId: 'company-2' })), { statusCode: 404 });
  assert.throws(() => apply(purchase, 'approve', 'warehouse'), { statusCode: 403 });
  const received = receipt(approved(), 'REC-80', 80);
  assert.throws(() => receipt(received, 'REC-21', 21), { statusCode: 409 });
  assert.throws(() => receipt(received, 'REC-80', 20), { statusCode: 409 });
  const posted = invoice(received, 80);
  assert.throws(() => invoice(posted, 80), { statusCode: 409 });
  assert.equal(received.invoices.length, 0);
  assert.equal(posted.journal.length, 2);
});

test('separa saldos por SKU e reserva saldo físico apenas para notas contabilizadas', () => {
  const payload = { ...createPayload, items: [{ sku: 'A', quantity: 5, unitPriceMinor: 200 }, { sku: 'B', quantity: 4, unitPriceMinor: 300 }] };
  let purchase = apply(null, 'create', 'requester', payload);
  purchase = apply(apply(purchase, 'submit', 'requester'), 'approve', 'approver');
  purchase = apply(purchase, 'receive', 'warehouse', { receiptId: 'R1', items: [{ sku: 'A', quantity: 5 }, { sku: 'B', quantity: 2 }] });
  purchase = apply(purchase, 'invoice', 'accounts', { invoiceId: 'N1', items: [{ sku: 'A', quantity: 1, unitPriceMinor: 200 }] });
  purchase = apply(purchase, 'invoice', 'accounts', { invoiceId: 'N2', items: [{ sku: 'A', quantity: 5, unitPriceMinor: 200 }] });
  assert.equal(purchase.invoices[1].issues[0].expected, 4);
  assert.throws(() => apply(purchase, 'invoice', 'accounts', { invoiceId: 'N3', items: [{ sku: 'C', quantity: 1, unitPriceMinor: 100 }] }),
    { statusCode: 409 });
  purchase = apply(purchase, 'invoice', 'accounts', { invoiceId: 'N3', items: [{ sku: 'B', quantity: 2, unitPriceMinor: 300 }] });
  assert.equal(purchase.invoices[2].status, 'OPEN');
  assert.equal(netAccounts(purchase).RECEIPT_CLEARING, -800);
});

test('preserva as revisões e exige nova aprovação depois de uma alteração', () => {
  let purchase = apply(submitted(), 'reject', 'approver', { reason: 'Rever quantidade' });
  assert.equal(purchase.status, 'REJECTED');
  const rejection = purchase.timeline.at(-1);
  assert.deepEqual(rejection.reviewedPurchase, { revision: 1, supplier: createPayload.supplier, currency: 'BRL', totalMinor: 100_000 });
  assert.throws(() => apply(purchase, 'submit', 'requester'), { statusCode: 409 });
  purchase = apply(purchase, 'amend', 'requester', { supplier: 'Fornecedor alternativo', items: items(80, 1_000), reason: 'Quantia corrigida' });
  assert.equal(purchase.totalMinor, 80_000);
  assert.equal(purchase.revision, 2);
  assert.equal(purchase.timeline.at(-1).previous.totalMinor, 100_000);
  purchase = apply(apply(purchase, 'submit', 'requester'), 'approve', 'approver');
  const approval = purchase.timeline.at(-1);
  assert.deepEqual(approval.reviewedPurchase, { revision: 2, supplier: 'Fornecedor alternativo', currency: 'BRL', totalMinor: 80_000 });
  purchase = apply(purchase, 'amend', 'requester', { items: items(81, 1_000), reason: 'Pedido atualizado' });
  assert.equal(purchase.status, 'DRAFT');
  assert.equal(purchase.approverId, undefined);
  assert.deepEqual(exportPurchaseTimeline(purchase, { action: 'reject' }).timeline, [rejection]);
  assert.deepEqual(exportPurchaseTimeline(purchase, { action: 'approve' }).timeline, [approval]);
  assert.throws(() => receipt(purchase, 'R1', 80), { statusCode: 409 });
});
