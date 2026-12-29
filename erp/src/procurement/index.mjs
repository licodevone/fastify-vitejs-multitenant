import { isBusinessDate, readDueDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const actionRoles = new Map([
  ['create', 'requester'], ['amend', 'requester'], ['submit', 'requester'],
  ['approve', 'approver'], ['reject', 'approver'],
  ['receive', 'warehouse'], ['invoice', 'accounts'], ['resolve', 'controller'],
  ['pay', 'treasury'], ['reconcile', 'controller'], ['unreconcile', 'controller'], ['reverse', 'controller'],
  ['cancel', 'requester'],
]);

function requireThat(condition, message, statusCode = 400) {
  if (!condition) {
    throw Object.assign(new Error(message), { statusCode });
  }
}

function label(value, field, limit = 120) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= limit, `${field} inválido.`);
  return value.trim();
}

function positive(value, field) {
  requireThat(Number.isSafeInteger(value) && value > 0, `${field} deve ser um inteiro positivo.`);
  return value;
}

function money(value) {
  requireThat(Number.isSafeInteger(value) && value >= 0, 'Valor monetário fora do intervalo suportado.');
  return value;
}

function sum(values) {
  return values.reduce((total, value) => money(total + value), 0);
}

function lines(rawItems, priced) {
  requireThat(Array.isArray(rawItems) && rawItems.length > 0 && rawItems.length <= 100, 'Informe entre 1 e 100 itens.');
  const result = rawItems.map((raw) => {
    requireThat(raw && typeof raw === 'object' && !Array.isArray(raw), 'Item inválido.');
    const item = { sku: label(raw.sku, 'SKU'), quantity: positive(raw.quantity, 'Quantidade') };
    if (priced) {
      item.unitPriceMinor = positive(raw.unitPriceMinor, 'Preço unitário em centavos');
      item.totalMinor = money(item.quantity * item.unitPriceMinor);
    }
    return item;
  });
  requireThat(new Set(result.map(({ sku }) => sku)).size === result.length, 'SKU repetido no documento.');
  return result;
}

function purchaseItem(purchase, sku) {
  const item = purchase.items.find((entry) => entry.sku === sku);
  requireThat(item, `O SKU ${sku} não pertence ao pedido.`, 409);
  return item;
}

function entryById(entries, id, field) {
  const entry = entries.find((candidate) => candidate.id === label(id, field));
  requireThat(entry, `${field} não encontrado.`, 404);
  return entry;
}

function unusedId(entries, value, field) {
  const id = label(value, field);
  requireThat(!entries.some((entry) => entry.id === id), `${field} já registrado.`, 409);
  return id;
}

function quantityFor(entries, sku) {
  return sum(entries.flatMap((entry) => entry.items.filter((line) => line.sku === sku).map((line) => line.quantity)));
}

function activeReceipts(purchase) {
  return purchase.receipts.filter((receipt) => receipt.status === 'RECORDED');
}

export function isPostedInvoice(invoice) {
  return ['OPEN', 'PARTIALLY_PAID', 'PAID'].includes(invoice.status);
}

function postedInvoices(purchase) {
  return (purchase.invoices ?? []).filter(isPostedInvoice);
}

function quantitiesBySku(documents) {
  const quantities = new Map();
  for (const document of documents) {
    for (const { sku, quantity } of document.items) {
      quantities.set(sku, (quantities.get(sku) ?? 0n) + BigInt(quantity));
    }
  }
  return quantities;
}

export function receiptInvoiceDependency(purchase) {
  const received = quantitiesBySku(activeReceipts(purchase));
  const invoiced = quantitiesBySku(postedInvoices(purchase));
  return receipt => {
    if (receipt.status === 'REVERSED') return { status: 'ALREADY_REVERSED', blockers: [] };
    const blockers = [];
    for (const [sku, quantity] of quantitiesBySku([receipt])) {
      const remaining = (received.get(sku) ?? 0n) - quantity;
      const required = invoiced.get(sku) ?? 0n;
      if (remaining < required) blockers.push({ sku, remainingQuantity: String(remaining), invoicedQuantity: String(required),
        shortageQuantity: String(required - remaining) });
    }
    return { status: blockers.length ? 'DEPENDENT_INVOICES' : 'NO_INVOICE_DEPENDENCY', blockers };
  };
}

function isActivePayment(payment) {
  return payment.status !== 'REVERSED';
}

function activePayments(purchase, invoiceId) {
  return (purchase.payments ?? []).filter(payment => payment.invoiceId === invoiceId && isActivePayment(payment));
}

function invoiceReversalDependency(invoice, active) {
  if (invoice.status === 'REVERSED') return 'ALREADY_REVERSED';
  return active.length ? 'DEPENDENT_PAYMENTS' : 'NO_PAYMENT_DEPENDENCY';
}

function refreshPurchaseStatus(purchase) {
  let hasReceipts = false;
  let fullyReceived = true;
  const receipts = activeReceipts(purchase);
  for (const item of purchase.items) {
    item.receivedQuantity = quantityFor(receipts, item.sku);
    hasReceipts ||= item.receivedQuantity > 0;
    fullyReceived &&= item.receivedQuantity === item.quantity;
  }
  purchase.status = fullyReceived ? 'RECEIVED' : hasReceipts ? 'PARTIALLY_RECEIVED' : 'APPROVED';
}

function refreshInvoiceStatus(purchase, invoice) {
  invoice.paidMinor = sum(activePayments(purchase, invoice.id).map((payment) => payment.amountMinor));
  invoice.status = invoice.paidMinor === invoice.totalMinor ? 'PAID' : invoice.paidMinor ? 'PARTIALLY_PAID' : 'OPEN';
}

function journalLine(account, debitMinor, creditMinor) {
  return { account, debitMinor: money(debitMinor), creditMinor: money(creditMinor) };
}

export function purchasePaymentLines(amountMinor, creditAccount = 'BANK') {
  return [journalLine('ACCOUNTS_PAYABLE', amountMinor, 0), journalLine(creditAccount, 0, amountMinor)];
}

function postJournal(purchase, sourceType, sourceId, rawLines, occurredAt, reversalOf = null) {
  const lines = rawLines.filter(({ debitMinor, creditMinor }) => debitMinor > 0 || creditMinor > 0);
  requireThat(lines.length >= 2 && sum(lines.map((line) => line.debitMinor)) === sum(lines.map((line) => line.creditMinor)),
    'Lançamento contábil desbalanceado.', 500);
  const entry = { id: `J-${purchase.journal.length + 1}`, sourceType, sourceId, currency: purchase.currency, occurredAt, reversalOf, lines };
  purchase.journal.push(entry);
  return entry.id;
}

function reverseJournal(purchase, journalId, occurredAt) {
  const original = purchase.journal.find(({ id }) => id === journalId);
  requireThat(original, 'Lançamento original não encontrado.', 500);
  return postJournal(purchase, original.sourceType, original.sourceId, original.lines.map(
    ({ account, debitMinor, creditMinor }) => journalLine(account, creditMinor, debitMinor),
  ), occurredAt, original.id);
}

function recordTimeline(purchase, action, actor, occurredAt, details) {
  purchase.timeline.push({ id: `T-${purchase.timeline.length + 1}`, action, actorId: actor.id, role: actor.role, occurredAt, ...details });
}

function reviewedPurchase(purchase) {
  const { revision = 1, supplier, currency, totalMinor } = purchase;
  return { revision, supplier, currency, totalMinor };
}

function createPurchase(payload, actor) {
  const currency = payload.currency ?? 'BRL';
  requireThat(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency), 'Moeda deve conter três letras maiúsculas.');
  const items = lines(payload.items, true).map((item) => ({ ...item, receivedQuantity: 0 }));
  const deliveryDueDate = readDeliveryDate(payload.deliveryDueDate);
  return {
    id: label(payload.id, 'Identificador do pedido'),
    companyId: label(actor.companyId, 'Empresa'),
    branchId: label(actor.branchId, 'Filial'),
    supplier: label(payload.supplier, 'Fornecedor', 160),
    ...(payload.supplierPartner ? { supplierPartner: payload.supplierPartner } : {}),
    ...(payload.budget ? { budget: payload.budget } : {}),
    ...(deliveryDueDate ? { deliveryDueDate } : {}),
    requesterId: actor.id,
    currency, items,
    status: 'DRAFT', revision: 1,
    totalMinor: sum(items.map((item) => item.totalMinor)),
    receipts: [], invoices: [], payments: [], journal: [], timeline: [],
  };
}

function readDeliveryDate(value) {
  if (value == null) return null;
  requireThat(isBusinessDate(value), 'Informe a data prevista de entrega no formato AAAA-MM-DD.');
  return value;
}

function isApprovedForReceiving(purchase) {
  return ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(purchase.status);
}

function requireApproved(purchase) {
  requireThat(isApprovedForReceiving(purchase), 'O pedido requer aprovação.', 409);
}

function receive(purchase, payload, occurredAt) {
  requireApproved(purchase);
  const id = unusedId(purchase.receipts, payload.receiptId, 'Identificador do recebimento');
  const items = lines(payload.items, false);
  const receipts = activeReceipts(purchase);
  for (const item of items) {
    const ordered = purchaseItem(purchase, item.sku);
    requireThat(item.quantity <= ordered.quantity - quantityFor(receipts, item.sku), `Quantidade recebida excede o saldo de ${item.sku}.`, 409);
    item.unitPriceMinor = ordered.unitPriceMinor;
    item.totalMinor = money(item.quantity * ordered.unitPriceMinor);
  }
  const totalMinor = sum(items.map((item) => item.totalMinor));
  const journalId = postJournal(purchase, 'receipt', id, [
    journalLine('INVENTORY', totalMinor, 0), journalLine('RECEIPT_CLEARING', 0, totalMinor),
  ], occurredAt);
  purchase.receipts.push({ id, items, totalMinor, status: 'RECORDED', journalId, occurredAt });
  refreshPurchaseStatus(purchase);
  return { targetId: id };
}

function invoiceReceiptBasis(purchase, invoice) {
  const receipts = activeReceipts(purchase);
  const invoices = postedInvoices(purchase);
  return invoice.items.map(({ sku, quantity, unitPriceMinor }) => {
    const ordered = purchaseItem(purchase, sku);
    const received = quantityFor(receipts, sku);
    const invoiced = quantityFor(invoices, sku);
    return { sku, received, invoiced, available: received - invoiced, quantity, unitPriceMinor, orderedPriceMinor: ordered.unitPriceMinor };
  });
}

function matchInvoice(basis) {
  return basis.flatMap(({ sku, quantity, available, unitPriceMinor, orderedPriceMinor }) => {
    const issues = [];
    if (quantity > available) {
      issues.push({ code: 'QUANTITY', sku, expected: available, actual: quantity });
    }
    if (unitPriceMinor !== orderedPriceMinor) {
      issues.push({ code: 'PRICE', sku, expected: orderedPriceMinor, actual: unitPriceMinor });
    }
    return issues;
  });
}

function postInvoice(purchase, invoice, occurredAt) {
  const receiptValue = sum(invoice.items.map(({ sku, quantity }) => money(quantity * purchaseItem(purchase, sku).unitPriceMinor)));
  const variance = invoice.totalMinor - receiptValue;
  invoice.journalId = postJournal(purchase, 'invoice', invoice.id, [
    journalLine('RECEIPT_CLEARING', receiptValue, 0),
    journalLine('PURCHASE_PRICE_VARIANCE', Math.max(variance, 0), Math.max(-variance, 0)),
    journalLine('ACCOUNTS_PAYABLE', 0, invoice.totalMinor),
  ], occurredAt);
  invoice.status = 'OPEN';
  invoice.postedAt = occurredAt;
}

function invoicePurchase(purchase, payload, occurredAt) {
  requireApproved(purchase);
  const id = unusedId(purchase.invoices, payload.invoiceId, 'Identificador da nota');
  const items = lines(payload.items, true);
  const dueDate = readDueDate(payload.dueDate);
  const invoice = { id, items, totalMinor: sum(items.map((item) => item.totalMinor)), paidMinor: 0, occurredAt,
    status: 'BLOCKED', ...(dueDate ? { dueDate } : {}) };
  invoice.issues = matchInvoice(invoiceReceiptBasis(purchase, invoice));
  if (invoice.issues.length === 0) {
    postInvoice(purchase, invoice, occurredAt);
  }
  purchase.invoices.push(invoice);
  return { targetId: id, status: invoice.status };
}

function assessInvoiceRelease(purchase, invoice) {
  const blocked = invoice.status === 'BLOCKED';
  const approved = isApprovedForReceiving(purchase);
  const basis = blocked && approved ? invoiceReceiptBasis(purchase, invoice) : [];
  const issues = matchInvoice(basis);
  let status = 'AWAITING_CONTROLLER';
  if (!blocked) status = 'NOT_BLOCKED';
  else if (!approved) status = 'PURCHASE_APPROVAL_REQUIRED';
  else if (issues.some(({ code }) => code === 'QUANTITY')) status = 'INSUFFICIENT_RECEIPTS';
  else if (issues.length) status = 'PRICE_REVIEW_REQUIRED';
  return { status, basis, issues };
}

function resolveInvoice(purchase, payload, actor, occurredAt) {
  requireApproved(purchase);
  const invoice = entryById(purchase.invoices, payload.invoiceId, 'Nota');
  const reason = label(payload.reason, 'Justificativa', 400);
  const { status, issues } = assessInvoiceRelease(purchase, invoice);
  requireThat(status !== 'NOT_BLOCKED', 'A nota não tem divergência pendente.', 409);
  requireThat(status !== 'INSUFFICIENT_RECEIPTS', 'Saldo físico insuficiente para liberar a nota.', 409);
  invoice.resolution = { reason, actorId: actor.id, occurredAt, acceptedIssues: issues };
  postInvoice(purchase, invoice, occurredAt);
  return { targetId: invoice.id, reason };
}

function pay(purchase, payload, occurredAt) {
  const invoice = entryById(purchase.invoices, payload.invoiceId, 'Nota');
  requireThat(invoice.status === 'OPEN' || invoice.status === 'PARTIALLY_PAID', 'A nota não está liberada para pagamento.', 409);
  const id = unusedId(purchase.payments, payload.paymentId, 'Identificador do pagamento');
  const outstanding = invoice.totalMinor - invoice.paidMinor;
  const amountMinor = payload.amountMinor === undefined ? outstanding : positive(payload.amountMinor, 'Valor do pagamento');
  requireThat(amountMinor <= outstanding, 'Pagamento excede o saldo da nota.', 409);
  const journalId = postJournal(purchase, 'payment', id, purchasePaymentLines(amountMinor), occurredAt);
  purchase.payments.push({ id, invoiceId: invoice.id, amountMinor, status: 'RECORDED', journalId, occurredAt });
  refreshInvoiceStatus(purchase, invoice);
  return { targetId: id };
}

function reconcile(purchase, payload, actor, occurredAt) {
  const payment = entryById(purchase.payments, payload.paymentId, 'Pagamento');
  const reference = label(payload.reference, 'Referência do extrato');
  requireThat(payment.status === 'RECORDED', 'O pagamento não está pendente de conciliação.', 409);
  requireThat(!purchase.payments.some((entry) => entry.reconciliation?.reference === reference || entry.reversal?.reference === reference),
    'A referência do extrato já foi utilizada.', 409);
  if (payload.amountMinor !== undefined) {
    requireThat(positive(payload.amountMinor, 'Valor do extrato') === payment.amountMinor, 'O extrato diverge do pagamento.', 409);
  }
  payment.status = 'RECONCILED';
  payment.reconciliation = { reference, amountMinor: payment.amountMinor, actorId: actor.id, occurredAt,
    ...(payload.bankStatement ? { bankStatement: payload.bankStatement, version: (payment.reconciliationHistory?.length ?? 0) + 1 } : {}) };
  return { targetId: payment.id };
}

function unreconcile(purchase, payload, actor, occurredAt) {
  requireThat(Object.keys(payload).every(key => ['paymentId', 'statementEntryId', 'version', 'reason'].includes(key)),
    'Campos inválidos para desconciliação.');
  const payment = entryById(purchase.payments, payload.paymentId, 'Pagamento');
  const statementEntryId = label(payload.statementEntryId, 'Lançamento bancário', 36);
  const version = positive(payload.version, 'Versão da conciliação');
  const unmatchReason = label(payload.reason, 'Justificativa', 400);
  const current = payment.reconciliation;
  requireThat(payment.status === 'RECONCILED' && current?.bankStatement?.id === statementEntryId && (current.version ?? 1) === version,
    'A conciliação bancária mudou. Consulte o pagamento antes de tentar novamente.', 409);
  payment.reconciliationHistory ??= [];
  payment.reconciliationHistory.push({ ...current, version, unmatchedBy: actor.id, unmatchedAt: occurredAt, unmatchReason });
  delete payment.reconciliation;
  payment.status = 'RECORDED';
  return { targetId: payment.id };
}

function reverse(purchase, payload, actor, occurredAt) {
  const reason = label(payload.reason, 'Justificativa', 400);
  let record;
  if (payload.type === 'receipt') {
    record = entryById(purchase.receipts, payload.id, 'Recebimento');
    requireThat(record.status === 'RECORDED', 'O recebimento já foi estornado.', 409);
    requireThat(receiptInvoiceDependency(purchase)(record).status === 'NO_INVOICE_DEPENDENCY',
      'Há nota contabilizada que depende do recebimento.', 409);
  } else if (payload.type === 'invoice') {
    record = entryById(purchase.invoices, payload.id, 'Nota');
    requireThat(invoiceReversalDependency(record, activePayments(purchase, record.id)) === 'NO_PAYMENT_DEPENDENCY',
      'Estorne os pagamentos vinculados antes de estornar a nota.', 409);
  } else if (payload.type === 'payment') {
    record = entryById(purchase.payments, payload.id, 'Pagamento');
    requireThat(record.status !== 'REVERSED', 'O pagamento já foi estornado.', 409);
    if (record.status === 'RECONCILED') {
      requireThat(typeof payload.reference === 'string' && payload.reference.trim() !== record.reconciliation.reference,
        'Informe a referência do contralançamento bancário.', 409);
    }
  } else {
    requireThat(false, 'Tipo de documento para estorno inválido.');
  }

  const reference = payload.reference === undefined ? undefined : label(payload.reference, 'Referência do contralançamento');
  if (reference) {
    requireThat(!purchase.payments.some((payment) => payment.reconciliation?.reference === reference || payment.reversal?.reference === reference),
      'A referência do extrato já foi utilizada.', 409);
  }
  record.reversal = { actorId: actor.id, reason, reference, occurredAt };
  if (record.journalId) {
    record.reversal.journalId = reverseJournal(purchase, record.journalId, occurredAt);
  }
  record.status = 'REVERSED';
  if (payload.type === 'receipt') {
    refreshPurchaseStatus(purchase);
  }
  if (payload.type === 'payment') {
    refreshInvoiceStatus(purchase, entryById(purchase.invoices, record.invoiceId, 'Nota'));
  }
  return { targetId: record.id, targetType: payload.type, reason };
}

function transition(purchase, action, payload, actor, occurredAt) {
  switch (action) {
    case 'amend': {
      const reason = label(payload.reason, 'Justificativa', 400);
      requireThat(purchase.requesterId === actor.id, 'Somente o autor pode alterar o pedido.', 403);
      requireThat(['DRAFT', 'SUBMITTED', 'REJECTED', 'APPROVED'].includes(purchase.status)
        && purchase.receipts.length === 0 && purchase.invoices.length === 0,
      'A alteração do pedido exige ausência de registros de recebimento e de documentos fiscais.', 409);
      const previous = {
        revision: purchase.revision ?? 1,
        supplier: purchase.supplier,
        ...(purchase.supplierPartner ? { supplierPartner: purchase.supplierPartner } : {}),
        ...(purchase.budget ? { budget: purchase.budget } : {}),
        ...(purchase.deliveryDueDate ? { deliveryDueDate: purchase.deliveryDueDate } : {}),
        items: purchase.items,
        totalMinor: purchase.totalMinor,
        status: purchase.status,
        approverId: purchase.approverId,
      };
      purchase.supplier = payload.supplier === undefined ? purchase.supplier : label(payload.supplier, 'Fornecedor', 160);
      if (payload.supplierPartner) purchase.supplierPartner = payload.supplierPartner;
      if (payload.budget) purchase.budget = payload.budget;
      if (payload.deliveryDueDate !== undefined) {
        const deliveryDueDate = readDeliveryDate(payload.deliveryDueDate);
        if (deliveryDueDate) purchase.deliveryDueDate = deliveryDueDate;
        else delete purchase.deliveryDueDate;
      }
      purchase.items = lines(payload.items, true).map((item) => ({ ...item, receivedQuantity: 0 }));
      purchase.totalMinor = sum(purchase.items.map((item) => item.totalMinor));
      purchase.revision = previous.revision + 1;
      purchase.status = 'DRAFT';
      delete purchase.approverId;
      return { reason, previous };
    }
    case 'submit':
      requireThat(purchase.requesterId === actor.id, 'Somente o autor pode enviar o pedido.', 403);
      requireThat(purchase.status === 'DRAFT', 'O pedido precisa estar em rascunho para envio.', 409);
      purchase.status = 'SUBMITTED';
      return {};
    case 'approve':
      requireThat(purchase.status === 'SUBMITTED', 'Pedido fora da fila de aprovação.', 409);
      requireThat(purchase.requesterId !== actor.id, 'O solicitante não pode aprovar o próprio pedido.', 403);
      if (actor.approvalLimitMinor !== undefined) {
        requireThat(purchase.totalMinor <= money(actor.approvalLimitMinor), 'O valor excede a alçada do aprovador.', 403);
      }
      purchase.status = 'APPROVED';
      purchase.approverId = actor.id;
      return { reviewedPurchase: reviewedPurchase(purchase) };
    case 'reject': {
      requireThat(purchase.status === 'SUBMITTED', 'Pedido fora da fila de aprovação.', 409);
      requireThat(purchase.requesterId !== actor.id, 'O solicitante não pode revisar o próprio pedido.', 403);
      const reason = label(payload.reason, 'Justificativa', 400);
      purchase.status = 'REJECTED';
      return { reason, reviewedPurchase: reviewedPurchase(purchase) };
    }
    case 'receive':
      return receive(purchase, payload, occurredAt);
    case 'invoice':
      return invoicePurchase(purchase, payload, occurredAt);
    case 'resolve':
      return resolveInvoice(purchase, payload, actor, occurredAt);
    case 'pay':
      return pay(purchase, payload, occurredAt);
    case 'reconcile':
      return reconcile(purchase, payload, actor, occurredAt);
    case 'unreconcile':
      return unreconcile(purchase, payload, actor, occurredAt);
    case 'reverse':
      return reverse(purchase, payload, actor, occurredAt);
    case 'cancel': {
      const reason = label(payload.reason, 'Justificativa', 400);
      requireThat(purchase.requesterId === actor.id, 'Somente o autor pode cancelar o pedido.', 403);
      requireThat(!activeReceipts(purchase).length && !purchase.invoices.some(({ status }) => status !== 'REVERSED'),
        'Estorne os documentos vinculados antes de cancelar.', 409);
      purchase.status = 'CANCELLED';
      return { reason };
    }
    default:
      throw new Error('Ação interna desconhecida.');
  }
}

export function applyPurchaseAction(purchase, action, payload, actor) {
  requireThat(actionRoles.has(action), 'Ação desconhecida.');
  requireThat(actor && actor.role === actionRoles.get(action), 'Perfil sem autorização para esta ação.', 403);
  label(actor.id, 'Usuário');
  requireThat(payload && typeof payload === 'object' && !Array.isArray(payload), 'Dados da ação inválidos.');
  const occurredAt = new Date().toISOString();
  if (action === 'create') {
    requireThat(!purchase, 'Pedido já existente.', 409);
    const created = createPurchase(payload, actor);
    recordTimeline(created, action, actor, occurredAt);
    return created;
  }
  requireThat(purchase && purchase.companyId === actor.companyId && purchase.branchId === actor.branchId, 'Pedido não encontrado.', 404);
  requireThat(purchase.status !== 'CANCELLED', 'Pedido cancelado.', 409);
  const next = structuredClone(purchase);
  const details = transition(next, action, payload, actor, occurredAt);
  recordTimeline(next, action, actor, occurredAt, details);
  return next;
}

export function exportPurchaseTimeline(purchase, { action, from, to } = {}) {
  if (action !== undefined && !actionRoles.has(action)) {
    fail(400, 'Informe um tipo de evento válido para o histórico da compra.', 'INVALID_PURCHASE_TIMELINE_ACTION');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))
    || (from && to && from > to)) {
    fail(400, 'Informe um intervalo válido de datas para o histórico da compra.', 'INVALID_PURCHASE_TIMELINE_DATES');
  }
  const events = purchase.timeline ?? [];
  const filters = Object.fromEntries(Object.entries({ action, from, to }).filter(([, value]) => value !== undefined));
  const timeline = Object.keys(filters).length ? events.filter(event => {
    if (action !== undefined && event.action !== action) return false;
    if (!from && !to) return true;
    const date = typeof event.occurredAt === 'string' ? new Date(event.occurredAt) : null;
    if (!date || !Number.isFinite(date.valueOf())) return false;
    const day = date.toISOString().slice(0, 10);
    return (!from || day >= from) && (!to || day <= to);
  }) : events;
  return { schemaVersion: 1, purchaseId: purchase.id, status: purchase.status,
    ...(Object.keys(filters).length ? { filters } : {}), ...(from || to ? { timeZone: 'UTC' } : {}), timeline };
}

export function exportPurchasePaymentDossier(purchase, id) {
  const paymentId = label(id, 'Identificador do pagamento');
  const payment = (purchase.payments ?? []).find(candidate => candidate.id === paymentId);
  requireThat(payment, 'Pagamento não encontrado.', 404);
  const invoice = (purchase.invoices ?? []).find(candidate => candidate.id === payment.invoiceId) ?? null;
  const journalIds = new Set([payment.journalId, payment.reversal?.journalId].filter(Boolean));
  const registered = (purchase.timeline ?? []).find(event => event.action === 'pay' && event.targetId === payment.id) ?? null;
  return { schemaVersion: 1, purchaseId: purchase.id, currency: purchase.currency, payment, invoice, registered,
    journal: (purchase.journal ?? []).filter(entry => journalIds.has(entry.id)) };
}

function summarizePaymentCoverage(invoice, payments) {
  const totals = { recordedMinor: 0n, statementLinkedMinor: 0n, referenceOnlyMinor: 0n, reversedMinor: 0n };
  for (const payment of payments) {
    const value = BigInt(payment.amountMinor);
    if (payment.status === 'REVERSED') totals.reversedMinor += value;
    else if (payment.status !== 'RECONCILED') totals.recordedMinor += value;
    else if (payment.reconciliation?.bankStatement?.id) totals.statementLinkedMinor += value;
    else totals.referenceOnlyMinor += value;
  }
  const paid = totals.recordedMinor + totals.statementLinkedMinor + totals.referenceOnlyMinor;
  const total = BigInt(invoice.totalMinor);
  const registeredPaid = invoice.paidMinor == null ? null : BigInt(invoice.paidMinor);
  const posted = isPostedInvoice(invoice);
  const expectedStatus = paid === total ? 'PAID' : paid > 0n ? 'PARTIALLY_PAID' : 'OPEN';
  const issues = [];
  if (registeredPaid === null) issues.push('PAID_AMOUNT_UNAVAILABLE');
  else if (registeredPaid !== paid) issues.push('PAID_AMOUNT_MISMATCH');
  if (posted && paid > total) issues.push('OVERPAYMENT');
  if (posted && invoice.status !== expectedStatus) issues.push('INVOICE_STATUS_MISMATCH');
  if (!posted && paid > 0n) issues.push('PAYMENTS_ON_INACTIVE_INVOICE');
  return {
    totalMinor: String(total), paidMinor: String(paid), registeredPaidMinor: registeredPaid?.toString() ?? null,
    outstandingMinor: posted ? String(total - paid) : null,
    ...Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, String(value)])),
    status: issues.length ? 'REQUIRES_REVIEW' : posted ? 'CONSISTENT' : 'NOT_PAYABLE', issues,
  };
}

export function purchaseInvoice(purchase, id) {
  const invoiceId = label(id, 'Identificador da nota');
  const invoice = (purchase.invoices ?? []).find(candidate => candidate.id === invoiceId);
  requireThat(invoice, 'Nota não encontrada.', 404);
  return invoice;
}

export function readPurchaseInvoicePaymentCoverage(purchase, id, { reversal } = {}) {
  if (reversal !== undefined && reversal !== '1') {
    fail(400, 'Use reversal=1 para conferir as dependências de estorno da nota.', 'INVALID_PURCHASE_INVOICE_REVERSAL_DEPENDENCY');
  }
  const invoice = purchaseInvoice(purchase, id);
  const payments = (purchase.payments ?? []).filter(payment => payment.invoiceId === invoice.id);
  const report = { schemaVersion: 1, purchaseId: purchase.id, invoiceId: invoice.id, currency: purchase.currency,
    invoiceStatus: invoice.status, coverage: summarizePaymentCoverage(invoice, payments) };
  if (reversal === undefined) return report;
  const active = payments.filter(isActivePayment);
  return { ...report, reversalDependency: { status: invoiceReversalDependency(invoice, active),
    payments: active.map(({ id: paymentId, status, amountMinor }) => ({ paymentId, status, amountMinor: String(amountMinor),
      requiresBankReference: status === 'RECONCILED' })) } };
}

export function readPurchaseInvoiceReleaseReadiness(purchase, id, { detail, releaseAction } = {}, actor) {
  if (detail !== undefined && detail !== '1') fail(400, 'Use detail=1 para incluir o saldo físico por SKU.', 'INVALID_PURCHASE_RELEASE_READINESS_DETAIL');
  if (releaseAction !== undefined && releaseAction !== '1') {
    fail(400, 'Use releaseAction=1 para consultar a disponibilidade da liberação.', 'INVALID_PURCHASE_RELEASE_READINESS_ACTION');
  }
  const invoice = purchaseInvoice(purchase, id);
  const { status, basis, issues } = assessInvoiceRelease(purchase, invoice);
  const exactIssues = issues => issues.map(({ code, sku, expected, actual }) =>
    ({ code, sku, expected: String(expected), actual: String(actual) }));
  const report = { schemaVersion: 1, purchaseId: purchase.id, invoiceId: invoice.id, currency: purchase.currency,
    purchaseStatus: purchase.status, invoiceStatus: invoice.status, status, recordedIssues: exactIssues(invoice.issues ?? []),
    currentIssues: exactIssues(issues), ...(detail === '1' ? { items: basis.map(({ sku, received, invoiced, available, quantity }) => ({
      sku, receivedQuantity: String(received), invoicedQuantity: String(invoiced), availableQuantity: String(available),
      invoiceQuantity: String(quantity), shortageQuantity: String(Math.max(0, quantity - available)),
    })) } : {}) };
  if (releaseAction === undefined) return report;
  requireThat(actor && purchase.companyId === actor.companyId && purchase.branchId === actor.branchId, 'Pedido não encontrado.', 404);
  let blocker = null;
  if (actor.role !== actionRoles.get('resolve')) blocker = 'ACCESS_DENIED';
  else if (purchase.status === 'CANCELLED') blocker = 'PURCHASE_CANCELLED';
  else if (!isApprovedForReceiving(purchase)) blocker = 'PURCHASE_APPROVAL_REQUIRED';
  else if (status === 'NOT_BLOCKED' || status === 'INSUFFICIENT_RECEIPTS') blocker = status;
  return { ...report, releaseAction: { allowed: blocker === null, blocker } };
}

export function exportPurchaseInvoiceDossier(purchase, id) {
  const invoice = purchaseInvoice(purchase, id);
  const invoiceId = invoice.id;
  const payments = (purchase.payments ?? []).filter(payment => payment.invoiceId === invoiceId);
  const paymentIds = new Set(payments.map(payment => payment.id));
  const journalIds = new Set([invoice, ...payments].flatMap(document =>
    [document.journalId, document.reversal?.journalId]).filter(Boolean));
  const timeline = (purchase.timeline ?? []).filter(({ action, targetId, targetType }) => {
    if (action === 'reverse') {
      return (targetType === 'invoice' && targetId === invoiceId) || (targetType === 'payment' && paymentIds.has(targetId));
    }
    if (action === 'invoice' || action === 'resolve') return targetId === invoiceId;
    return ['pay', 'reconcile', 'unreconcile'].includes(action) && paymentIds.has(targetId);
  });
  return { schemaVersion: 1, purchaseId: purchase.id, currency: purchase.currency, invoice, payments, timeline,
    paymentCoverage: summarizePaymentCoverage(invoice, payments),
    journal: (purchase.journal ?? []).filter(entry => journalIds.has(entry.id)) };
}
