import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { purchaseInvoice } from './index.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const coverageStatuses = new Set(['MATCHED', 'UNMATCHED', 'DIVERGENT', 'REFERENCE_ONLY', 'REVERSED']);
const coverageIssues = new Set(['STATEMENT_MISSING', 'LINK_MISMATCH', 'PAYMENT_STATUS_MISMATCH',
  'AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'DIRECTION_MISMATCH']);
const pageSize = 100;
const minorAmount = /^(0|[1-9][0-9]{0,29})$/;
const accountCodePattern = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

function paymentBusinessDate(occurredAt) {
  if (typeof occurredAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(occurredAt)
    || !isBusinessDate(occurredAt.slice(0, 10))) return null;
  const time = Date.parse(occurredAt);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
}

export function requirePurchaseInvoiceBankReader(actor) {
  if (!['treasury', 'controller'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à conferência bancária da nota de compra.', 'PURCHASE_INVOICE_BANK_ACCESS_DENIED');
  }
}

export async function inspectPurchaseInvoiceBankCoverage(db, actor, purchase, invoiceId, {
  status, issue, issueBreakdown, paymentId, statementEntryId, statementAccountCode, postedFrom, postedTo,
  paymentFrom, paymentTo, minAmountMinor, maxAmountMinor, limit, cursor,
} = {}) {
  requirePurchaseInvoiceBankReader(actor);
  if (!purchase || purchase.companyId !== actor.companyId || purchase.branchId !== actor.branchId) {
    fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
  }
  const invoice = purchaseInvoice(purchase, invoiceId);
  if (status !== undefined && !coverageStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a conferência bancária da nota.', 'INVALID_PURCHASE_INVOICE_BANK_STATUS');
  }
  if (issue !== undefined && !coverageIssues.has(issue)) {
    fail(400, 'Informe uma divergência válida para a conferência bancária da nota.', 'INVALID_PURCHASE_INVOICE_BANK_ISSUE');
  }
  if (issueBreakdown !== undefined && issueBreakdown !== '1') {
    fail(400, 'Use issueBreakdown=1 para agrupar as divergências por causa.', 'INVALID_PURCHASE_INVOICE_BANK_ISSUE_BREAKDOWN');
  }
  const selectedPaymentId = typeof paymentId === 'string' ? paymentId.trim() : undefined;
  if (paymentId !== undefined && (!selectedPaymentId || selectedPaymentId.length > 120)) {
    fail(400, 'Informe um identificador de pagamento de até 120 caracteres.', 'INVALID_PURCHASE_INVOICE_BANK_PAYMENT_ID');
  }
  if (statementEntryId !== undefined
    && (typeof statementEntryId !== 'string' || statementEntryId.length !== 36 || !uuid.test(statementEntryId))) {
    fail(400, 'Informe o UUID do lançamento no extrato.', 'INVALID_PURCHASE_INVOICE_BANK_STATEMENT_ID');
  }
  const selectedStatementId = statementEntryId?.toLowerCase();
  if (statementAccountCode !== undefined && (typeof statementAccountCode !== 'string'
    || statementAccountCode !== statementAccountCode.trim() || !accountCodePattern.test(statementAccountCode))) {
    fail(400, 'Informe um código de conta do extrato válido.', 'INVALID_PURCHASE_INVOICE_BANK_STATEMENT_ACCOUNT');
  }
  if ((postedFrom !== undefined && !isBusinessDate(postedFrom)) || (postedTo !== undefined && !isBusinessDate(postedTo))
    || (postedFrom && postedTo && postedFrom > postedTo)) {
    fail(400, 'Informe datas de lançamento válidas em ordem no formato AAAA-MM-DD.', 'INVALID_PURCHASE_INVOICE_BANK_POSTED_RANGE');
  }
  if ((paymentFrom !== undefined && !isBusinessDate(paymentFrom)) || (paymentTo !== undefined && !isBusinessDate(paymentTo))
    || (paymentFrom && paymentTo && paymentFrom > paymentTo)) {
    fail(400, 'Informe um intervalo válido de datas de pagamento em UTC.', 'INVALID_PURCHASE_INVOICE_BANK_PAYMENT_RANGE');
  }
  for (const bound of [minAmountMinor, maxAmountMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound !== bound.trim() || !minorAmount.test(bound))) {
      fail(400, 'Informe valores inteiros de até 30 dígitos em unidades monetárias mínimas.', 'INVALID_PURCHASE_INVOICE_BANK_AMOUNT_RANGE');
    }
  }
  const minimum = minAmountMinor === undefined ? null : BigInt(minAmountMinor);
  const maximum = maxAmountMinor === undefined ? null : BigInt(maxAmountMinor);
  if (minimum !== null && maximum !== null && minimum > maximum) {
    fail(400, 'O valor mínimo do pagamento deve ser menor ou igual ao máximo.', 'INVALID_PURCHASE_INVOICE_BANK_AMOUNT_RANGE');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 pagamentos.', 'INVALID_PURCHASE_INVOICE_BANK_LIMIT');
  }
  const payments = (purchase.payments ?? []).filter(payment => payment.invoiceId === invoice.id);
  const paged = limit !== undefined || cursor !== undefined;
  const cursorFor = id => Buffer.from(JSON.stringify([purchase.id, invoice.id, id])).toString('base64url');
  const offset = cursor === undefined ? -1 : payments.findIndex(payment => cursorFor(payment.id) === cursor);
  if (cursor !== undefined && offset < 0) {
    fail(400, 'Use um cursor desta nota de compra.', 'INVALID_PURCHASE_INVOICE_BANK_CURSOR');
  }
  const referencedIds = payments.map(payment => payment.reconciliation?.bankStatement?.id)
    .filter(value => typeof value === 'string' && value.length === 36 && uuid.test(value));
  const withAccount = statementAccountCode !== undefined;
  const { rows: statements } = await db.query(`SELECT entry.id, entry.currency, entry.direction, entry.amount_minor::text AS "amountMinor",
    entry.matched_purchase_id AS "purchaseId", entry.matched_payment_id AS "paymentId",
    to_char(entry.posted_on, 'YYYY-MM-DD') AS "postedOn"${withAccount ? ', account.code AS "accountCode"' : ''}
    FROM erp_bank_statement_entry entry
    ${withAccount ? `JOIN erp_bank_statement_account account ON account.company_id = entry.company_id
      AND account.branch_id = entry.branch_id AND account.id = entry.account_id` : ''}
    WHERE entry.company_id = $1 AND entry.branch_id = $2
      AND (entry.id = ANY($4::uuid[]) OR (entry.matched_purchase_id = $3 AND entry.matched_payment_id = ANY($5::text[])))`,
  [actor.companyId, actor.branchId, purchase.id, referencedIds, payments.map(payment => payment.id)]);
  const byId = new Map(statements.map(row => [row.id, row]));
  const byPayment = new Map(statements.filter(row => row.purchaseId === purchase.id).map(row => [row.paymentId, row]));
  const summary = new Map();
  const records = payments.map(payment => {
    const amountMinor = String(payment.amountMinor);
    const statementEntryId = payment.reconciliation?.bankStatement?.id ?? null;
    const statement = byId.get(typeof statementEntryId === 'string' ? statementEntryId.toLowerCase() : null);
    const linked = byPayment.get(payment.id);
    const observed = statement ?? linked;
    const issues = [];
    if (statementEntryId !== null && !statement) issues.push('STATEMENT_MISSING');
    if (statement?.id !== linked?.id) issues.push('LINK_MISMATCH');
    if (!['RECONCILED', 'REVERSED'].includes(payment.status) &&
        (statementEntryId !== null || linked)) issues.push('PAYMENT_STATUS_MISMATCH');
    if (observed) {
      if (observed.amountMinor !== amountMinor) issues.push('AMOUNT_MISMATCH');
      if (observed.currency !== purchase.currency) issues.push('CURRENCY_MISMATCH');
      if (observed.direction !== 'DEBIT') issues.push('DIRECTION_MISMATCH');
    }
    let status = 'UNMATCHED';
    if (issues.length) status = 'DIVERGENT';
    else if (payment.status === 'REVERSED') status = 'REVERSED';
    else if (statement) status = 'MATCHED';
    else if (payment.status === 'RECONCILED') status = 'REFERENCE_ONLY';
    const group = summary.get(status) ?? { status, count: 0, amountMinor: 0n };
    group.count += 1;
    group.amountMinor += BigInt(amountMinor);
    summary.set(status, group);
    return { paymentId: payment.id, paymentStatus: payment.status, amountMinor, paymentOn: paymentBusinessDate(payment.occurredAt), status, issues,
      statementEntryId, linkedStatementId: linked?.id ?? null,
      statement: observed ? { id: observed.id, amountMinor: observed.amountMinor, currency: observed.currency,
        direction: observed.direction, postedOn: observed.postedOn, ...(withAccount ? { accountCode: observed.accountCode } : {}) } : null };
  });
  const report = { schemaVersion: 1, purchaseId: purchase.id, invoiceId: invoice.id, currency: purchase.currency,
    summary: [...summary.values()].map(row => ({ ...row, amountMinor: String(row.amountMinor) })), records };
  const filters = Object.fromEntries(Object.entries({ status, issue, issueBreakdown, paymentId: selectedPaymentId, statementEntryId: selectedStatementId,
    statementAccountCode, postedFrom, postedTo, paymentFrom, paymentTo,
    minAmountMinor, maxAmountMinor, limit: paged ? size : undefined, cursor })
    .filter(([, value]) => value !== undefined));
  if (!Object.keys(filters).length) return report;
  const hasPostedRange = postedFrom !== undefined || postedTo !== undefined;
  const hasPaymentRange = paymentFrom !== undefined || paymentTo !== undefined;
  const eligible = records.filter(record => (status === undefined || record.status === status)
    && (selectedPaymentId === undefined || record.paymentId === selectedPaymentId)
    && (selectedStatementId === undefined
      || (typeof record.statementEntryId === 'string' && record.statementEntryId.toLowerCase() === selectedStatementId)
      || record.linkedStatementId === selectedStatementId)
    && (!withAccount || record.statement?.accountCode === statementAccountCode)
    && (minimum === null || BigInt(record.amountMinor) >= minimum)
    && (maximum === null || BigInt(record.amountMinor) <= maximum)
    && (!hasPaymentRange || (record.paymentOn
      && (paymentFrom === undefined || record.paymentOn >= paymentFrom)
      && (paymentTo === undefined || record.paymentOn <= paymentTo)))
    && (!hasPostedRange || (record.statement?.postedOn
      && (postedFrom === undefined || record.statement.postedOn >= postedFrom)
      && (postedTo === undefined || record.statement.postedOn <= postedTo))));
  const filtered = issue === undefined ? eligible : eligible.filter(record => record.issues.includes(issue));
  const positions = new Map(payments.map((payment, index) => [payment.id, index]));
  const eligiblePage = offset < 0 ? filtered : filtered.filter(record => positions.get(record.paymentId) > offset);
  const page = paged ? eligiblePage.slice(0, size) : filtered;
  return { ...report, filters,
    ...(issueBreakdown === '1' ? { issueSummary: summarizeIssues(eligible) } : {}),
    selection: { count: filtered.length, amountMinor: String(filtered.reduce((total, record) => total + BigInt(record.amountMinor), 0n)) },
    ...(paged ? { nextCursor: eligiblePage.length > size ? cursorFor(page.at(-1).paymentId) : null } : {}),
    records: page };
}

function summarizeIssues(records) {
  const groups = new Map();
  for (const record of records) {
    for (const issue of record.issues) {
      const totals = groups.get(issue) ?? { issue, count: 0, amountMinor: 0n };
      totals.count++;
      totals.amountMinor += BigInt(record.amountMinor);
      groups.set(issue, totals);
    }
  }
  return [...coverageIssues].filter(issue => groups.has(issue)).map(issue => {
    const totals = groups.get(issue);
    return { ...totals, amountMinor: String(totals.amountMinor) };
  });
}
