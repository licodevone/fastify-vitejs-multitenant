import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { isPostedInvoice, receiptInvoiceDependency } from './index.mjs';

const dependencyStatuses = ['DEPENDENT_INVOICES', 'NO_INVOICE_DEPENDENCY', 'ALREADY_REVERSED'];

function reviewLine({ sku, unitPriceMinor, totalMinor }, amount) {
  return { sku, quantity: amount.toString(),
    ...(unitPriceMinor == null ? {} : { unitPriceMinor: String(unitPriceMinor) }),
    ...(totalMinor == null ? {} : { totalMinor: String(totalMinor) }) };
}

function reviewIssues(issues, skus) {
  return (issues ?? []).filter(issue => skus.has(issue.sku)).map(({ sku, code, expected, actual }) =>
    ({ sku, code, expected: String(expected), actual: String(actual) }));
}

function invoiceGroup(invoice) {
  if (isPostedInvoice(invoice)) return 'active';
  if (invoice.status === 'BLOCKED') return 'blocked';
  if (invoice.status === 'REVERSED') return 'reversed';
  return null;
}

function summarizePurchaseInvoices(documents, items, { selectedStatus, invoiceId, invoiceIssue, inHistoryRange, inReleaseRange }) {
  const summary = { active: 0n, blocked: 0n, reversed: 0n };
  const quantities = new Map();
  const invoices = [];
  for (const invoice of documents) {
    const group = invoiceGroup(invoice);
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
    if ((selectedStatus === undefined || group === selectedStatus) && (invoiceId === undefined || invoice.id === invoiceId)
        && inHistoryRange(invoice) && inReleaseRange(invoice.resolution?.occurredAt)) {
      const skus = new Set(lines.map(line => line.sku));
      const issues = reviewIssues(invoice.issues, skus);
      if (invoiceIssue === 'NONE' ? issues.length > 0 : invoiceIssue !== undefined && !issues.some(issue => issue.code === invoiceIssue)) {
        continue;
      }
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

function summarizeRecordedAmounts(items, receipts, invoices) {
  const groups = ['received', 'reversedReceipt', 'invoiced', 'blockedInvoice', 'reversedInvoice'];
  const bySku = new Map(items.map(({ sku }) => [sku, new Map(groups.map(group => [group, { amount: 0n, missingLines: 0 }]))]));
  const receiptGroups = { RECORDED: 'received', REVERSED: 'reversedReceipt' };
  const invoiceGroups = { active: 'invoiced', blocked: 'blockedInvoice', reversed: 'reversedInvoice' };
  function addDocument(document, group) {
    if (!group) return;
    for (const { sku, totalMinor } of document.items) {
      const bucket = bySku.get(sku)?.get(group);
      if (!bucket) continue;
      const known = typeof totalMinor === 'string' ? /^\d+$/.test(totalMinor) && totalMinor.trim() === totalMinor
        : Number.isSafeInteger(totalMinor) && totalMinor >= 0;
      if (known) bucket.amount += BigInt(totalMinor);
      else bucket.missingLines += 1;
    }
  }
  for (const receipt of receipts) addDocument(receipt, receiptGroups[receipt.status]);
  for (const invoice of invoices) addDocument(invoice, invoiceGroups[invoiceGroup(invoice)]);
  return [...bySku].map(([sku, amounts]) => {
    const received = amounts.get('received');
    const invoiced = amounts.get('invoiced');
    const receivedMinusInvoicedMinor = received.missingLines || invoiced.missingLines ? null : String(received.amount - invoiced.amount);
    return { sku, ...Object.fromEntries([...amounts].map(([group, { amount, missingLines }]) =>
      [group, { knownMinor: String(amount), missingLines }])), receivedMinusInvoicedMinor };
  });
}

function historyRange(from, to, { kind = 'registro', code = 'INVALID_PURCHASE_RECEIPT_REVIEW_DATE_RANGE' } = {}) {
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))
      || (from !== undefined && to !== undefined && from > to)) {
    fail(400, `Informe um intervalo válido de datas de ${kind} em UTC.`, code);
  }
  if (from === undefined && to === undefined) return () => true;
  const start = from === undefined ? -Infinity : Date.parse(`${from}T00:00:00.000Z`);
  const end = to === undefined ? Infinity : Date.parse(`${to}T00:00:00.000Z`) + 86_400_000;
  return occurredAt => {
    const timestamp = Date.parse(occurredAt);
    return timestamp >= start && timestamp < end;
  };
}

export function summarizePurchaseReceipts(purchase, {
  sku, invoiceStatus, invoiceIssue, receiptStatus, receiptId, invoiceId, amounts, from, to, reversedFrom, reversedTo,
  releasedFrom, releasedTo, invoiceDependency, dependencyStatus,
} = {}) {
  if (sku !== undefined && (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120
    || /[\u0000-\u001f\u007f]/.test(sku))) {
    fail(400, 'Informe um SKU válido para a conferência da compra.', 'INVALID_PURCHASE_RECEIPT_REVIEW_SKU');
  }
  if (invoiceStatus !== undefined && !['ACTIVE', 'BLOCKED', 'REVERSED'].includes(invoiceStatus)) {
    fail(400, 'Informe uma situação válida para o histórico das notas.', 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_STATUS');
  }
  if (invoiceIssue !== undefined && !['PRICE', 'QUANTITY', 'NONE'].includes(invoiceIssue)) {
    fail(400, 'Selecione um tipo válido de divergência registrada na nota.', 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_ISSUE');
  }
  if (receiptStatus !== undefined && !['RECORDED', 'REVERSED'].includes(receiptStatus)) {
    fail(400, 'Informe uma situação válida para o histórico dos recebimentos.', 'INVALID_PURCHASE_RECEIPT_REVIEW_RECEIPT_STATUS');
  }
  if (amounts !== undefined && amounts !== '1') {
    fail(400, 'Use amounts=1 para incluir a conferência monetária.', 'INVALID_PURCHASE_RECEIPT_REVIEW_AMOUNTS');
  }
  if (invoiceDependency !== undefined && invoiceDependency !== '1') {
    fail(400, 'Use invoiceDependency=1 para incluir a conferência de notas que impedem o estorno.', 'INVALID_PURCHASE_RECEIPT_REVIEW_DEPENDENCY');
  }
  if (dependencyStatus !== undefined && !['ALL', ...dependencyStatuses].includes(dependencyStatus)) {
    fail(400, 'Selecione uma situação válida para a dependência de notas.', 'INVALID_PURCHASE_RECEIPT_REVIEW_DEPENDENCY_STATUS');
  }
  const dependency = invoiceDependency === '1' || dependencyStatus !== undefined ? receiptInvoiceDependency(purchase) : null;
  const fullReceipts = dependency ? new Map(purchase.receipts.map(receipt => [receipt.id, receipt])) : null;
  const dependencyCounts = dependencyStatus === undefined ? null : Object.fromEntries(dependencyStatuses.map(status => [status, 0]));
  const selectedReceiptId = documentId(receiptId, 'do recebimento');
  const selectedInvoiceId = documentId(invoiceId, 'da nota');
  const inRegistrationRange = historyRange(from, to);
  const inReversalRange = historyRange(reversedFrom, reversedTo, {
    kind: 'estorno', code: 'INVALID_PURCHASE_RECEIPT_REVIEW_REVERSAL_RANGE',
  });
  const inReleaseRange = historyRange(releasedFrom, releasedTo, {
    kind: 'liberação da nota', code: 'INVALID_PURCHASE_RECEIPT_REVIEW_RELEASE_RANGE',
  });
  const inHistoryRange = document => inRegistrationRange(document.occurredAt) && inReversalRange(document.reversal?.occurredAt);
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
        && (selectedReceiptId === undefined || receipt.id === selectedReceiptId) && inHistoryRange(receipt)) {
      const receiptDependency = dependency ? dependency(fullReceipts.get(receipt.id)) : null;
      if (dependencyCounts) dependencyCounts[receiptDependency.status] += 1;
      if (dependencyStatus !== undefined && dependencyStatus !== 'ALL' && receiptDependency.status !== dependencyStatus) continue;
      receipts.push({ id: receipt.id, status: receipt.status, occurredAt: receipt.occurredAt ?? null,
        reversedAt: receipt.reversal?.occurredAt ?? null, items,
        ...(receiptDependency ? { invoiceDependency: receiptDependency } : {}),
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
  const filters = Object.fromEntries(Object.entries({ sku: selectedSku, invoiceStatus, invoiceIssue, receiptStatus,
    receiptId: selectedReceiptId, invoiceId: selectedInvoiceId, amounts, from, to, reversedFrom, reversedTo, releasedFrom, releasedTo,
    invoiceDependency, dependencyStatus })
    .filter(([, value]) => value !== undefined));
  return { ...(Object.keys(filters).length ? { filters } : {}),
    ...(purchase.currency ? { currency: purchase.currency } : {}),
    items, receipts, invoiceReview: summarizePurchaseInvoices(invoices, items, {
      selectedStatus: invoiceStatus?.toLowerCase(), invoiceId: selectedInvoiceId, invoiceIssue, inHistoryRange, inReleaseRange,
    }),
    ...(dependencyCounts ? { dependencyCounts } : {}),
    ...(amounts === '1' ? { amountReview: summarizeRecordedAmounts(items, purchase.receipts, invoices) } : {}) };
}

export function exportPurchaseReceiptReview(purchase, filters) {
  return { schemaVersion: 1, purchaseId: purchase.id, ...summarizePurchaseReceipts(purchase, filters) };
}
