import { fail } from '../platform/errors.mjs';
import { isPostedInvoice } from './index.mjs';

function reviewLine({ sku, unitPriceMinor, totalMinor }, amount) {
  return { sku, quantity: amount.toString(),
    ...(unitPriceMinor == null ? {} : { unitPriceMinor: String(unitPriceMinor) }),
    ...(totalMinor == null ? {} : { totalMinor: String(totalMinor) }) };
}

function reviewIssues(issues, skus) {
  return (issues ?? []).filter(issue => skus.has(issue.sku)).map(({ sku, code, expected, actual }) =>
    ({ sku, code, expected: String(expected), actual: String(actual) }));
}

function summarizePurchaseInvoices(documents, items, selectedStatus, invoiceId) {
  const summary = { active: 0n, blocked: 0n, reversed: 0n };
  const quantities = new Map();
  const invoices = [];
  for (const invoice of documents) {
    const group = isPostedInvoice(invoice) ? 'active'
      : invoice.status === 'BLOCKED' ? 'blocked' : invoice.status === 'REVERSED' ? 'reversed' : null;
    if (group) summary[group] += 1n;
    const lines = invoice.items.map(line => {
      const { sku } = line;
      const amount = BigInt(line.quantity);
      if (group) {
        const total = quantities.get(sku) ?? { active: 0n, blocked: 0n, reversed: 0n };
        total[group] += amount;
        quantities.set(sku, total);
      }
      return reviewLine(line, amount);
    });
    if ((selectedStatus === undefined || group === selectedStatus) && (invoiceId === undefined || invoice.id === invoiceId)) {
      const skus = new Set(lines.map(line => line.sku));
      const issues = reviewIssues(invoice.issues, skus);
      const resolution = invoice.resolution;
      invoices.push({ id: invoice.id, status: invoice.status, occurredAt: invoice.occurredAt ?? null,
        reversedAt: invoice.reversal?.occurredAt ?? null, items: lines,
        ...(issues.length ? { issues } : {}),
        ...(resolution ? { resolution: { reason: resolution.reason, actorId: resolution.actorId, occurredAt: resolution.occurredAt,
          acceptedIssues: reviewIssues(resolution.acceptedIssues, skus) } } : {}),
        ...(invoice.reversal?.reason ? { reversalReason: invoice.reversal.reason } : {}) });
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

function documentId(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
    fail(400, `Informe o identificador completo ${label}.`, 'INVALID_PURCHASE_RECEIPT_REVIEW_DOCUMENT_ID');
  }
  return value.trim();
}

export function summarizePurchaseReceipts(purchase, { sku, invoiceStatus, receiptStatus, receiptId, invoiceId } = {}) {
  if (sku !== undefined && (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120
    || /[\u0000-\u001f\u007f]/.test(sku))) {
    fail(400, 'Informe um SKU válido para a conferência da compra.', 'INVALID_PURCHASE_RECEIPT_REVIEW_SKU');
  }
  if (invoiceStatus !== undefined && !['ACTIVE', 'BLOCKED', 'REVERSED'].includes(invoiceStatus)) {
    fail(400, 'Informe uma situação válida para o histórico das notas.', 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_STATUS');
  }
  if (receiptStatus !== undefined && !['RECORDED', 'REVERSED'].includes(receiptStatus)) {
    fail(400, 'Informe uma situação válida para o histórico dos recebimentos.', 'INVALID_PURCHASE_RECEIPT_REVIEW_RECEIPT_STATUS');
  }
  const selectedReceiptId = documentId(receiptId, 'do recebimento');
  const selectedInvoiceId = documentId(invoiceId, 'da nota');
  const selectedSku = sku?.trim();
  const totals = new Map();
  const receipts = [];
  for (const receipt of selectDocuments(purchase.receipts, selectedSku)) {
    const items = receipt.items.map(line => {
      const { sku } = line;
      const amount = BigInt(line.quantity);
      const total = totals.get(sku) ?? { received: 0n, reversed: 0n };
      if (receipt.status === 'RECORDED') total.received += amount;
      if (receipt.status === 'REVERSED') total.reversed += amount;
      totals.set(sku, total);
      return reviewLine(line, amount);
    });
    if ((receiptStatus === undefined || receipt.status === receiptStatus)
        && (selectedReceiptId === undefined || receipt.id === selectedReceiptId)) {
      receipts.push({ id: receipt.id, status: receipt.status, occurredAt: receipt.occurredAt ?? null,
        reversedAt: receipt.reversal?.occurredAt ?? null, items,
        ...(receipt.reversal?.reason ? { reversalReason: receipt.reversal.reason } : {}) });
    }
  }
  const items = purchase.items.filter(item => selectedSku === undefined || item.sku === selectedSku).map(({ sku, quantity }) => {
    const ordered = BigInt(quantity);
    const { received, reversed } = totals.get(sku) ?? { received: 0n, reversed: 0n };
    const pending = ordered - received;
    return { sku, orderedQuantity: ordered.toString(), receivedQuantity: received.toString(),
      reversedQuantity: reversed.toString(), pendingQuantity: (pending > 0n ? pending : 0n).toString() };
  });
  const invoices = selectDocuments(purchase.invoices ?? [], selectedSku);
  const filters = Object.fromEntries(Object.entries({ sku: selectedSku, invoiceStatus, receiptStatus,
    receiptId: selectedReceiptId, invoiceId: selectedInvoiceId }).filter(([, value]) => value !== undefined));
  return { ...(Object.keys(filters).length ? { filters } : {}),
    ...(purchase.currency ? { currency: purchase.currency } : {}),
    items, receipts, invoiceReview: summarizePurchaseInvoices(invoices, items, invoiceStatus?.toLowerCase(), selectedInvoiceId) };
}

export function exportPurchaseReceiptReview(purchase, filters) {
  return { schemaVersion: 1, purchaseId: purchase.id, ...summarizePurchaseReceipts(purchase, filters) };
}
