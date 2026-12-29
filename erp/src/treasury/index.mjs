import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const millisPerDay = 86_400_000;
const roles = new Set(['treasury', 'controller', 'accounting_manager']);
const buckets = ['overdue', 'dueToday', 'next7Days', 'next30Days', 'later', 'unknownDueDate'];
export const amountFields = Object.freeze(['payableMinor', 'blockedPayableMinor', 'collectibleMinor', 'refundableMinor']);
const counterpartyRoles = new Set(['supplier', 'customer']);
const counterpartyLinks = new Set(['LINKED', 'UNLINKED']);
const defaultDocumentLimit = 50;
const documentIdFormat = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function dateMillis(value) {
  return isBusinessDate(value) ? Date.parse(`${value}T00:00:00Z`) : null;
}

function today(timeZone = 'America/Sao_Paulo') {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function maturity(dueDate, referenceMillis) {
  const due = dateMillis(dueDate);
  if (due === null) return { dueDate: null, bucket: 'unknownDueDate' };
  const days = (due - referenceMillis) / millisPerDay;
  const bucket = days < 0 ? 'overdue' : days === 0 ? 'dueToday' : days <= 7 ? 'next7Days' : days <= 30 ? 'next30Days' : 'later';
  return { dueDate, bucket, ...(days < 0 ? { overdueDays: -days } : {}) };
}

function toMinor(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,30}$/.test(value)) return BigInt(value);
  throw new Error('O documento contém um saldo monetário inválido.');
}

function currencyOf(document) {
  return typeof document.currency === 'string' && /^[A-Z]{3}$/.test(document.currency) ? document.currency : null;
}

function position(document, invoice, field, amount, dueDate, reference) {
  const supplier = field === 'payableMinor' || field === 'blockedPayableMinor';
  const counterparty = supplier ? document.supplier : document.customer;
  const partner = supplier ? document.supplierPartner : document.customerPartner;
  return {
    documentId: document.id, invoiceId: invoice.id, currency: currencyOf(document), field, amount,
    counterparty: typeof counterparty === 'string' ? counterparty : null,
    role: supplier ? 'supplier' : 'customer', counterpartyId: document.counterpartyId ?? partner?.id ?? null,
    ...maturity(dueDate, reference),
  };
}

function purchasePositions(purchase, reference) {
  const result = [];
  for (const invoice of purchase.invoices ?? []) {
    if (!['OPEN', 'PARTIALLY_PAID', 'BLOCKED'].includes(invoice.status)) continue;
    const amount = toMinor(invoice.totalMinor) - toMinor(invoice.paidMinor ?? 0);
    if (amount <= 0n) continue;
    const field = invoice.status === 'BLOCKED' ? 'blockedPayableMinor' : 'payableMinor';
    result.push(position(purchase, invoice, field, amount, invoice.dueDate, reference));
  }
  return result;
}

function salesPositions(sale, reference) {
  const result = [];
  for (const invoice of sale.invoices ?? []) {
    const receivable = toMinor(invoice.outstandingMinor ?? 0);
    const refund = toMinor(invoice.refundableMinor ?? 0);
    if (receivable > 0n) result.push(position(sale, invoice, 'collectibleMinor', receivable, invoice.dueDate, reference));
    if (refund > 0n) result.push(position(sale, invoice, 'refundableMinor', refund, invoice.refundDueDate, reference));
  }
  return result;
}

function emptyAmounts() { return Object.fromEntries(amountFields.map(field => [field, 0n])); }

function amountStrings(values) {
  const net = values.collectibleMinor - values.payableMinor - values.refundableMinor;
  return { ...Object.fromEntries(amountFields.map(field => [field, String(values[field])])), netProjectedMinor: String(net) };
}

function groupCounterparties(positions) {
  const groupsByName = new Map();
  for (const position of positions) {
    const { counterparty, role, counterpartyId, currency, field, amount } = position;
    const key = JSON.stringify([counterparty, role]);
    if (!groupsByName.has(key)) groupsByName.set(key, new Map());
    const registrations = groupsByName.get(key);
    if (!registrations.has(counterpartyId)) registrations.set(counterpartyId, { counterparty, role, currencies: new Map(), positions: [] });
    const registration = registrations.get(counterpartyId);
    if (!registration.currencies.has(currency)) registration.currencies.set(currency, emptyAmounts());
    registration.currencies.get(currency)[field] += amount;
    registration.positions.push(position);
  }

  const summary = [];
  const ordinals = new Map();
  for (const registrations of groupsByName.values()) {
    const ordered = [...registrations].sort(([left], [right]) => (left ?? '').localeCompare(right ?? ''));
    ordered.forEach(([id, registration], index) => {
      const { counterparty, role, currencies } = registration;
      const ordinal = ordered.length > 1 ? index + 1 : undefined;
      if (ordinal !== undefined) for (const position of registration.positions) ordinals.set(position, ordinal);
      for (const [currency, totals] of currencies) {
        summary.push({ counterparty, role, currency, linked: id !== null, ...(ordinal !== undefined ? { ordinal } : {}), ...amountStrings(totals) });
      }
    });
  }
  summary.sort((left, right) => (left.counterparty ?? '').localeCompare(right.counterparty ?? '', 'pt-BR')
    || left.role.localeCompare(right.role) || (left.ordinal ?? 0) - (right.ordinal ?? 0)
    || (left.currency ?? '').localeCompare(right.currency ?? ''));
  return { summary, ordinals };
}

function validateDueWindow(dueFrom, dueTo) {
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo))
    || (dueFrom !== undefined && dueTo !== undefined && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo de vencimento válido.', 'INVALID_FORECAST_DUE_WINDOW');
  }
}

function validateOverdueDays(value) {
  if (value === undefined) return undefined;
  const days = typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(days) || days < 1 || days > 3652058) {
    fail(400, 'Informe um número inteiro positivo de dias de atraso.', 'INVALID_FORECAST_OVERDUE_DAYS');
  }
  return days;
}

function validateAmountWindow(currency, minAmountMinor, maxAmountMinor) {
  if (minAmountMinor === undefined && maxAmountMinor === undefined) return {};
  if (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)) {
    fail(400, 'Informe o código da moeda para filtrar por valor.', 'INVALID_FORECAST_AMOUNT_CURRENCY');
  }
  const parse = value => {
    if (value === undefined) return undefined;
    const input = Number.isSafeInteger(value) ? String(value) : value;
    if (typeof input !== 'string' || input.trim() !== input || !/^(0|[1-9][0-9]{0,29})$/.test(input)) {
      fail(400, 'Informe valores inteiros não negativos de até 30 dígitos.', 'INVALID_FORECAST_AMOUNT_RANGE');
    }
    return BigInt(input);
  };
  const minimum = parse(minAmountMinor);
  const maximum = parse(maxAmountMinor);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    fail(400, 'O valor mínimo deve ser menor ou igual ao máximo.', 'INVALID_FORECAST_AMOUNT_RANGE');
  }
  return { minimum, maximum };
}

export function buildCashForecast({
  purchases, sales, asOf = today(), currency, bucket, field, documentId, invoiceId, dueFrom, dueTo,
  counterparty, counterpartyRole, counterpartyLink, minOverdueDays, minAmountMinor, maxAmountMinor,
}) {
  const reference = dateMillis(asOf);
  if (reference === null) fail(400, 'Informe a data de referência no formato AAAA-MM-DD.', 'INVALID_FORECAST_DATE');
  validateDueWindow(dueFrom, dueTo);
  const minimumDays = validateOverdueDays(minOverdueDays);
  const { minimum, maximum } = validateAmountWindow(currency, minAmountMinor, maxAmountMinor);
  const name = counterparty?.normalize('NFC').toLowerCase();
  const positions = [...purchases.flatMap(purchase => purchasePositions(purchase, reference)),
    ...sales.flatMap(sale => salesPositions(sale, reference))].filter(position =>
    (currency === undefined || position.currency === (currency === 'UNKNOWN' ? null : currency))
    && (bucket === undefined || position.bucket === bucket)
    && (field === undefined || position.field === field)
    && (documentId === undefined || position.documentId === documentId)
    && (name === undefined || (typeof position.counterparty === 'string' && position.counterparty.normalize('NFC').toLowerCase().includes(name)))
    && (counterpartyRole === undefined || position.role === counterpartyRole)
    && (counterpartyLink === undefined || (position.counterpartyId !== null) === (counterpartyLink === 'LINKED'))
    && (invoiceId === undefined || position.invoiceId === invoiceId)
    && (minimumDays === undefined || position.overdueDays >= minimumDays)
    && (minimum === undefined || position.amount >= minimum)
    && (maximum === undefined || position.amount <= maximum)
    && (dueFrom === undefined || (position.dueDate !== null && position.dueDate >= dueFrom))
    && (dueTo === undefined || (position.dueDate !== null && position.dueDate <= dueTo)));
  const grouped = new Map();
  for (const { currency, field, amount, bucket } of positions) {
    if (!grouped.has(currency)) grouped.set(currency, {
      totals: emptyAmounts(), buckets: Object.fromEntries(buckets.map(name => [name, emptyAmounts()])),
    });
    const group = grouped.get(currency);
    group.totals[field] += amount;
    group.buckets[bucket][field] += amount;
  }

  const filters = Object.fromEntries(Object.entries({ currency, bucket, field, documentId, invoiceId, dueFrom, dueTo,
    counterparty, counterpartyRole, counterpartyLink, minOverdueDays: minimumDays,
    minAmountMinor: minimum?.toString(), maxAmountMinor: maximum?.toString() })
    .filter(([, value]) => value !== undefined));
  const { summary, ordinals } = groupCounterparties(positions);
  return {
    asOf, basis: 'OPEN_DOCUMENTS_CURRENT_BALANCES',
    ...(Object.keys(filters).length ? { filters } : {}),
    currencies: [...grouped].sort(([left], [right]) => (left ?? '').localeCompare(right ?? '')).map(([currency, values]) => ({
      currency, ...amountStrings(values.totals),
      buckets: Object.fromEntries(buckets.map(bucket => [bucket, amountStrings(values.buckets[bucket])])),
    })),
    counterpartySummary: summary,
    documents: positions.map(position => {
      const { amount, role, counterpartyId, overdueDays, ...record } = position;
      const ordinal = ordinals.get(position);
      return { ...record, amountMinor: String(amount), ...(minimumDays === undefined ? {} : { overdueDays }),
        ...(ordinal !== undefined ? { counterpartyOrdinal: ordinal } : {}) };
    }),
  };
}

function pageInteger(value, fallback, min, max) {
  const parsed = value === undefined ? fallback
    : typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    fail(400, 'Informe uma página válida com até 100 documentos.', 'INVALID_FORECAST_PAGE');
  }
  return parsed;
}

export async function getCashForecast(pool, actor, {
  asOf, currency, bucket, field, documentId, invoiceId, dueFrom, dueTo, counterparty, counterpartyRole, counterpartyLink, minOverdueDays,
  minAmountMinor, maxAmountMinor, limit, offset,
} = {}) {
  if (!roles.has(actor?.role) || !actor?.companyId || !actor?.branchId) {
    fail(403, 'O perfil não pode consultar a projeção de tesouraria.', 'FORECAST_ACCESS_DENIED');
  }
  const reference = asOf === undefined ? today(actor.timeZone) : asOf;
  if (dateMillis(reference) === null) fail(400, 'Informe a data de referência no formato AAAA-MM-DD.', 'INVALID_FORECAST_DATE');
  validateDueWindow(dueFrom, dueTo);
  const minimumDays = validateOverdueDays(minOverdueDays);
  validateAmountWindow(currency, minAmountMinor, maxAmountMinor);
  if ((currency !== undefined && (typeof currency !== 'string' || (currency !== 'UNKNOWN' && !/^[A-Z]{3}$/.test(currency))))
    || (bucket !== undefined && !buckets.includes(bucket)) || (field !== undefined && !amountFields.includes(field))
    || (documentId !== undefined && (typeof documentId !== 'string' || !documentIdFormat.test(documentId)))
    || (invoiceId !== undefined && (typeof invoiceId !== 'string' || !invoiceId.trim() || invoiceId.trim().length > 120 || invoiceId.includes('\0')))
    || (counterparty !== undefined && (typeof counterparty !== 'string' || !counterparty.trim()
      || counterparty.trim().length > 160 || /[\u0000-\u001f\u007f]/.test(counterparty)))
    || (counterpartyRole !== undefined && !counterpartyRoles.has(counterpartyRole))
    || (counterpartyLink !== undefined && !counterpartyLinks.has(counterpartyLink))) {
    fail(400, 'Informe filtros válidos de moeda, vencimento, tipo, pedido, nota/fatura ou contraparte.', 'INVALID_FORECAST_FILTER');
  }
  const normalizedDocumentId = documentId?.toLowerCase();
  const paginated = limit !== undefined || offset !== undefined;
  const size = pageInteger(limit, defaultDocumentLimit, 1, 100);
  const start = pageInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const result = await pool.query(
    `SELECT id, 'purchase' AS source, snapshot->>'currency' AS currency, snapshot->'invoices' AS invoices,
        snapshot->>'supplier' AS supplier, NULL::text AS customer, snapshot->'supplierPartner'->>'id' AS "counterpartyId"
       FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND ($3::uuid IS NULL OR id = $3)
     UNION ALL
     SELECT id, 'sales' AS source, snapshot->>'currency' AS currency, snapshot->'invoices' AS invoices,
        NULL::text AS supplier, snapshot->>'customer' AS customer, snapshot->'customerPartner'->>'id' AS "counterpartyId"
       FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND ($3::uuid IS NULL OR id = $3)
     ORDER BY source, id`, [actor.companyId, actor.branchId, normalizedDocumentId ?? null],
  );
  const forecast = buildCashForecast({
    asOf: reference, currency, bucket, field, documentId: normalizedDocumentId, invoiceId: invoiceId?.trim(), dueFrom, dueTo,
    counterparty: counterparty?.trim().normalize('NFC'), counterpartyRole, counterpartyLink, minOverdueDays: minimumDays,
    minAmountMinor, maxAmountMinor,
    purchases: result.rows.filter(row => row.source === 'purchase'),
    sales: result.rows.filter(row => row.source === 'sales'),
  });
  if (!paginated) return forecast;
  const total = forecast.documents.length;
  const end = start + size;
  return { ...forecast, documents: forecast.documents.slice(start, end), pagination: {
    limit: size, offset: start, total, nextOffset: end < total ? end : null,
  } };
}

export async function exportCashForecast(pool, actor, filters) {
  const forecast = await getCashForecast(pool, actor, filters);
  return { schemaVersion: 1, ...forecast };
}
