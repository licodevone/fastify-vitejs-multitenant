import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applySalesAction } from './index.mjs';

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
  assert.equal(order.invoices[0].outstandingMinor, 4_000);
  const returnPayload = { invoiceId: 'I1', returnId: 'D1', reason: 'Conferência comercial' };
  assert.throws(() => apply(order, 'return', 'warehouse', { ...returnPayload, items: [returnedLine('S1', 'P1', 70), returnedLine('S1', 'P2', 31)] }),
    { statusCode: 409 });
  order = apply(order, 'return', 'warehouse', { ...returnPayload, items: [returnedLine('S1', 'P1', 25), returnedLine('S1', 'P2', 25)] });
  assert.equal(order.invoices[0].status, 'REFUND_DUE');
  assert.equal(order.invoices[0].outstandingMinor, 0);
  assert.equal(order.invoices[0].refundableMinor, 6_000);
  assert.throws(() => apply(order, 'collect', 'treasury', { invoiceId: 'I1', receiptId: 'C2' }), { statusCode: 409 });
  assert.throws(() => apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'E1', amountMinor: 6_001 }), { statusCode: 409 });
  order = apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'E1', amountMinor: 2_000 });
  order = apply(order, 'refund', 'treasury', { returnId: 'D1', refundId: 'E2' });
  assert.equal(order.invoices[0].refundableMinor, 0);
  assert.equal(order.invoices[0].refundedMinor, 6_000);
  assert.equal(order.invoices[0].status, 'SETTLED');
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
