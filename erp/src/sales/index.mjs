import { readDueDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Map([
  ['create', 'sales'], ['confirm', 'sales_manager'],
  ['cancel', 'sales_manager'], ['allocate', 'warehouse'], ['release', 'warehouse'],
  ['ship', 'warehouse'], ['return', 'warehouse'],
  ['invoice', 'billing'], ['collect', 'treasury'], ['refund', 'treasury'], ['reconcile', 'controller'],
  ['unreconcile', 'controller'],
]);

function requireThat(condition, message, statusCode = 400) {
  if (!condition) throw Object.assign(new Error(message), { statusCode });
}

function requiredText(value, field, limit = 120) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= limit, `${field} inválido.`);
  return value.trim();
}

function integer(value, field, minimum = 1) {
  requireThat(Number.isSafeInteger(value) && value >= minimum, `${field} deve ser inteiro e maior ou igual a ${minimum}.`);
  return value;
}

export function readSalesLotCode(value) {
  if (value === undefined) return undefined;
  const lotCode = requiredText(value, 'Lote de produção', 80).toUpperCase();
  requireThat(/^[A-Z0-9][A-Z0-9._/-]{0,79}$/.test(lotCode), 'Lote de produção inválido.');
  return lotCode;
}

function sum(values) {
  return values.reduce((total, value) => integer(total + value, 'Total', 0), 0);
}

function compositeKey(item, fields) {
  return JSON.stringify(fields.map((field) => item[field]));
}

function readItems(values, fields, decorate = () => ({}), identityFields = fields) {
  requireThat(Array.isArray(values) && values.length > 0 && values.length <= 100, 'Informe entre 1 e 100 itens.');
  const items = values.map((value) => {
    requireThat(value && typeof value === 'object' && !Array.isArray(value), 'Item inválido.');
    const item = {};
    for (const field of fields) item[field] = requiredText(value[field], field);
    item.quantity = integer(value.quantity, 'Quantidade');
    return { ...item, ...decorate(value, item) };
  });
  requireThat(new Set(items.map((item) => compositeKey(item, identityFields))).size === items.length, 'Item repetido no documento.');
  return items;
}

function newId(records, raw, field) {
  const id = requiredText(raw, field);
  requireThat(!records.some((record) => record.id === id), `${field} já registrado.`, 409);
  return id;
}

function recordById(records, raw, field) {
  const id = requiredText(raw, field);
  const record = records.find((entry) => entry.id === id);
  requireThat(record, `${field} não encontrado.`, 404);
  return record;
}

function quantity(records, filter) {
  return sum(records.flatMap(({ items }) => items.filter(filter).map((item) => item.quantity)));
}

function entry(order, kind, reference, debit, credit, amountMinor, occurredAt) {
  order.journal.push({
    id: `J-${order.journal.length + 1}`,
    kind, reference, occurredAt, currency: order.currency,
    lines: [{ account: debit, debitMinor: amountMinor, creditMinor: 0 }, { account: credit, debitMinor: 0, creditMinor: amountMinor }],
  });
}

function stock(order, kind, reference, item, occurredAt) {
  order.stockEffects.push({
    id: `S-${order.stockEffects.length + 1}`,
    kind, reference, sku: item.sku, positionId: item.positionId, quantity: item.quantity, occurredAt,
    ...(item.lotCode ? { lotCode: item.lotCode } : {}),
  });
}

function createOrder(payload, actor) {
  const currency = payload.currency ?? 'BRL';
  requireThat(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency), 'Moeda inválida.');
  const items = readItems(payload.items, ['sku'], (raw, item) => {
    const unitPriceMinor = integer(raw.unitPriceMinor, 'Preço unitário');
    return { unitPriceMinor, totalMinor: integer(unitPriceMinor * item.quantity, 'Total do item') };
  });
  return {
    id: requiredText(payload.id, 'Pedido'),
    companyId: requiredText(actor.companyId, 'Empresa'),
    branchId: requiredText(actor.branchId, 'Filial'),
    customer: requiredText(payload.customer, 'Cliente', 160),
    ...(payload.customerPartner ? { customerPartner: payload.customerPartner } : {}),
    creatorId: actor.id,
    currency, items, totalMinor: sum(items.map(({ totalMinor }) => totalMinor)), status: 'DRAFT',
    allocations: [], releases: [], shipments: [], invoices: [], receipts: [], returns: [], refunds: [], stockEffects: [], journal: [], timeline: [],
  };
}

function allocate(order, payload, occurredAt) {
  requireThat(['CONFIRMED', 'PARTIALLY_SHIPPED'].includes(order.status), 'A venda não está disponível para reserva.', 409);
  const id = newId(order.allocations, payload.allocationId, 'Reserva');
  const items = readItems(payload.items, ['sku', 'positionId'], (raw) => ({
    availableQuantity: integer(raw.availableQuantity, 'Saldo disponível', 0),
    lotCode: readSalesLotCode(raw.lotCode),
  }));
  for (const item of items) {
    const ordered = order.items.find(({ sku }) => sku === item.sku);
    requireThat(ordered, `SKU ${item.sku} ausente no pedido.`, 409);
    const sameSku = ({ sku }) => sku === item.sku;
    const reserved = quantity(order.allocations, sameSku) - quantity(order.releases, sameSku);
    const requested = quantity([{ items }], ({ sku }) => sku === item.sku);
    requireThat(requested <= ordered.quantity - reserved, 'Reserva excede a quantidade pendente do pedido.', 409);
    requireThat(item.quantity <= item.availableQuantity, 'Saldo insuficiente na posição.', 409);
  }
  const reservedItems = items.map(({ sku, positionId, quantity, lotCode }) => ({ sku, positionId, quantity,
    ...(lotCode ? { lotCode } : {}) }));
  order.allocations.push({ id, items: reservedItems, occurredAt });
  for (const item of reservedItems) stock(order, 'RESERVE', id, item, occurredAt);
  return id;
}

export function previewShipment(order, payload) {
  requireThat(['CONFIRMED', 'PARTIALLY_SHIPPED'].includes(order.status), 'A venda não está disponível para expedição.', 409);
  const id = newId(order.shipments, payload.shipmentId, 'Expedição');
  const items = readItems(payload.items, ['allocationId', 'sku', 'positionId']);
  for (const item of items) {
    const { remaining, lotCode } = allocationBalance(order, item);
    requireThat(item.quantity <= remaining, 'Expedição excede o saldo reservado.', 409);
    if (lotCode) item.lotCode = lotCode;
  }
  return { id, items };
}

function ship(order, payload, occurredAt) {
  const { id, items } = previewShipment(order, payload);
  order.shipments.push({ id, items, occurredAt });
  for (const item of items) stock(order, 'SHIP_RESERVED', id, item, occurredAt);
  const complete = order.items.every((item) => quantity(order.shipments, ({ sku }) => sku === item.sku) === item.quantity);
  order.status = complete ? 'SHIPPED' : 'PARTIALLY_SHIPPED';
  return id;
}

function allocationBalance(order, item) {
  const allocated = recordById(order.allocations, item.allocationId, 'Reserva');
  const reserved = allocated.items.find(({ sku, positionId }) => sku === item.sku && positionId === item.positionId);
  requireThat(reserved, 'SKU ou posição não pertence à reserva.', 409);
  const sameLine = ({ allocationId, sku, positionId }) =>
    allocationId === item.allocationId && sku === item.sku && positionId === item.positionId;
  return { lotCode: reserved.lotCode,
    remaining: reserved.quantity - quantity(order.shipments, sameLine) - quantity(order.releases, sameLine) };
}

function recordRelease(order, id, items, reason, occurredAt) {
  order.releases.push({ id, items, reason, occurredAt });
  for (const item of items) stock(order, 'RELEASE_RESERVED', id, item, occurredAt);
}

function release(order, payload, occurredAt) {
  requireThat(['CONFIRMED', 'PARTIALLY_SHIPPED'].includes(order.status), 'A venda não está disponível para liberação de reserva.', 409);
  const id = newId(order.releases, payload.releaseId, 'Liberação de reserva');
  const reason = requiredText(payload.reason, 'Justificativa', 400);
  const items = readItems(payload.items, ['allocationId', 'sku', 'positionId']);
  for (const item of items) {
    const { remaining, lotCode } = allocationBalance(order, item);
    requireThat(item.quantity <= remaining, 'Liberação excede o saldo reservado que ainda não foi expedido.', 409);
    if (lotCode) item.lotCode = lotCode;
  }
  recordRelease(order, id, items, reason, occurredAt);
  return id;
}

function cancel(order, payload, occurredAt) {
  requireThat(['DRAFT', 'CONFIRMED'].includes(order.status) && order.shipments.length === 0,
    'O cancelamento exige um pedido sem expedições.', 409);
  const reason = requiredText(payload.reason, 'Justificativa', 400);
  const items = order.allocations.flatMap((allocation) => allocation.items.map(({ sku, positionId }) => {
    const item = { allocationId: allocation.id, sku, positionId };
    const { remaining, lotCode } = allocationBalance(order, item);
    return { ...item, quantity: remaining, ...(lotCode ? { lotCode } : {}) };
  })).filter(({ quantity }) => quantity > 0);
  if (items.length) {
    let sequence = order.releases.length + 1;
    while (order.releases.some(({ id }) => id === `CANCEL-${sequence}`)) sequence += 1;
    recordRelease(order, `CANCEL-${sequence}`, items, reason, occurredAt);
  }
  order.status = 'CANCELLED';
  order.cancellation = { reason, occurredAt };
  return order.id;
}

function invoice(order, payload, occurredAt) {
  const id = newId(order.invoices, payload.invoiceId, 'Fatura');
  const items = readItems(payload.items, ['shipmentId', 'sku'], (_raw, item) => {
    const shipment = recordById(order.shipments, item.shipmentId, 'Expedição');
    const shipped = quantity([shipment], ({ sku }) => sku === item.sku);
    const billed = quantity(order.invoices, ({ shipmentId, sku }) => shipmentId === item.shipmentId && sku === item.sku);
    requireThat(item.quantity <= shipped - billed, 'Faturamento excede o saldo expedido.', 409);
    const { unitPriceMinor } = order.items.find(({ sku }) => sku === item.sku);
    return { unitPriceMinor, totalMinor: integer(unitPriceMinor * item.quantity, 'Total do item') };
  });
  const totalMinor = sum(items.map((item) => item.totalMinor));
  const dueDate = readDueDate(payload.dueDate);
  order.invoices.push({
    id, items, totalMinor, occurredAt, status: 'OPEN', outstandingMinor: totalMinor, refundableMinor: 0,
    ...(dueDate ? { dueDate } : {}),
  });
  entry(order, 'INVOICE', id, 'ACCOUNTS_RECEIVABLE', 'SALES', totalMinor, occurredAt);
  return id;
}

function refreshInvoice(order, invoice) {
  const total = (records) => sum(records.filter((item) => item.invoiceId === invoice.id).map((item) => item.amountMinor));
  invoice.collectedMinor = total(order.receipts);
  invoice.returnedMinor = total(order.returns);
  invoice.refundedMinor = total(order.refunds);
  const net = invoice.totalMinor - invoice.returnedMinor - (invoice.collectedMinor - invoice.refundedMinor);
  invoice.outstandingMinor = Math.max(0, net);
  invoice.refundableMinor = Math.max(0, -net);
  if (invoice.refundableMinor) invoice.status = 'REFUND_DUE';
  else if (invoice.returnedMinor === invoice.totalMinor) invoice.status = 'RETURNED';
  else if (!invoice.outstandingMinor) invoice.status = 'SETTLED';
  else invoice.status = invoice.collectedMinor ? 'PARTIALLY_COLLECTED' : 'OPEN';
}

function payableAmount(value, limit) {
  requireThat(limit > 0, 'Documento sem saldo disponível.', 409);
  const amountMinor = value === undefined ? limit : integer(value, 'Valor');
  requireThat(amountMinor <= limit, 'Valor excede o saldo disponível.', 409);
  return amountMinor;
}

function collect(order, payload, occurredAt) {
  const invoice = recordById(order.invoices, payload.invoiceId, 'Fatura');
  const id = newId(order.receipts, payload.receiptId, 'Recebimento');
  const amountMinor = payableAmount(payload.amountMinor, invoice.outstandingMinor);
  order.receipts.push({ id, invoiceId: invoice.id, amountMinor, occurredAt });
  entry(order, 'COLLECTION', id, 'BANK', 'ACCOUNTS_RECEIVABLE', amountMinor, occurredAt);
  refreshInvoice(order, invoice);
  return id;
}

function bankDocument(order, payload, fields) {
  const isRefund = Object.hasOwn(payload, 'refundId');
  const idField = isRefund ? 'refundId' : 'receiptId';
  const label = isRefund ? 'Reembolso' : 'Recebimento';
  requireThat(Object.keys(payload).every(key => fields.includes(key) || key === idField), 'Campos inválidos para conciliação.');
  const document = recordById(isRefund ? order.refunds : order.receipts, payload[idField], label);
  return { document, idField, label };
}

function reconcile(order, payload, actor, occurredAt) {
  const { document, idField, label } = bankDocument(order, payload, ['statementEntryId', 'reason']);
  requireThat(!document.reconciliation, `${label} já conciliado.`, 409);
  document.reconciliation = {
    [idField]: document.id, statementEntryId: requiredText(payload.statementEntryId, 'Lançamento bancário', 36),
    matchedBy: actor.id, matchedAt: occurredAt, version: (document.reconciliationHistory?.length ?? 0) + 1,
    reason: requiredText(payload.reason, 'Justificativa', 400),
  };
  return document.id;
}

function unreconcile(order, payload, actor, occurredAt) {
  const { document, label } = bankDocument(order, payload, ['statementEntryId', 'version', 'reason']);
  const statementEntryId = requiredText(payload.statementEntryId, 'Lançamento bancário', 36);
  const version = integer(payload.version, 'Versão da conciliação');
  const unmatchReason = requiredText(payload.reason, 'Justificativa', 400);
  const current = document.reconciliation;
  requireThat(current && current.statementEntryId === statementEntryId && (current.version ?? 1) === version,
    `A conciliação mudou. Consulte o ${label.toLowerCase()} antes de tentar novamente.`, 409);
  document.reconciliationHistory ??= [];
  document.reconciliationHistory.push({ ...current, version, unmatchedBy: actor.id, unmatchedAt: occurredAt, unmatchReason });
  delete document.reconciliation;
  return document.id;
}

function returnSale(order, payload, occurredAt) {
  const invoice = recordById(order.invoices, payload.invoiceId, 'Fatura');
  const id = newId(order.returns, payload.returnId, 'Devolução');
  const reason = requiredText(payload.reason, 'Justificativa', 400);
  const itemFields = ['shipmentId', 'sku', 'positionId'];
  const items = readItems(payload.items, itemFields, raw => {
    const lotCode = readSalesLotCode(raw.lotCode);
    return lotCode ? { lotCode } : {};
  }, [...itemFields, 'lotCode']);
  const tracked = items.some(item => item.lotCode);
  const lotInspectionReference = tracked ? requiredText(payload.lotInspectionReference, 'Referência da conferência física', 160) : undefined;
  requireThat(!lotInspectionReference?.includes('\0'), 'Referência da conferência física inválida.');
  const preceding = order.returns.filter(({ invoiceId }) => invoiceId === invoice.id);
  for (const item of items) {
    const match = ({ shipmentId, sku }) => shipmentId === item.shipmentId && sku === item.sku;
    const billed = invoice.items.find(match);
    requireThat(billed, 'Item fora do faturamento informado.', 409);
    const shipment = recordById(order.shipments, item.shipmentId, 'Expedição');
    const sameLot = ({ sku, lotCode }) => sku === item.sku && lotCode === item.lotCode;
    const returnedFromLot = returnedItem => match(returnedItem) && sameLot(returnedItem);
    const shippedQuantity = quantity([shipment], sameLot);
    if (!item.lotCode && !shippedQuantity) {
      fail(409, 'Informe o lote expedido que foi conferido fisicamente.', 'SALES_RETURN_LOT_REQUIRED');
    }
    if (item.lotCode && item.positionId !== 'principal') {
      fail(409, 'A devolução de lote deve entrar na posição principal.', 'SALES_RETURN_LOT_POSITION');
    }
    const returned = quantity(preceding, match);
    const requested = quantity([{ items }], match);
    requireThat(requested <= billed.quantity - returned, 'Devolução excede o saldo faturado.', 409);
    const lotBalance = shippedQuantity - quantity(order.returns, returnedFromLot);
    if (quantity([{ items }], returnedFromLot) > lotBalance) {
      fail(409, 'A quantidade excede o saldo expedido nesse lote ou sem lote.', 'SALES_RETURN_LOT_QUANTITY');
    }
    item.totalMinor = integer(item.quantity * billed.unitPriceMinor, 'Valor devolvido');
  }
  const amountMinor = sum(items.map((item) => item.totalMinor));
  order.returns.push({ id, invoiceId: invoice.id, items, amountMinor, reason, occurredAt,
    ...(lotInspectionReference ? { lotInspectionReference } : {}) });
  for (const item of items) stock(order, 'RETURN', id, item, occurredAt);
  entry(order, 'RETURN', id, 'SALES_RETURNS', 'ACCOUNTS_RECEIVABLE', amountMinor, occurredAt);
  refreshInvoice(order, invoice);
  return id;
}

function refundCeiling(returnDocument, invoice, refundedMinor) {
  const remainingCreditMinor = returnDocument.amountMinor - refundedMinor;
  return { remainingCreditMinor, limitMinor: Math.min(invoice.refundableMinor, remainingCreditMinor) };
}

function refund(order, payload, occurredAt) {
  const returnDocument = recordById(order.returns, payload.returnId, 'Devolução');
  const invoice = recordById(order.invoices, returnDocument.invoiceId, 'Fatura');
  const id = newId(order.refunds, payload.refundId, 'Reembolso');
  const refunded = sum(order.refunds.filter(({ returnId }) => returnId === returnDocument.id).map(({ amountMinor }) => amountMinor));
  const { limitMinor } = refundCeiling(returnDocument, invoice, refunded);
  const amountMinor = payableAmount(payload.amountMinor, limitMinor);
  order.refunds.push({ id, invoiceId: invoice.id, returnId: returnDocument.id, amountMinor, occurredAt });
  entry(order, 'REFUND', id, 'ACCOUNTS_RECEIVABLE', 'BANK', amountMinor, occurredAt);
  refreshInvoice(order, invoice);
  return id;
}

function transition(order, action, payload, actor, occurredAt) {
  switch (action) {
    case 'confirm':
      requireThat(order.status === 'DRAFT', 'O pedido já foi confirmado.', 409);
      requireThat(order.creatorId !== actor.id, 'O autor não pode confirmar o próprio pedido.', 403);
      order.status = 'CONFIRMED';
      return order.id;
    case 'allocate': return allocate(order, payload, occurredAt);
    case 'release': return release(order, payload, occurredAt);
    case 'ship': return ship(order, payload, occurredAt);
    case 'invoice': return invoice(order, payload, occurredAt);
    case 'collect': return collect(order, payload, occurredAt);
    case 'reconcile': return reconcile(order, payload, actor, occurredAt);
    case 'unreconcile': return unreconcile(order, payload, actor, occurredAt);
    case 'return': return returnSale(order, payload, occurredAt);
    case 'refund': return refund(order, payload, occurredAt);
    case 'cancel': return cancel(order, payload, occurredAt);
    default: throw new Error('Ação interna desconhecida.');
  }
}

export function applySalesAction(order, action, payload, actor) {
  requireThat(roles.has(action), 'Ação desconhecida.');
  requireThat(actor && actor.role === roles.get(action), 'Perfil sem autorização para esta ação.', 403);
  requiredText(actor.id, 'Usuário');
  requireThat(payload && typeof payload === 'object' && !Array.isArray(payload), 'Dados da ação inválidos.');
  const occurredAt = new Date().toISOString();
  let next;
  let targetId;
  if (action === 'create') {
    requireThat(!order, 'Pedido já existe.', 409);
    next = createOrder(payload, actor);
    targetId = next.id;
  } else {
    requireThat(order && order.companyId === actor.companyId && order.branchId === actor.branchId, 'Pedido não encontrado.', 404);
    requireThat(order.status !== 'CANCELLED', 'Pedido cancelado.', 409);
    next = structuredClone(order);
    next.releases ??= [];
    targetId = transition(next, action, payload, actor, occurredAt);
  }
  const targetType = ['reconcile', 'unreconcile'].includes(action) && Object.hasOwn(payload, 'refundId')
    ? { targetType: 'REFUND' } : {};
  next.timeline.push({ id: `T-${next.timeline.length + 1}`, action, actorId: actor.id, role: actor.role, occurredAt, targetId, ...targetType });
  return next;
}

export function exportSalesTimeline(order) {
  return { schemaVersion: 1, orderId: order.id, status: order.status, timeline: order.timeline ?? [] };
}

export function exportSalesSettlement(order, kind, id) {
  requireThat(['receipts', 'refunds'].includes(kind), 'Tipo de registro financeiro não encontrado.', 404);
  const receipt = kind === 'receipts';
  const settlement = recordById(order[kind] ?? [], id, receipt ? 'Recebimento' : 'Reembolso');
  const entryKind = receipt ? 'COLLECTION' : 'REFUND';
  const action = receipt ? 'collect' : 'refund';
  return {
    schemaVersion: 1, orderId: order.id, currency: order.currency, kind: receipt ? 'RECEIPT' : 'REFUND', settlement,
    registered: (order.timeline ?? []).find(event => event.action === action && event.targetId === settlement.id) ?? null,
    journal: (order.journal ?? []).filter(row => row.kind === entryKind && row.reference === settlement.id),
  };
}

function inspectRefundReadiness(invoice, returns, refunds, actor) {
  const refundedByReturn = new Map(returns.map(document => [document.id, 0]));
  for (const { returnId, amountMinor } of refunds) {
    if (refundedByReturn.has(returnId)) refundedByReturn.set(returnId, sum([refundedByReturn.get(returnId), amountMinor]));
  }
  const knownInvoiceBalance = Number.isSafeInteger(invoice.refundableMinor) && invoice.refundableMinor >= 0;
  const rows = returns.map(document => {
    const refundedMinor = refundedByReturn.get(document.id) ?? 0;
    const { remainingCreditMinor, limitMinor } = refundCeiling(document, invoice, refundedMinor);
    let blocker = null;
    if (actor?.role !== roles.get('refund')) blocker = 'SALES_REFUND_ACCESS_DENIED';
    else if (remainingCreditMinor <= 0) blocker = 'SALES_REFUND_RETURN_EXHAUSTED';
    else if (!knownInvoiceBalance) blocker = 'SALES_REFUND_INVOICE_BALANCE_UNKNOWN';
    else if (limitMinor <= 0) blocker = 'SALES_REFUND_INVOICE_EXHAUSTED';
    return { returnId: document.id, refundedMinor: String(refundedMinor),
      remainingCreditMinor: String(Math.max(0, remainingCreditMinor)),
      limitMinor: knownInvoiceBalance ? String(Math.max(0, limitMinor)) : null,
      allowed: blocker === null, blocker };
  });
  return { invoiceRefundableMinor: knownInvoiceBalance ? String(invoice.refundableMinor) : null, returns: rows };
}

export function exportSalesInvoiceDossier(order, id, { refundReadiness, actor } = {}) {
  const invoice = recordById(order.invoices ?? [], id, 'Fatura');
  const receipts = (order.receipts ?? []).filter(record => record.invoiceId === invoice.id);
  const returns = (order.returns ?? []).filter(record => record.invoiceId === invoice.id);
  const refunds = (order.refunds ?? []).filter(record => record.invoiceId === invoice.id);
  const receiptIds = new Set(receipts.map(record => record.id));
  const returnIds = new Set(returns.map(record => record.id));
  const refundIds = new Set(refunds.map(record => record.id));
  const shipmentIds = new Set(invoice.items.map(item => item.shipmentId));
  const shipments = (order.shipments ?? []).filter(record => shipmentIds.has(record.id))
    .map(({ id, occurredAt }) => ({ id, occurredAt }));
  const journalIds = new Map([['INVOICE', new Set([invoice.id])], ['COLLECTION', receiptIds], ['RETURN', returnIds], ['REFUND', refundIds]]);
  const timelineIds = new Map([['invoice', new Set([invoice.id])], ['collect', receiptIds], ['return', returnIds], ['refund', refundIds]]);
  const timeline = (order.timeline ?? []).filter(event => {
    if (event.action === 'reconcile' || event.action === 'unreconcile') {
      return (event.targetType === 'REFUND' ? refundIds : receiptIds).has(event.targetId);
    }
    return timelineIds.get(event.action)?.has(event.targetId);
  });
  const journal = (order.journal ?? []).filter(row => journalIds.get(row.kind)?.has(row.reference));
  if (refundReadiness !== undefined && refundReadiness !== '1') {
    fail(400, 'Use refundReadiness=1 para conferir os limites de reembolso.', 'INVALID_SALES_REFUND_READINESS');
  }
  return { schemaVersion: 1, orderId: order.id, currency: order.currency, invoice, shipments, receipts, returns, refunds, timeline, journal,
    ...(refundReadiness === '1' ? { refundReadiness: inspectRefundReadiness(invoice, returns, order.refunds ?? [], actor) } : {}) };
}
