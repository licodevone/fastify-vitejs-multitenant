import { fail } from '../platform/errors.mjs';
import { isPostedInvoice } from './index.mjs';

function summarizePurchaseInvoices(documents, items, selectedStatus) {
  const summary = { active: 0n, blocked: 0n, reversed: 0n };
  const quantities = new Map();
  const invoices = [];
  for (const invoice of documents) {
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
    if (selectedStatus === undefined || group === selectedStatus) {
      invoices.push({ id: invoice.id, status: invoice.status, occurredAt: invoice.occurredAt ?? null,
        reversedAt: invoice.reversal?.occurredAt ?? null, items: lines });
    }
  }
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

function selectDocuments(documents, sku) {
  if (sku === undefined) return documents;
  return documents.flatMap(document => {
    const items = document.items.filter(item => item.sku === sku);
    return items.length ? [{ ...document, items }] : [];
  });
}

export function summarizePurchaseReceipts(purchase, { sku, invoiceStatus } = {}) {
  if (sku !== undefined && (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120
    || /[\u0000-\u001f\u007f]/.test(sku))) {
    fail(400, 'Informe um SKU válido para a conferência da compra.', 'INVALID_PURCHASE_RECEIPT_REVIEW_SKU');
  }
  if (invoiceStatus !== undefined && !['ACTIVE', 'BLOCKED', 'REVERSED'].includes(invoiceStatus)) {
    fail(400, 'Informe uma situação válida para o histórico das notas.', 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_STATUS');
  }
  const selectedSku = sku?.trim();
  const totals = new Map();
  const receipts = selectDocuments(purchase.receipts, selectedSku).map(receipt => {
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
  const items = purchase.items.filter(item => selectedSku === undefined || item.sku === selectedSku).map(({ sku, quantity }) => {
    const ordered = BigInt(quantity);
    const { received, reversed } = totals.get(sku) ?? { received: 0n, reversed: 0n };
    const pending = ordered - received;
    return { sku, orderedQuantity: ordered.toString(), receivedQuantity: received.toString(),
      reversedQuantity: reversed.toString(), pendingQuantity: (pending > 0n ? pending : 0n).toString() };
  });
  const invoices = selectDocuments(purchase.invoices ?? [], selectedSku);
  const filters = { ...(selectedSku === undefined ? {} : { sku: selectedSku }),
    ...(invoiceStatus === undefined ? {} : { invoiceStatus }) };
  return { ...(Object.keys(filters).length ? { filters } : {}),
    items, receipts, invoiceReview: summarizePurchaseInvoices(invoices, items, invoiceStatus?.toLowerCase()) };
}

export function exportPurchaseReceiptReview(purchase, filters) {
  return { schemaVersion: 1, purchaseId: purchase.id, ...summarizePurchaseReceipts(purchase, filters) };
}
