import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applySalesAction, exportSalesInvoiceDossier, exportSalesSettlement, exportSalesTimeline } from './index.mjs';

const scope = { companyId: 'c1', branchId: 'b1' };
const apply = (order, action, role, payload = {}) =>
  applySalesAction(order, action, payload, { id: role, role, ...scope });

function confirmed() {
  const order = apply(null, 'create', 'sales', {
    id: 'OV-01', customer: 'Cliente', items: [{ sku: 'A', quantity: 100, unitPriceMinor: 200 }],
  });
  return apply(order, 'confirm', 'sales_manager');
}

const reserveLine = (positionId, quantity, availableQuantity = quantity) => ({ sku: 'A', positionId, quantity, availableQuantity });
const shipLine = (allocationId, positionId, quantity) => ({ sku: 'A', allocationId, positionId, quantity });
const billedLine = (shipmentId, quantity) => ({ sku: 'A', shipmentId, quantity });
const returnedLine = (shipmentId, positionId, quantity) => ({ ...billedLine(shipmentId, quantity), positionId });

function singleInvoice() {
  let order = apply(confirmed(), 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 100)] });
  order = apply(order, 'ship', 'warehouse', { shipmentId: 'S1', items: [shipLine('R1', 'P1', 100)] });
  return apply(order, 'invoice', 'billing', { invoiceId: 'I1', items: [billedLine('S1', 100)] });
}

test('exporta os eventos de vendas na ordem de registro com autoria e referências', () => {
  const order = singleInvoice();
  const report = JSON.parse(JSON.stringify(exportSalesTimeline(order)));
  assert.deepEqual(report, { schemaVersion: 1, orderId: order.id, status: order.status, timeline: order.timeline });
  assert.deepEqual(report.timeline.map(({ action, role, actorId, targetId }) => [action, role, actorId, targetId]), [
    ['create', 'sales', 'sales', order.id],
    ['confirm', 'sales_manager', 'sales_manager', order.id],
    ['allocate', 'warehouse', 'warehouse', 'R1'],
    ['ship', 'warehouse', 'warehouse', 'S1'],
    ['invoice', 'billing', 'billing', 'I1'],
  ]);
  const { timeline, ...legacyOrder } = order;
  assert.deepEqual(exportSalesTimeline(legacyOrder).timeline, []);
});

test('reserva duas posições e expede em partes, prevenindo expedição e faturamento duplicados', () => {
  const order = confirmed();
  assert.throws(() => apply(order, 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 30, 20)] }), { statusCode: 409 });
  assert.throws(() => apply(order, 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 51), reserveLine('P2', 50)] }), { statusCode: 409 });
  assert.throws(() => apply(order, 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 30), reserveLine('P1', 30)] }), { statusCode: 400 });

  let next = apply(order, 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 60), reserveLine('P2', 40)] });
  next = apply(next, 'ship', 'warehouse', { shipmentId: 'S1', items: [shipLine('R1', 'P1', 60)] });
  assert.equal(next.status, 'PARTIALLY_SHIPPED');
  assert.throws(() => apply(next, 'ship', 'warehouse', { shipmentId: 'S2', items: [shipLine('R1', 'P1', 1)] }), { statusCode: 409 });
  assert.throws(() => apply(next, 'invoice', 'billing', { invoiceId: 'I1', items: [billedLine('S1', 61)] }), { statusCode: 409 });
  next = apply(next, 'invoice', 'billing', { invoiceId: 'I1', items: [billedLine('S1', 55)] });
  assert.throws(() => apply(next, 'invoice', 'billing', { invoiceId: 'I2', items: [billedLine('S1', 6)] }), { statusCode: 409 });
  next = apply(next, 'ship', 'warehouse', { shipmentId: 'S2', items: [shipLine('R1', 'P2', 40)] });
  next = apply(next, 'invoice', 'billing', { invoiceId: 'I2', items: [billedLine('S1', 5), billedLine('S2', 40)] });
  assert.equal(next.status, 'SHIPPED');
  assert.equal(next.invoices[1].totalMinor, 9_000);
  assert.equal(order.stockEffects.length, 0);
  assert.deepEqual(next.stockEffects.map(({ kind, quantity }) => [kind, quantity]), [
    ['RESERVE', 60], ['RESERVE', 40], ['SHIP_RESERVED', 60], ['SHIP_RESERVED', 40],
  ]);
});

test('calcula crédito e reembolso depois de recebimento parcial', () => {
  let order = singleInvoice();
  order = apply(order, 'collect', 'treasury', { invoiceId: 'I1', receiptId: 'C1', amountMinor: 16_000 });
  order = apply(order, 'reconcile', 'controller', {
    receiptId: 'C1', statementEntryId: 'e83bfcc6-8fd5-478b-a4df-6ff9e1c7070c', reason: 'Entrada conferida',
  });
  const reconciledCredit = order.receipts[0].reconciliation;
  assert.equal(order.invoices[0].outstandingMinor, 4_000);
  const returnPayload = { invoiceId: 'I1', returnId: 'D1', reason: 'Conferência comercial' };
  assert.throws(() => apply(order, 'return', 'warehouse', { ...returnPayload, items: [returnedLine('S1', 'P1', 70), returnedLine('S1', 'P2', 31)] }),
    { statusCode: 409 });
  order = apply(order, 'return', 'warehouse', { ...returnPayload, items: [returnedLine('S1', 'P1', 25), returnedLine('S1', 'P2', 25)] });
  assert.equal(order.invoices[0].status, 'REFUND_DUE');
  assert.equal(order.invoices[0].outstandingMinor, 0);
  assert.equal(order.invoices[0].refundableMinor, 6_000);
  const review = (role = 'treasury', record = order) => exportSalesInvoiceDossier(record, 'I1', {
    refundReadiness: '1', actor: { role },
  }).refundReadiness;
  assert.deepEqual(review(), { invoiceRefundableMinor: '6000', returns: [{ returnId: 'D1', refundedMinor: '0',
    remainingCreditMinor: '10000', limitMinor: '6000', allowed: true, blocker: null }] });
  assert.equal(review('controller').returns[0].blocker, 'SALES_REFUND_ACCESS_DENIED');
  const legacy = structuredClone(order);
  delete legacy.invoices[0].refundableMinor;
  assert.equal(review('treasury', legacy).returns[0].limitMinor, null);
  assert.equal(review('treasury', legacy).returns[0].blocker, 'SALES_REFUND_INVOICE_BALANCE_UNKNOWN');
  assert.throws(() => exportSalesInvoiceDossier(order, 'I1', { refundReadiness: '0' }), { code: 'INVALID_SALES_REFUND_READINESS' });
  assert.throws(() => apply(order, 'collect', 'treasury', { invoiceId: 'I1', receiptId: 'C2' }), { statusCode: 409 });
  assert.throws(() => apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'E1', amountMinor: 6_001 }), { statusCode: 409 });
  order = apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'C1', amountMinor: 2_000 });
  assert.deepEqual(review().returns[0], { returnId: 'D1', refundedMinor: '2000', remainingCreditMinor: '8000',
    limitMinor: '4000', allowed: true, blocker: null });
  order = apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'E2' });
  assert.equal(order.invoices[0].refundableMinor, 0);
  assert.equal(order.invoices[0].refundedMinor, 6_000);
  assert.deepEqual(review().returns[0], { returnId: 'D1', refundedMinor: '6000', remainingCreditMinor: '4000',
    limitMinor: '0', allowed: false, blocker: 'SALES_REFUND_INVOICE_EXHAUSTED' });
  assert.equal(order.invoices[0].status, 'SETTLED');
  assert.deepEqual(order.receipts[0].reconciliation, reconciledCredit);
  const receiptDossier = exportSalesSettlement(order, 'receipts', 'C1');
  assert.equal(receiptDossier.kind, 'RECEIPT');
  assert.equal(receiptDossier.registered.action, 'collect');
  assert.deepEqual(receiptDossier.settlement, order.receipts[0]);
  assert.deepEqual(receiptDossier.journal.map(row => row.kind), ['COLLECTION']);
  const refundDossier = exportSalesSettlement(order, 'refunds', 'C1');
  assert.equal(refundDossier.kind, 'REFUND');
  assert.equal(refundDossier.registered.action, 'refund');
  assert.deepEqual(refundDossier.settlement, order.refunds[0]);
  assert.deepEqual(refundDossier.journal.map(row => row.kind), ['REFUND']);
  assert.equal(exportSalesSettlement({ ...order, timeline: undefined }, 'refunds', 'C1').registered, null);
  assert.throws(() => exportSalesSettlement(order, 'invoices', 'I1'), { statusCode: 404 });
  assert.throws(() => exportSalesSettlement(order, 'receipts', 'E2'), { statusCode: 404 });
  const invoiceDossier = exportSalesInvoiceDossier({
    ...order,
    timeline: [...order.timeline, { action: 'reconcile', targetType: 'REFUND', targetId: 'C1' },
      { action: 'collect', targetId: 'E2' }, { action: 'invoice', targetId: 'D1' }],
    journal: [...order.journal, { kind: 'COLLECTION', reference: 'E2' }, { kind: 'INVOICE', reference: 'D1' }],
  }, 'I1');
  assert.deepEqual(invoiceDossier.invoice, order.invoices[0]);
  assert.deepEqual(invoiceDossier.shipments.map(row => row.id), ['S1']);
  assert.deepEqual(invoiceDossier.receipts, order.receipts);
  assert.deepEqual(invoiceDossier.returns, order.returns);
  assert.deepEqual(invoiceDossier.refunds, order.refunds);
  assert.deepEqual(invoiceDossier.journal.map(row => row.kind), ['INVOICE', 'COLLECTION', 'RETURN', 'REFUND', 'REFUND']);
  assert.deepEqual(invoiceDossier.timeline.map(row => row.action), ['invoice', 'collect', 'reconcile', 'return', 'refund', 'refund', 'reconcile']);
  assert.throws(() => exportSalesInvoiceDossier(order, 'OUTRA'), { statusCode: 404 });
  assert.throws(() => apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'E3' }), { statusCode: 409 });
  const accounts = {};
  for (const { lines } of order.journal) {
    assert.equal(lines.reduce((net, line) => net + line.debitMinor - line.creditMinor, 0), 0);
    for (const { account, debitMinor, creditMinor } of lines) accounts[account] = (accounts[account] ?? 0) + debitMinor - creditMinor;
  }
  assert.equal(accounts.ACCOUNTS_RECEIVABLE, 0);
  assert.equal(accounts.BANK, 10_000);
});

test('isola venda por escopo e invalida papéis e referências duplicadas', () => {
  const order = singleInvoice();
  assert.throws(() => apply(order, 'invoice', 'sales', { invoiceId: 'I2', items: [billedLine('S1', 1)] }), { statusCode: 403 });
  assert.throws(() => applySalesAction(order, 'collect', {}, { role: 'treasury', id: 'u', companyId: 'c2', branchId: 'b1' }), { statusCode: 404 });
  const paid = apply(order, 'collect', 'treasury', { invoiceId: 'I1', receiptId: 'C1', amountMinor: 1_000 });
  assert.throws(() => apply(paid, 'collect', 'treasury', { invoiceId: 'I1', receiptId: 'C1', amountMinor: 1_000 }), { statusCode: 409 });
});

test('devolução limita cada lote, incluindo saldo sem lote, entre faturas da mesma expedição', () => {
  let order = confirmed();
  const position = 'principal';
  const batches = [['R1', 2, 'L-01'], ['R2', 3, 'L-02'], ['R3', 1, undefined]];
  for (const [allocationId, quantity, lotCode] of batches) {
    order = apply(order, 'allocate', 'warehouse', {
      allocationId, items: [{ ...reserveLine(position, quantity), lotCode }],
    });
  }
  order = apply(order, 'ship', 'warehouse', {
    shipmentId: 'S1', items: batches.map(([allocation, quantity]) => shipLine(allocation, position, quantity)),
  });
  for (const invoiceId of ['I1', 'I2']) {
    order = apply(order, 'invoice', 'billing', { invoiceId, items: [billedLine('S1', 3)] });
  }
  const line = (quantity, lotCode) => ({ ...returnedLine('S1', position, quantity), lotCode });
  const receive = (invoiceId, returnId, items) => apply(order, 'return', 'warehouse', {
    invoiceId, returnId, items, lotInspectionReference: 'CONT-01', reason: 'Lotes recebidos e conferidos',
  });
  assert.throws(() => receive('I1', 'D1', [line(2)]), { code: 'SALES_RETURN_LOT_QUANTITY' });
  assert.throws(() => receive('I1', 'D1', [line(1, 'L-01'), line(1, 'l-01')]), { statusCode: 400 });
  order = receive('I1', 'D1', [line(2, 'L-01'), line(1, 'L-02')]);
  assert.throws(() => receive('I2', 'D2', [line(1, 'L-01')]), { code: 'SALES_RETURN_LOT_QUANTITY' });
  assert.throws(() => receive('I2', 'D2', [line(3, 'L-02')]), { code: 'SALES_RETURN_LOT_QUANTITY' });
  assert.throws(() => receive('I2', 'D2', [{ ...line(1, 'L-02'), positionId: 'outro' }]), { code: 'SALES_RETURN_LOT_POSITION' });
  order = receive('I2', 'D2', [line(2, 'L-02'), line(1)]);
  assert.deepEqual(order.invoices.map(({ status }) => status), ['RETURNED', 'RETURNED']);
  assert.deepEqual(order.returns[1].items.map(({ lotCode }) => lotCode), ['L-02', undefined]);
});

test('libera apenas itens não expedidos e permite realocar o saldo', () => {
  let order = apply(confirmed(), 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 100)] });
  order = apply(order, 'ship', 'warehouse', { shipmentId: 'S1', items: [shipLine('R1', 'P1', 60)] });
  const release = { releaseId: 'L1', reason: 'Transferir separação' };
  assert.throws(() => apply(order, 'release', 'warehouse', { ...release, items: [shipLine('R1', 'P1', 41)] }), { statusCode: 409 });
  order = apply(order, 'release', 'warehouse', { ...release, items: [shipLine('R1', 'P1', 40)] });
  assert.equal(order.stockEffects.at(-1).kind, 'RELEASE_RESERVED');
  assert.equal(order.stockEffects.at(-1).quantity, 40);
  assert.throws(() => apply(order, 'ship', 'warehouse', { shipmentId: 'S2', items: [shipLine('R1', 'P1', 1)] }), { statusCode: 409 });
  assert.throws(() => apply(order, 'cancel', 'sales_manager', { reason: 'Cliente desistiu' }), { statusCode: 409 });
  order = apply(order, 'allocate', 'warehouse', { allocationId: 'R2', items: [reserveLine('P2', 40)] });
  order = apply(order, 'ship', 'warehouse', { shipmentId: 'S2', items: [shipLine('R2', 'P2', 40)] });
  assert.equal(order.status, 'SHIPPED');
});

test('cancela venda não expedida e libera reservas restantes uma única vez', () => {
  let order = apply(confirmed(), 'allocate', 'warehouse', { allocationId: 'R1', items: [reserveLine('P1', 25), reserveLine('P2', 50)] });
  order = apply(order, 'release', 'warehouse', {
    releaseId: 'L1', reason: 'Replanejamento', items: [shipLine('R1', 'P2', 10)],
  });
  assert.throws(() => apply(order, 'cancel', 'sales', { reason: 'Cliente desistiu' }), { statusCode: 403 });
  const previousEffects = order.stockEffects.length;
  order = apply(order, 'cancel', 'sales_manager', { reason: 'Cliente desistiu' });
  assert.equal(order.status, 'CANCELLED');
  assert.equal(order.cancellation.reason, 'Cliente desistiu');
  assert.deepEqual(order.stockEffects.slice(previousEffects).map(({ kind, positionId, quantity }) => [kind, positionId, quantity]), [
    ['RELEASE_RESERVED', 'P1', 25], ['RELEASE_RESERVED', 'P2', 40],
  ]);
  assert.throws(() => apply(order, 'cancel', 'sales_manager', { reason: 'Repetir' }), { statusCode: 409 });
});
