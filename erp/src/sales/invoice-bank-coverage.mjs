import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readers = ['treasury', 'controller', 'accounting_manager'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const statuses = new Set(['MATCHED', 'UNMATCHED', 'DIVERGENT']);
const kinds = new Set(['RECEIPT', 'REFUND']);
const issueCodes = ['STATEMENT_MISSING', 'LINK_MISMATCH', 'AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'DIRECTION_MISMATCH'];
const pageSize = 100;
const minorAmount = /^(0|[1-9][0-9]{0,29})$/;
const accountCodePattern = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

export function requireInvoiceBankCoverageReader(actor) {
  if (!readers.includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à conferência bancária da fatura.', 'SALES_INVOICE_BANK_ACCESS_DENIED');
  }
}

function readDocument(kind, record, includeOccurrence) {
  const statementEntryId = record.reconciliation?.statementEntryId ?? null;
  const occurredAt = includeOccurrence && typeof record.occurredAt === 'string' ? Date.parse(record.occurredAt) : NaN;
  return { kind, id: record.id, amountMinor: String(record.amountMinor),
    ...(includeOccurrence ? { occurredOn: Number.isFinite(occurredAt) ? new Date(occurredAt).toISOString().slice(0, 10) : null } : {}),
    expectedDirection: kind === 'RECEIPT' ? 'CREDIT' : 'DEBIT', statementEntryId };
}

function accumulate(groups, { kind, status, amountMinor }) {
  const key = `${kind}/${status}`;
  const group = groups.get(key) ?? { kind, status, count: 0, amountMinor: 0n };
  group.count += 1;
  group.amountMinor += BigInt(amountMinor);
  groups.set(key, group);
}

function serializeSummary(groups) {
  return [...groups.values()].map(row => ({ ...row, amountMinor: String(row.amountMinor) }));
}

export async function inspectSalesInvoiceBankCoverage(db, actor, order, invoiceId, {
  recordStatus, kind, issue, recordId, statementEntryId, statementAccountCode, postedFrom, postedTo, occurredFrom, occurredTo, minAmountMinor, maxAmountMinor,
  filteredSummary, limit, cursor,
} = {}) {
  requireInvoiceBankCoverageReader(actor);
  if (!order || order.companyId !== actor.companyId || order.branchId !== actor.branchId) {
    fail(404, 'Pedido de venda não encontrado.', 'SALES_ORDER_NOT_FOUND');
  }
  const invoice = (order.invoices ?? []).find(row => row.id === invoiceId);
  if (!invoice) fail(404, 'Fatura não encontrada.', 'SALES_INVOICE_NOT_FOUND');
  if ((recordStatus !== undefined && !statuses.has(recordStatus)) || (kind !== undefined && !kinds.has(kind))
    || (issue !== undefined && !issueCodes.includes(issue))) {
    fail(400, 'Informe uma situação, um tipo e uma causa de divergência válidos.', 'INVALID_SALES_INVOICE_BANK_FILTER');
  }
  if (recordId !== undefined && (typeof recordId !== 'string' || !recordId.length || recordId.length > 80 || recordId !== recordId.trim())) {
    fail(400, 'Informe a identificação completa do recebimento ou reembolso.', 'INVALID_SALES_INVOICE_BANK_RECORD_ID');
  }
  if (statementEntryId !== undefined && (typeof statementEntryId !== 'string' || statementEntryId.length !== 36 || !uuid.test(statementEntryId))) {
    fail(400, 'Informe o UUID completo do lançamento no extrato.', 'INVALID_SALES_INVOICE_BANK_STATEMENT_ID');
  }
  const statementFilter = statementEntryId?.toLowerCase();
  if (statementAccountCode !== undefined && (typeof statementAccountCode !== 'string'
    || statementAccountCode !== statementAccountCode.trim() || !accountCodePattern.test(statementAccountCode))) {
    fail(400, 'Informe o código completo da conta de extrato.', 'INVALID_SALES_INVOICE_BANK_ACCOUNT');
  }
  if ((postedFrom !== undefined && !isBusinessDate(postedFrom)) || (postedTo !== undefined && !isBusinessDate(postedTo))
    || (postedFrom && postedTo && postedFrom > postedTo)) {
    fail(400, 'Informe um intervalo válido de lançamento no extrato.', 'INVALID_SALES_INVOICE_BANK_DATE_RANGE');
  }
  if ((occurredFrom !== undefined && !isBusinessDate(occurredFrom)) || (occurredTo !== undefined && !isBusinessDate(occurredTo))
    || (occurredFrom && occurredTo && occurredFrom > occurredTo)) {
    fail(400, 'Informe um intervalo válido de ocorrência do documento em UTC.', 'INVALID_SALES_INVOICE_BANK_OCCURRENCE_RANGE');
  }
  for (const bound of [minAmountMinor, maxAmountMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound !== bound.trim() || !minorAmount.test(bound))) {
      fail(400, 'Informe valores inteiros de até 30 dígitos em unidades monetárias mínimas.', 'INVALID_SALES_INVOICE_BANK_AMOUNT_RANGE');
    }
  }
  const minimum = minAmountMinor === undefined ? null : BigInt(minAmountMinor);
  const maximum = maxAmountMinor === undefined ? null : BigInt(maxAmountMinor);
  if (minimum !== null && maximum !== null && minimum > maximum) {
    fail(400, 'O valor mínimo do documento deve ser menor ou igual ao máximo.', 'INVALID_SALES_INVOICE_BANK_AMOUNT_RANGE');
  }
  if (filteredSummary !== undefined && filteredSummary !== '1') {
    fail(400, 'Use filteredSummary=1 para totalizar os registros do recorte.', 'INVALID_SALES_INVOICE_BANK_FILTERED_SUMMARY');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 registros.', 'INVALID_SALES_INVOICE_BANK_LIMIT');
  }
  const hasDateFilter = postedFrom !== undefined || postedTo !== undefined;
  const hasOccurrenceRange = occurredFrom !== undefined || occurredTo !== undefined;
  const hasAmountFilter = minimum !== null || maximum !== null;
  const paged = hasDateFilter || hasOccurrenceRange || hasAmountFilter
    || [recordStatus, kind, issue, recordId, statementFilter, statementAccountCode, filteredSummary, limit, cursor].some(value => value !== undefined);
  const documents = [
    ...(order.receipts ?? []).filter(row => row.invoiceId === invoice.id).map(row => readDocument('RECEIPT', row, hasOccurrenceRange)),
    ...(order.refunds ?? []).filter(row => row.invoiceId === invoice.id).map(row => readDocument('REFUND', row, hasOccurrenceRange)),
  ];
  const cursorFor = record => Buffer.from(JSON.stringify([order.id, invoice.id, record.kind, record.id])).toString('base64url');
  const offset = cursor === undefined ? -1 : documents.findIndex(record => cursorFor(record) === cursor);
  if (cursor !== undefined && offset < 0) {
    fail(400, 'Use um cursor desta fatura.', 'INVALID_SALES_INVOICE_BANK_CURSOR');
  }
  const referencedIds = documents.map(row => row.statementEntryId)
    .filter(value => typeof value === 'string' && value.length === 36 && uuid.test(value));
  const { rows: statements } = await db.query(`SELECT entry.id, currency, direction, amount_minor::text AS "amountMinor",
    matched_sale_id AS "saleId", matched_receipt_id AS "receiptId", matched_refund_id AS "refundId",
    to_char(posted_on, 'YYYY-MM-DD') AS "postedOn"${statementAccountCode === undefined ? '' : ', account.code AS "accountCode"'}
    FROM erp_bank_statement_entry entry
    ${statementAccountCode === undefined ? '' : `JOIN erp_bank_statement_account account
      ON (account.company_id, account.branch_id, account.id) = (entry.company_id, entry.branch_id, entry.account_id)`}
    WHERE entry.company_id = $1 AND entry.branch_id = $2 AND (
      (matched_sale_id = $3 AND (matched_receipt_id = ANY($5::text[]) OR matched_refund_id = ANY($6::text[])))
      OR entry.id = ANY($4::uuid[])
    )`, [actor.companyId, actor.branchId, order.id, referencedIds,
    documents.filter(row => row.kind === 'RECEIPT').map(row => row.id),
    documents.filter(row => row.kind === 'REFUND').map(row => row.id)]);
  const byId = new Map(statements.map(row => [row.id, row]));
  const linked = { RECEIPT: new Map(), REFUND: new Map() };
  for (const row of statements) {
    if (row.saleId !== order.id) continue;
    if (row.receiptId !== null) linked.RECEIPT.set(row.receiptId, row);
    if (row.refundId !== null) linked.REFUND.set(row.refundId, row);
  }

  const groups = new Map();
  const records = documents.map(({ statementEntryId, ...document }) => {
    const link = linked[document.kind].get(document.id);
    const statement = byId.get(typeof statementEntryId === 'string' ? statementEntryId.toLowerCase() : null);
    const observed = statement ?? link;
    const issues = [];
    if (statementEntryId && !statement) issues.push('STATEMENT_MISSING');
    if ((link && link.id !== statement?.id) || (statement && link?.id !== statement.id)) issues.push('LINK_MISMATCH');
    if (observed) {
      if (observed.amountMinor !== document.amountMinor) issues.push('AMOUNT_MISMATCH');
      if (observed.currency !== order.currency) issues.push('CURRENCY_MISMATCH');
      if (observed.direction !== document.expectedDirection) issues.push('DIRECTION_MISMATCH');
    }
    const status = issues.length ? 'DIVERGENT' : statement ? 'MATCHED' : 'UNMATCHED';
    accumulate(groups, { ...document, status });
    return { ...document, status, issues, statementEntryId, linkedStatementId: link?.id ?? null,
      statement: observed ? { id: observed.id, amountMinor: observed.amountMinor, currency: observed.currency,
        direction: observed.direction, postedOn: observed.postedOn,
        ...(statementAccountCode === undefined ? {} : { accountCode: observed.accountCode }) } : null };
  });
  const report = { schemaVersion: 1, orderId: order.id, invoiceId: invoice.id, currency: order.currency, summary: serializeSummary(groups) };
  if (!paged) return { ...report, records };

  const issueCounts = new Map();
  const filteredGroups = new Map();
  const page = [];
  let filteredCount = 0;
  let hasMore = false;
  for (const [position, record] of records.entries()) {
    for (const code of record.issues) issueCounts.set(code, (issueCounts.get(code) ?? 0) + 1);
    const postedOn = record.statement?.postedOn;
    const documentStatementId = typeof record.statementEntryId === 'string' ? record.statementEntryId.toLowerCase() : null;
    if ((recordStatus !== undefined && record.status !== recordStatus) || (kind !== undefined && record.kind !== kind)
      || (issue !== undefined && !record.issues.includes(issue))
      || (recordId !== undefined && record.id !== recordId)
      || (statementFilter !== undefined && documentStatementId !== statementFilter && record.linkedStatementId !== statementFilter)
      || (statementAccountCode !== undefined && record.statement?.accountCode !== statementAccountCode)
      || (hasDateFilter && (!postedOn || (postedFrom && postedOn < postedFrom) || (postedTo && postedOn > postedTo)))
      || (hasOccurrenceRange && (!record.occurredOn || (occurredFrom && record.occurredOn < occurredFrom)
        || (occurredTo && record.occurredOn > occurredTo)))) continue;
    if (hasAmountFilter) {
      const amount = BigInt(record.amountMinor);
      if ((minimum !== null && amount < minimum) || (maximum !== null && amount > maximum)) continue;
    }
    filteredCount += 1;
    if (filteredSummary === '1') accumulate(filteredGroups, record);
    if (position <= offset) continue;
    if (page.length < size) page.push(record);
    else hasMore = true;
  }
  return { ...report, records: page, filteredCount, nextCursor: hasMore ? cursorFor(page.at(-1)) : null,
    ...(filteredSummary === '1' ? { filteredSummary: serializeSummary(filteredGroups) } : {}),
    issueSummary: issueCodes.map(code => ({ issue: code, count: issueCounts.get(code) ?? 0 })),
    filters: { recordStatus: recordStatus ?? null, kind: kind ?? null, issue: issue ?? null, cursor: cursor ?? null, limit: size,
      ...(recordId === undefined ? {} : { recordId }),
      ...(statementFilter === undefined ? {} : { statementEntryId: statementFilter }),
      ...(statementAccountCode === undefined ? {} : { statementAccountCode }),
      ...(filteredSummary === undefined ? {} : { filteredSummary }),
      ...(minimum === null ? {} : { minAmountMinor }), ...(maximum === null ? {} : { maxAmountMinor }),
      ...(occurredFrom === undefined ? {} : { occurredFrom }), ...(occurredTo === undefined ? {} : { occurredTo }),
      ...(postedFrom === undefined ? {} : { postedFrom }), ...(postedTo === undefined ? {} : { postedTo }) } };
}
