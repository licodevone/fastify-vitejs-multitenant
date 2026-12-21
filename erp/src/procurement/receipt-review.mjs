import { isPostedInvoice } from './index.mjs';

function summarizePurchaseInvoices(purchase, items) {
  const summary = { active: 0n, blocked: 0n, reversed: 0n };
  const quantities = new Map();
  const invoices = (purchase.invoices ?? []).map(invoice => {
    const group = isPostedInvoice(invoice) ? 'active'
      : invoice.status === 'BLOCKED' ? 'blocked' : invoice.status === 'REVERSED' ? 'reversed' : null;
    if (group) summary[group] += 1n;
    const lines = invoice.items.map(({ sku, quantity }) => {
      const amount = BigInt(quantity);
      if (group) {
        const total = quantities.get(sku) ?? { active: 0n, blocked: 0n, reversed: 0n };
        total[group] += amount;
        quantities.set(sku, total);
      }
      return { sku, quantity: amount.toString() };
    });
    return { id: invoice.id, status: invoice.status, occurredAt: invoice.occurredAt ?? null,
      reversedAt: invoice.reversal?.occurredAt ?? null, items: lines };
  });
  return {
    summary: Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, value.toString()])),
    items: items.map(({ sku, orderedQuantity, receivedQuantity }) => {
      const { active, blocked, reversed } = quantities.get(sku) ?? { active: 0n, blocked: 0n, reversed: 0n };
      return { sku, orderedQuantity, receivedQuantity, invoicedQuantity: active.toString(),
        blockedInvoiceQuantity: blocked.toString(), reversedInvoiceQuantity: reversed.toString(),
        orderedMinusInvoicedQuantity: (BigInt(orderedQuantity) - active).toString(),
        receivedMinusInvoicedQuantity: (BigInt(receivedQuantity) - active).toString() };
    }),
    invoices,
  };
}

export function summarizePurchaseReceipts(purchase) {
  const totals = new Map();
  const receipts = purchase.receipts.map(receipt => {
    const items = receipt.items.map(({ sku, quantity }) => {
      const amount = BigInt(quantity);
      const total = totals.get(sku) ?? { received: 0n, reversed: 0n };
      if (receipt.status === 'RECORDED') total.received += amount;
      if (receipt.status === 'REVERSED') total.reversed += amount;
      totals.set(sku, total);
      return { sku, quantity: amount.toString() };
    });
    return { id: receipt.id, status: receipt.status, occurredAt: receipt.occurredAt ?? null,
      reversedAt: receipt.reversal?.occurredAt ?? null, items };
  });
  const items = purchase.items.map(({ sku, quantity }) => {
    const ordered = BigInt(quantity);
    const { received, reversed } = totals.get(sku) ?? { received: 0n, reversed: 0n };
    const pending = ordered - received;
    return { sku, orderedQuantity: ordered.toString(), receivedQuantity: received.toString(),
      reversedQuantity: reversed.toString(), pendingQuantity: (pending > 0n ? pending : 0n).toString() };
  });
  return { items, receipts, invoiceReview: summarizePurchaseInvoices(purchase, items) };
}

export function exportPurchaseReceiptReview(purchase) {
  return { schemaVersion: 1, purchaseId: purchase.id, ...summarizePurchaseReceipts(purchase) };
}
