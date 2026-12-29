import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createPurchaseStore } from '../platform/store.mjs';
import { exportPurchaseReceiptReview, summarizePurchaseReceipts } from './receipt-review.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('conferência recorta valores e divergências registradas no SKU selecionado', () => {
  const occurredAt = '2026-12-01T10:00:00.000Z';
  const a = { sku: 'A', quantity: 1, unitPriceMinor: '9007199254740992', totalMinor: '9007199254740992' };
  const b = { sku: 'B', quantity: 2, unitPriceMinor: 50, totalMinor: 100 };
  const priceIssue = { sku: 'A', code: 'PRICE', expected: '9007199254740991', actual: '9007199254740992' };
  const quantityIssue = { sku: 'B', code: 'QUANTITY', expected: 1, actual: 2 };
  const purchase = { id: randomUUID(), currency: 'BRL', items: [a, b],
    receipts: [{ id: 'R-EST', status: 'REVERSED', occurredAt, items: [a, b], reversal: { occurredAt, reason: 'Recebimento devolvido' } }],
    invoices: [{ id: 'N-EST', status: 'REVERSED', occurredAt, items: [a, b], issues: [priceIssue, quantityIssue],
      resolution: { reason: 'Preço conferido', actorId: 'controladoria', occurredAt, acceptedIssues: [priceIssue] },
      reversal: { occurredAt, reason: 'Nota cancelada' } }] };

  const filters = { sku: 'A', invoiceStatus: 'REVERSED' };
  const report = summarizePurchaseReceipts(purchase, filters);
  const item = { ...a, quantity: '1' };
  assert.equal(report.currency, 'BRL');
  assert.deepEqual(report.receipts[0].items, [item]);
  assert.equal(report.receipts[0].reversalReason, 'Recebimento devolvido');
  assert.deepEqual(report.invoiceReview.invoices[0], {
    id: 'N-EST', status: 'REVERSED', occurredAt, reversedAt: occurredAt, items: [item], issues: [priceIssue],
    resolution: purchase.invoices[0].resolution, reversalReason: 'Nota cancelada',
  });
  assert.deepEqual(exportPurchaseReceiptReview(purchase, filters), { schemaVersion: 1, purchaseId: purchase.id, ...report });
  assert.equal(purchase.invoices[0].issues.length, 2);

  const byPrice = { ...filters, invoiceIssue: 'PRICE' };
  assert.deepEqual(summarizePurchaseReceipts(purchase, byPrice), { ...report, filters: byPrice });
  const byQuantity = { ...filters, invoiceIssue: 'QUANTITY' };
  assert.deepEqual(summarizePurchaseReceipts(purchase, byQuantity), {
    ...report, filters: byQuantity, invoiceReview: { ...report.invoiceReview, invoices: [] },
  });
  assert.equal(summarizePurchaseReceipts(purchase, { ...byQuantity, sku: 'B' }).invoiceReview.invoices[0].issues[0].code, 'QUANTITY');
  const allLines = summarizePurchaseReceipts(purchase, { invoiceIssue: 'PRICE' });
  assert.deepEqual(allLines.invoiceReview.invoices[0].issues.map(issue => issue.code), ['PRICE', 'QUANTITY']);
  const withClean = { ...purchase, invoices: [...purchase.invoices, { id: 'N-LIMPA', status: 'OPEN', occurredAt, items: [b] }] };
  assert.deepEqual(summarizePurchaseReceipts(withClean, { invoiceIssue: 'NONE' }).invoiceReview.invoices.map(invoice => invoice.id), ['N-LIMPA']);
  assert.throws(() => summarizePurchaseReceipts(purchase, { invoiceIssue: ['PRICE'] }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_ISSUE' });
});

test('conferência monetária separa estados, conserva valores exatos e sinaliza linhas históricas sem valor', () => {
  const line = (sku, totalMinor) => ({ sku, quantity: 1, totalMinor });
  const purchase = { id: randomUUID(), currency: 'BRL', items: [line('A', 0), line('B', 0)], receipts: [
    { id: 'R-1', status: 'RECORDED', items: [line('A', '9007199254740993'), line('A', 2), line('B', undefined)] },
    { id: 'R-2', status: 'REVERSED', items: [line('A', 3)] },
  ], invoices: [
    { id: 'N-1', status: 'OPEN', items: [line('A', '9007199254740991'), line('B', 7)] },
    { id: 'N-2', status: 'BLOCKED', items: [line('A', 4)] },
    { id: 'N-3', status: 'REVERSED', items: [line('A', 5)] },
  ] };
  const filters = { sku: 'A', amounts: '1', receiptStatus: 'REVERSED', invoiceStatus: 'BLOCKED' };
  const report = summarizePurchaseReceipts(purchase, filters);
  assert.deepEqual(report.amountReview, [{ sku: 'A', received: { knownMinor: '9007199254740995', missingLines: 0 },
    reversedReceipt: { knownMinor: '3', missingLines: 0 }, invoiced: { knownMinor: '9007199254740991', missingLines: 0 },
    blockedInvoice: { knownMinor: '4', missingLines: 0 }, reversedInvoice: { knownMinor: '5', missingLines: 0 },
    receivedMinusInvoicedMinor: '4' }]);
  const [legacy] = summarizePurchaseReceipts(purchase, { sku: 'B', amounts: '1' }).amountReview;
  assert.deepEqual(legacy.received, { knownMinor: '0', missingLines: 1 });
  assert.equal(legacy.receivedMinusInvoicedMinor, null);
  assert.deepEqual(exportPurchaseReceiptReview(purchase, filters), { schemaVersion: 1, purchaseId: purchase.id, ...report });
  assert.throws(() => summarizePurchaseReceipts(purchase, { amounts: '0' }), { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_AMOUNTS' });
});

test('pré-conferência de estorno usa o recebimento inteiro e considera somente notas contabilizadas vigentes', () => {
  const line = (sku, quantity) => ({ sku, quantity });
  const purchase = { id: randomUUID(), items: [line('A', 8), line('B', 8)], receipts: [
    { id: 'R-1', status: 'RECORDED', items: [line('A', 4), line('B', 6)] },
    { id: 'R-2', status: 'RECORDED', items: [line('A', 4), line('B', 2)] },
    { id: 'R-3', status: 'REVERSED', items: [line('B', 10)] },
  ], invoices: [
    { id: 'N-1', status: 'PARTIALLY_PAID', items: [line('A', 4), line('B', 4)] },
    { id: 'N-2', status: 'BLOCKED', items: [line('A', 8)] },
    { id: 'N-3', status: 'REVERSED', items: [line('B', 10)] },
  ] };
  const selection = { sku: 'A', receiptId: 'R-1', invoiceDependency: '1' };
  const report = summarizePurchaseReceipts(purchase, selection);
  assert.deepEqual(report.receipts[0].items, [line('A', '4')]);
  assert.deepEqual(report.receipts[0].invoiceDependency, { status: 'DEPENDENT_INVOICES',
    blockers: [{ sku: 'B', remainingQuantity: '2', invoicedQuantity: '4', shortageQuantity: '2' }] });
  assert.deepEqual(exportPurchaseReceiptReview(purchase, selection), { schemaVersion: 1, purchaseId: purchase.id, ...report });
  const all = summarizePurchaseReceipts(purchase, { invoiceDependency: '1' });
  assert.deepEqual(all.receipts.map(row => row.invoiceDependency.status),
    ['DEPENDENT_INVOICES', 'NO_INVOICE_DEPENDENCY', 'ALREADY_REVERSED']);
  const blockedSelection = { sku: 'A', dependencyStatus: 'DEPENDENT_INVOICES' };
  const blocked = summarizePurchaseReceipts(purchase, blockedSelection);
  assert.deepEqual(blocked.receipts, report.receipts);
  assert.deepEqual(blocked.dependencyCounts, { DEPENDENT_INVOICES: 1, NO_INVOICE_DEPENDENCY: 1, ALREADY_REVERSED: 0 });
  const noDependency = summarizePurchaseReceipts(purchase, { ...blockedSelection, dependencyStatus: 'NO_INVOICE_DEPENDENCY' });
  assert.deepEqual(noDependency.receipts.map(row => row.id), ['R-2']);
  assert.deepEqual(noDependency.items, blocked.items);
  assert.deepEqual(noDependency.invoiceReview, blocked.invoiceReview);
  assert.deepEqual(noDependency.dependencyCounts, blocked.dependencyCounts);
  assert.deepEqual(exportPurchaseReceiptReview(purchase, blockedSelection), { schemaVersion: 1, purchaseId: purchase.id, ...blocked });
  assert.throws(() => summarizePurchaseReceipts(purchase, { dependencyStatus: 'APPROVED' }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_DEPENDENCY_STATUS' });
  assert.throws(() => summarizePurchaseReceipts(purchase, { invoiceDependency: '0' }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_DEPENDENCY' });
});

test('intervalo UTC seleciona somente documentos e preserva os totais integrais por SKU', () => {
  const items = [{ sku: 'A', quantity: 1, totalMinor: '9007199254740993' }];
  const dates = [
    { id: 'ANTES', occurredAt: '2026-11-30T23:59:59.999Z' },
    { id: 'INICIO', occurredAt: '2026-11-30T21:00:00-03:00' },
    { id: 'FIM', occurredAt: '2026-12-01T23:59:59.999Z' },
    { id: 'DEPOIS', occurredAt: '2026-12-02T00:00:00Z' },
    { id: 'SEM-DATA' },
  ];
  const purchase = { id: randomUUID(), items, receipts: dates.map(date => ({ ...date, items, status: 'RECORDED' })),
    invoices: dates.map(date => ({ ...date, items, status: 'BLOCKED' })) };
  const filters = { sku: 'A', receiptStatus: 'RECORDED', invoiceStatus: 'BLOCKED', amounts: '1', from: '2026-12-01', to: '2026-12-01' };
  const full = summarizePurchaseReceipts(purchase, { amounts: '1' });
  const sliced = summarizePurchaseReceipts(purchase, filters);
  assert.deepEqual(sliced.receipts.map(row => row.id), ['INICIO', 'FIM']);
  assert.deepEqual(sliced.invoiceReview.invoices.map(row => row.id), ['INICIO', 'FIM']);
  assert.deepEqual(sliced.items, full.items);
  assert.deepEqual(sliced.amountReview, full.amountReview);
  assert.deepEqual(sliced.invoiceReview.summary, full.invoiceReview.summary);
  assert.deepEqual(exportPurchaseReceiptReview(purchase, filters), { schemaVersion: 1, purchaseId: purchase.id, ...sliced });
  assert.deepEqual(summarizePurchaseReceipts(purchase, { to: '2026-11-30' }).receipts.map(row => row.id), ['ANTES']);
  assert.deepEqual(summarizePurchaseReceipts(purchase, { from: '2026-12-02' }).invoiceReview.invoices.map(row => row.id), ['DEPOIS']);
  for (const selection of [{ from: '2026-02-30' }, { to: ['2026-12-01'] }, { from: '2026-12-02', to: '2026-12-01' }]) {
    assert.throws(() => summarizePurchaseReceipts(purchase, selection), { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_DATE_RANGE' });
  }
});

test('histórico de notas filtra pela liberação manual em UTC sem reduzir os recebimentos ou os totais', () => {
  const items = [{ sku: 'A', quantity: 1, totalMinor: '75' }];
  const occurredAt = '2026-11-30T15:00:00Z';
  const releases = [
    ['ANTES', 'OPEN', '2026-11-30T23:59:59.999Z'],
    ['INICIO', 'OPEN', '2026-11-30T21:00:00-03:00'],
    ['FIM', 'REVERSED', '2026-12-01T23:59:59.999Z'],
    ['DEPOIS', 'PAID', '2026-12-02T00:00:00Z'],
    ['AUTOMATICA', 'OPEN', undefined],
  ];
  const purchase = { id: randomUUID(), items, receipts: [{ id: 'R-1', items, status: 'RECORDED', occurredAt }],
    invoices: releases.map(([id, status, releaseAt]) => ({ id, status, items, occurredAt,
      ...(releaseAt ? { resolution: { occurredAt: releaseAt, reason: 'Conferência', actorId: 'controller' } }
        : { postedAt: '2026-12-01T15:00:00Z' }) })) };
  const filters = { amounts: '1', releasedFrom: '2026-12-01', releasedTo: '2026-12-01' };
  const full = summarizePurchaseReceipts(purchase, { amounts: '1' });
  const filtered = summarizePurchaseReceipts(purchase, filters);
  assert.deepEqual(filtered.invoiceReview.invoices.map(row => row.id), ['INICIO', 'FIM']);
  assert.deepEqual(filtered.invoiceReview.summary, full.invoiceReview.summary);
  assert.deepEqual(filtered.invoiceReview.items, full.invoiceReview.items);
  assert.deepEqual(filtered.receipts, full.receipts);
  assert.deepEqual(filtered.amountReview, full.amountReview);
  assert.deepEqual(summarizePurchaseReceipts(purchase, { ...filters, invoiceStatus: 'REVERSED' }).invoiceReview.invoices.map(row => row.id),
    ['FIM']);
  assert.deepEqual(summarizePurchaseReceipts(purchase, { ...filters, from: '2026-12-01' }).invoiceReview.invoices, []);
  assert.deepEqual(exportPurchaseReceiptReview(purchase, filters), { schemaVersion: 1, purchaseId: purchase.id, ...filtered });
  for (const selection of [{ releasedFrom: '2026-02-30' }, { releasedTo: ['2026-12-01'] },
    { releasedFrom: '2026-12-02', releasedTo: '2026-12-01' }]) {
    assert.throws(() => summarizePurchaseReceipts(purchase, selection), { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_RELEASE_RANGE' });
  }
});

test('conferência de recebimentos e notas preserva quantidades exatas e evidência no escopo da filial', { skip: !testUrl }, async t => {
  const schema = `erp_receipt_review_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await db.query(await readFile(new URL('../platform/001-initial.sql', import.meta.url), 'utf8'));
  await db.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'); INSERT INTO erp_branch VALUES ('a', 'sp', 'Filial SP', 'BR-SP'), ('a', 'mg', 'Filial MG', 'BR-MG')");

  const id = randomUUID();
  const actor = { companyId: 'a', branchId: 'sp' };
  const occurredAt = '2026-12-01T10:00:00.000Z';
  const reversedAt = '2026-12-02T10:00:00.000Z';
  const largeQuantity = 5_000_000_000_000_000;
  const line = (sku, quantity) => ({ sku, quantity });
  const purchase = { id, items: [line('A', largeQuantity), line('B', 2), line('C', 1)], receipts: [
    { id: 'R-1', status: 'REVERSED', occurredAt, reversal: { occurredAt: reversedAt }, items: [line('A', largeQuantity)] },
    { id: 'R-2', status: 'REVERSED', occurredAt, items: [line('A', largeQuantity)] },
    { id: 'R-3', status: 'RECORDED', occurredAt, items: [line('A', 3), line('B', 2)] },
  ], invoices: [
    { id: 'N-1', status: 'OPEN', occurredAt, items: [line('A', 4)] },
    { id: 'N-2', status: 'PARTIALLY_PAID', occurredAt, items: [line('B', 1)] },
    { id: 'N-3', status: 'PAID', occurredAt, items: [line('B', 1)] },
    { id: 'N-4', status: 'BLOCKED', occurredAt, items: [line('C', 1)] },
    { id: 'N-5', status: 'REVERSED', occurredAt, reversal: { occurredAt: reversedAt }, items: [line('A', largeQuantity)] },
    { id: 'N-6', status: 'REVERSED', occurredAt, items: [line('A', largeQuantity)] },
  ] };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)', [id, actor.companyId, actor.branchId, purchase]);
  const purchases = createPurchaseStore(db);
  const snapshot = await purchases.get(actor, id);
  const [legacy] = summarizePurchaseReceipts(snapshot, { sku: 'A', amounts: '1' }).amountReview;
  assert.equal(legacy.received.missingLines, 1);
  assert.equal(legacy.reversedReceipt.missingLines, 2);
  assert.equal(legacy.receivedMinusInvoicedMinor, null);
  const review = summarizePurchaseReceipts(snapshot);
  assert.deepEqual(review.items, [
    { sku: 'A', orderedQuantity: '5000000000000000', receivedQuantity: '3', reversedQuantity: '10000000000000000', pendingQuantity: '4999999999999997' },
    { sku: 'B', orderedQuantity: '2', receivedQuantity: '2', reversedQuantity: '0', pendingQuantity: '0' },
    { sku: 'C', orderedQuantity: '1', receivedQuantity: '0', reversedQuantity: '0', pendingQuantity: '1' },
  ]);
  assert.deepEqual(review.receipts[0], { id: 'R-1', status: 'REVERSED', occurredAt, reversedAt, items: [line('A', '5000000000000000')] });
  assert.equal(review.receipts[1].reversedAt, null);
  assert.deepEqual(review.invoiceReview.summary, { active: '3', blocked: '1', reversed: '2' });
  assert.deepEqual(review.invoiceReview.items, [
    { sku: 'A', orderedQuantity: '5000000000000000', receivedQuantity: '3', invoicedQuantity: '4', blockedInvoiceQuantity: '0',
      reversedInvoiceQuantity: '10000000000000000', orderedMinusInvoicedQuantity: '4999999999999996', receivedMinusInvoicedQuantity: '-1' },
    { sku: 'B', orderedQuantity: '2', receivedQuantity: '2', invoicedQuantity: '2', blockedInvoiceQuantity: '0',
      reversedInvoiceQuantity: '0', orderedMinusInvoicedQuantity: '0', receivedMinusInvoicedQuantity: '0' },
    { sku: 'C', orderedQuantity: '1', receivedQuantity: '0', invoicedQuantity: '0', blockedInvoiceQuantity: '1',
      reversedInvoiceQuantity: '0', orderedMinusInvoicedQuantity: '1', receivedMinusInvoicedQuantity: '0' },
  ]);
  assert.deepEqual(review.invoiceReview.invoices[4], { id: 'N-5', status: 'REVERSED', occurredAt, reversedAt, items: [line('A', '5000000000000000')] });
  assert.deepEqual(summarizePurchaseReceipts({ items: [], receipts: [] }).invoiceReview,
    { summary: { active: '0', blocked: '0', reversed: '0' }, items: [], invoices: [] });
  const exported = JSON.parse(JSON.stringify(exportPurchaseReceiptReview(snapshot)));
  assert.deepEqual(exported, { schemaVersion: 1, purchaseId: id, ...review });
  const selected = summarizePurchaseReceipts(snapshot, { sku: ' A ' });
  assert.deepEqual(selected.filters, { sku: 'A' });
  assert.deepEqual(selected.items, [review.items[0]]);
  assert.deepEqual(selected.receipts.map(receipt => [receipt.id, receipt.items]), [
    ['R-1', [line('A', '5000000000000000')]], ['R-2', [line('A', '5000000000000000')]], ['R-3', [line('A', '3')]],
  ]);
  assert.deepEqual(selected.invoiceReview, {
    summary: { active: '1', blocked: '0', reversed: '2' },
    items: [review.invoiceReview.items[0]],
    invoices: review.invoiceReview.invoices.filter(invoice => invoice.items.some(item => item.sku === 'A')),
  });
  assert.deepEqual(exportPurchaseReceiptReview(snapshot, { sku: ' A ' }), { schemaVersion: 1, purchaseId: id, ...selected });
  for (const [invoiceStatus, invoiceIds] of [['ACTIVE', ['N-1']], ['BLOCKED', []], ['REVERSED', ['N-5', 'N-6']]]) {
    const filters = { sku: 'A', invoiceStatus };
    const filtered = summarizePurchaseReceipts(snapshot, filters);
    assert.deepEqual(filtered, {
      ...selected, filters,
      invoiceReview: { ...selected.invoiceReview, invoices: selected.invoiceReview.invoices.filter(invoice => invoiceIds.includes(invoice.id)) },
    });
    assert.deepEqual(exportPurchaseReceiptReview(snapshot, filters), { schemaVersion: 1, purchaseId: id, ...filtered });
  }
  const blockedOnly = summarizePurchaseReceipts(snapshot, { invoiceStatus: 'BLOCKED' });
  assert.deepEqual(blockedOnly.filters, { invoiceStatus: 'BLOCKED' });
  assert.deepEqual(blockedOnly.items, review.items);
  assert.deepEqual(blockedOnly.invoiceReview.invoices.map(invoice => invoice.id), ['N-4']);
  assert.deepEqual(blockedOnly.invoiceReview.summary, review.invoiceReview.summary);
  const documentFilters = { receiptId: ' R-2 ', receiptStatus: 'REVERSED', invoiceId: 'N-1', invoiceStatus: 'ACTIVE' };
  const scopedHistory = summarizePurchaseReceipts(snapshot, documentFilters);
  assert.deepEqual(scopedHistory, { ...review, filters: { ...documentFilters, receiptId: 'R-2' }, receipts: [review.receipts[1]],
    invoiceReview: { ...review.invoiceReview, invoices: [review.invoiceReview.invoices[0]] } });
  assert.deepEqual(exportPurchaseReceiptReview(snapshot, documentFilters), { schemaVersion: 1, purchaseId: id, ...scopedHistory });
  const reversalFilters = { from: '2026-12-01', to: '2026-12-01', reversedFrom: '2026-12-02', reversedTo: '2026-12-02' };
  const datedReversals = summarizePurchaseReceipts(snapshot, reversalFilters);
  assert.deepEqual(datedReversals, { ...review, filters: reversalFilters, receipts: [review.receipts[0]],
    invoiceReview: { ...review.invoiceReview, invoices: [review.invoiceReview.invoices[4]] } });
  assert.deepEqual(exportPurchaseReceiptReview(snapshot, reversalFilters), { schemaVersion: 1, purchaseId: id, ...datedReversals });
  assert.deepEqual(summarizePurchaseReceipts(snapshot, { reversedTo: '2026-12-01' }).receipts, []);
  assert.deepEqual(summarizePurchaseReceipts(snapshot, { reversedFrom: '2026-12-03' }).invoiceReview.invoices, []);
  assert.throws(() => summarizePurchaseReceipts(snapshot, { reversedFrom: '2026-12-02', reversedTo: '2026-12-01' }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_REVERSAL_RANGE' });
  const mismatched = summarizePurchaseReceipts(snapshot, { sku: 'B', receiptId: 'R-2', invoiceId: 'N-2', invoiceStatus: 'REVERSED' });
  assert.deepEqual(mismatched.items, [review.items[1]]);
  assert.deepEqual(mismatched.receipts, []);
  assert.deepEqual(mismatched.invoiceReview.invoices, []);
  assert.throws(() => summarizePurchaseReceipts(snapshot, { receiptId: ['R-1', 'R-2'] }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_DOCUMENT_ID' });
  assert.throws(() => summarizePurchaseReceipts(snapshot, { receiptStatus: 'ACTIVE' }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_RECEIPT_STATUS' });
  assert.throws(() => summarizePurchaseReceipts(snapshot, { invoiceStatus: ['BLOCKED'] }),
    { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_STATUS' });
  assert.deepEqual(summarizePurchaseReceipts(snapshot, { sku: 'AUSENTE' }), { filters: { sku: 'AUSENTE' },
    items: [], receipts: [], invoiceReview: { summary: { active: '0', blocked: '0', reversed: '0' }, items: [], invoices: [] } });
  assert.throws(() => summarizePurchaseReceipts(snapshot, { sku: [] }), { code: 'INVALID_PURCHASE_RECEIPT_REVIEW_SKU' });
  assert.deepEqual(snapshot, purchase);
  assert.deepEqual(await purchases.get(actor, id), purchase);
  await assert.rejects(purchases.get({ ...actor, branchId: 'mg' }, id), { code: 'PURCHASE_NOT_FOUND' });
});
