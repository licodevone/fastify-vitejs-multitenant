import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { exportSalesInvoiceDossier } from './index.mjs';

const entryStatuses = new Set(['MATCHED', 'MISSING', 'EXTRA', 'MISMATCH']);
const entryKinds = new Set(['INVOICE', 'COLLECTION', 'RETURN', 'REFUND']);
const supportedMismatchFields = ['period', 'occurredAt', 'currency', 'sourceType', 'sourceReference', 'reversalOf', 'lines'];
const pageSize = 100;
const amountBoundFormat = /^(?:0|[1-9][0-9]{0,29})$/;

export function requireInvoiceLedgerReader(actor) {
  if (!['controller', 'accounting_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à conferência contábil da fatura.', 'SALES_INVOICE_LEDGER_ACCESS_DENIED');
  }
}

const reconciliationQuery = `WITH policy AS (
  SELECT time_zone FROM erp_accounting_policy WHERE company_id = $1
), expected AS (
  SELECT item.value->>'id' AS source_entry_id, item.ordinal, item.value->>'kind' AS kind, item.value->>'reference' AS reference,
    jsonb_build_object('period', to_char(date_trunc('month', (item.value->>'occurredAt')::timestamptz AT TIME ZONE policy.time_zone), 'YYYY-MM'),
      'occurredAt', to_char((item.value->>'occurredAt')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'currency', item.value->>'currency', 'sourceType', coalesce(item.value->>'sourceType', item.value->>'kind'),
      'sourceReference', coalesce(item.value->>'sourceId', item.value->>'reference'), 'reversalOf', item.value->>'reversalOf',
      'lines', coalesce((SELECT jsonb_agg(jsonb_build_object('number', line.ordinal, 'account', line.value->>'account',
        'debitMinor', line.value->>'debitMinor', 'creditMinor', line.value->>'creditMinor') ORDER BY line.ordinal)
        FROM jsonb_array_elements(item.value->'lines') WITH ORDINALITY line(value, ordinal)), '[]')) AS entry
  FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY item(value, ordinal)
  LEFT JOIN policy ON true
), origins AS (
  SELECT kind, reference FROM jsonb_to_recordset($5::jsonb) AS item(kind text, reference text)
), posted AS (
  SELECT ledger.source_entry_id, ledger.id, ledger.source_type, ledger.source_reference,
    jsonb_build_object('period', to_char(ledger.period, 'YYYY-MM'),
      'occurredAt', to_char(ledger.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'currency', ledger.currency, 'sourceType', ledger.source_type, 'sourceReference', ledger.source_reference,
      'reversalOf', ledger.reversal_of,
      'lines', coalesce((SELECT jsonb_agg(jsonb_build_object('number', line.line_number, 'account', line.account,
        'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text) ORDER BY line.line_number)
        FROM erp_ledger_line line WHERE line.entry_id = ledger.id), '[]')) AS entry
  FROM erp_ledger_entry ledger
  WHERE ledger.company_id = $1 AND ledger.branch_id = $2 AND ledger.module = 'sales' AND ledger.document_id = $3
    AND (ledger.source_entry_id IN (SELECT source_entry_id FROM expected)
      OR (ledger.source_type, ledger.source_reference) IN (SELECT kind, reference FROM origins))
), compared AS (
  SELECT source_entry_id AS "sourceEntryId", posted.id::text AS "ledgerEntryId", expected.ordinal,
    coalesce(expected.kind, posted.source_type) AS kind, coalesce(expected.reference, posted.source_reference) AS reference,
    CASE WHEN expected.entry IS NULL THEN 'EXTRA' WHEN posted.entry IS NULL THEN 'MISSING'
      WHEN expected.entry = posted.entry THEN 'MATCHED' ELSE 'MISMATCH' END AS status,
    expected.entry AS expected, posted.entry AS ledger
  FROM expected FULL JOIN posted USING (source_entry_id)
), numbered AS (
  SELECT compared.*, row_number() OVER (ORDER BY ordinal, "sourceEntryId" COLLATE "C") AS position,
    CASE WHEN status = 'MISMATCH' THEN ARRAY(
      SELECT field FROM unnest($11::text[]) WITH ORDINALITY AS supported(field, field_order)
      WHERE expected->field IS DISTINCT FROM ledger->field ORDER BY field_order
    ) ELSE ARRAY[]::text[] END AS "mismatchFields"
  FROM compared
), filtered AS (
  SELECT * FROM numbered WHERE ($6::text IS NULL OR status = $6) AND ($7::text IS NULL OR kind = $7)
    AND ($10::text IS NULL OR $10 = ANY("mismatchFields"))
    AND (($12::text IS NULL AND $13::text IS NULL AND $14::date IS NULL AND $15::date IS NULL AND $16::text IS NULL
      AND $18::text IS NULL) OR EXISTS (
      SELECT 1 FROM (VALUES ('EXPECTED', expected), ('LEDGER', ledger)) AS book(side, entry)
      WHERE book.entry IS NOT NULL AND ($16::text IS NULL OR book.side = $16)
        AND ($12::text IS NULL OR book.entry->>'period' = $12)
        AND ($14::date IS NULL OR left(book.entry->>'occurredAt', 10)::date >= $14)
        AND ($15::date IS NULL OR left(book.entry->>'occurredAt', 10)::date <= $15)
        AND ($18::text IS NULL OR book.entry->>'currency' = $18)
        AND (($19::numeric IS NULL AND $20::numeric IS NULL) OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(book.entry->'lines') AS line(value)
          CROSS JOIN LATERAL (SELECT CASE WHEN line.value->>'debitMinor' ~ '^[0-9]{1,30}$'
            THEN (line.value->>'debitMinor')::numeric END AS debit) amount
          HAVING count(amount.debit) > 0 AND count(amount.debit) = count(*)
            AND ($19::numeric IS NULL OR sum(amount.debit) >= $19)
            AND ($20::numeric IS NULL OR sum(amount.debit) <= $20)
        ))
        AND ($13::text IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(book.entry->'lines') AS line(value)
          WHERE line.value->>'account' = $13
        ))
    ))
), anchor AS (
  SELECT position FROM numbered WHERE "sourceEntryId" = $8::text
    AND ($18::text IS NULL OR EXISTS (SELECT 1 FROM filtered WHERE filtered.position = numbered.position))
), page AS (
  SELECT * FROM filtered WHERE ($8::text IS NULL OR position > (SELECT position FROM anchor)) ORDER BY position LIMIT $9
), kind_counts AS (
  SELECT kind, count(*) FILTER (WHERE status = 'MATCHED')::int AS matched,
    count(*) FILTER (WHERE status = 'MISSING')::int AS missing,
    count(*) FILTER (WHERE status = 'EXTRA')::int AS extra,
    count(*) FILTER (WHERE status = 'MISMATCH')::int AS mismatched
  FROM compared WHERE $17::boolean GROUP BY kind
)
SELECT EXISTS (SELECT 1 FROM policy) AS configured,
  jsonb_build_object('matched', count(*) FILTER (WHERE status = 'MATCHED'), 'missing', count(*) FILTER (WHERE status = 'MISSING'),
    'extra', count(*) FILTER (WHERE status = 'EXTRA'), 'mismatched', count(*) FILTER (WHERE status = 'MISMATCH')) AS summary,
  ($8::text IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
  CASE WHEN $9::integer IS NOT NULL THEN (SELECT count(*)::int FROM filtered) END AS "filteredCount",
  CASE WHEN $17::boolean THEN coalesce((SELECT jsonb_object_agg(kind, to_jsonb(kind_counts) - 'kind') FROM kind_counts), '{}')
    END AS "kindCounts",
  coalesce((SELECT jsonb_agg(to_jsonb(page) - ARRAY['ordinal', 'position'] ORDER BY position) FROM page), '[]') AS entries
FROM compared
`;

function compareLedgerLines(expected, ledger) {
  const expectedByNumber = new Map(expected?.lines.map(line => [line.number, line]));
  const ledgerByNumber = new Map(ledger?.lines.map(line => [line.number, line]));
  const numbers = [...new Set([...expectedByNumber.keys(), ...ledgerByNumber.keys()])].sort((left, right) => left - right);
  return numbers.flatMap(number => {
    const planned = expectedByNumber.get(number) ?? null;
    const posted = ledgerByNumber.get(number) ?? null;
    if (!planned) return [{ number, status: 'EXTRA', expected: null, ledger: posted }];
    if (!posted) return [{ number, status: 'MISSING', expected: planned, ledger: null }];
    const fields = ['account', 'debitMinor', 'creditMinor'].filter(field => planned[field] !== posted[field]);
    if (fields.length === 0) return [];
    return [{ number, status: 'MISMATCH', fields, expected: planned, ledger: posted }];
  });
}

export async function inspectSalesInvoiceLedger(db, actor, order, invoiceId, {
  entryStatus, kind, mismatchField, detail, period, account, occurredFrom, occurredTo, evidenceSide, kindBreakdown, cursor, limit,
  currency, minDebitMinor, maxDebitMinor, lineDetail,
} = {}) {
  requireInvoiceLedgerReader(actor);
  if ((entryStatus !== undefined && !entryStatuses.has(entryStatus)) || (kind !== undefined && !entryKinds.has(kind))) {
    fail(400, 'Informe a situação e o tipo de registro da fatura.', 'INVALID_SALES_INVOICE_LEDGER_FILTER');
  }
  if (mismatchField !== undefined && !supportedMismatchFields.includes(mismatchField)) {
    fail(400, 'Informe um campo válido para filtrar as divergências.', 'INVALID_SALES_INVOICE_LEDGER_MISMATCH_FIELD');
  }
  if (detail !== undefined && detail !== '1') {
    fail(400, 'Use detail=1 para incluir os campos divergentes.', 'INVALID_SALES_INVOICE_LEDGER_DETAIL');
  }
  if (lineDetail !== undefined && lineDetail !== '1') {
    fail(400, 'Use lineDetail=1 para comparar as partidas por número de linha.', 'INVALID_SALES_INVOICE_LEDGER_LINE_DETAIL');
  }
  if (kindBreakdown !== undefined && kindBreakdown !== '1') {
    fail(400, 'Use kindBreakdown=1 para resumir a conferência por tipo de registro.', 'INVALID_SALES_INVOICE_LEDGER_KIND_BREAKDOWN');
  }
  if (period !== undefined && (typeof period !== 'string' || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(period) || period.length !== 7)) {
    fail(400, 'Informe uma competência válida no formato AAAA-MM.', 'INVALID_SALES_INVOICE_LEDGER_PERIOD');
  }
  const accountCode = typeof account === 'string' ? account.trim().toUpperCase() : null;
  if (account !== undefined && (!accountCode || accountCode.length > 120 || /[\u0000-\u001f\u007f]/.test(accountCode))) {
    fail(400, 'Informe o código completo da conta contábil.', 'INVALID_SALES_INVOICE_LEDGER_ACCOUNT');
  }
  if ((occurredFrom !== undefined && !isBusinessDate(occurredFrom)) || (occurredTo !== undefined && !isBusinessDate(occurredTo))
    || (occurredFrom !== undefined && occurredTo !== undefined && occurredFrom > occurredTo)) {
    fail(400, 'Informe datas de ocorrência válidas em ordem crescente.', 'INVALID_SALES_INVOICE_LEDGER_OCCURRENCE_RANGE');
  }
  if (evidenceSide !== undefined && !['EXPECTED', 'LEDGER'].includes(evidenceSide)) {
    fail(400, 'Selecione o diário esperado ou o razão para filtrar as partidas.', 'INVALID_SALES_INVOICE_LEDGER_EVIDENCE_SIDE');
  }
  const hasRange = minDebitMinor !== undefined || maxDebitMinor !== undefined;
  if ((currency !== undefined || hasRange) && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe uma moeda válida de três letras para consultar os lançamentos.', 'INVALID_SALES_INVOICE_LEDGER_CURRENCY');
  }
  const validBound = value => value === undefined || (typeof value === 'string' && value.trim() === value && amountBoundFormat.test(value));
  if (!validBound(minDebitMinor) || !validBound(maxDebitMinor)
    || (minDebitMinor !== undefined && maxDebitMinor !== undefined && BigInt(minDebitMinor) > BigInt(maxDebitMinor))) {
    fail(400, 'Informe limites válidos para o débito total, em unidades mínimas.', 'INVALID_SALES_INVOICE_LEDGER_DEBIT_RANGE');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 lançamentos.', 'INVALID_SALES_INVOICE_LEDGER_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 200 || cursor.includes('\0'))) {
    fail(400, 'Informe um cursor válido para a conferência da fatura.', 'INVALID_SALES_INVOICE_LEDGER_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined || kind !== undefined || entryStatus !== undefined
    || mismatchField !== undefined || period !== undefined || account !== undefined
    || occurredFrom !== undefined || occurredTo !== undefined || evidenceSide !== undefined || kindBreakdown !== undefined || currency !== undefined;
  const { invoice, receipts, returns, refunds, journal } = exportSalesInvoiceDossier(order, invoiceId);
  const origins = [
    { kind: 'INVOICE', reference: invoice.id },
    ...receipts.map(receipt => ({ kind: 'COLLECTION', reference: receipt.id })),
    ...returns.map(record => ({ kind: 'RETURN', reference: record.id })),
    ...refunds.map(refund => ({ kind: 'REFUND', reference: refund.id })),
  ];
  const { rows: [{ configured, entries: candidates, summary, cursorFound, filteredCount, kindCounts }] } = await db.query(reconciliationQuery,
    [actor.companyId, actor.branchId, order.id, JSON.stringify(journal), JSON.stringify(origins), entryStatus ?? null, kind ?? null,
      cursor ?? null, paged ? size + 1 : null, mismatchField ?? null, supportedMismatchFields, period ?? null, accountCode,
      occurredFrom ?? null, occurredTo ?? null, evidenceSide ?? null, kindBreakdown === '1', currency ?? null, minDebitMinor ?? null, maxDebitMinor ?? null]);
  if (!configured) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
  if (!cursorFound) fail(400, 'Use um cursor desta fatura.', 'INVALID_SALES_INVOICE_LEDGER_CURSOR');
  const originKeys = new Set(journal.map(row => JSON.stringify([row.kind, row.reference])));
  const unmappedOrigins = origins.filter(row => !originKeys.has(JSON.stringify([row.kind, row.reference])));
  const kindSummary = kindBreakdown === '1' ? Array.from(entryKinds, kind => ({
    kind, matched: 0, missing: 0, extra: 0, mismatched: 0, ...kindCounts[kind],
    unmapped: unmappedOrigins.filter(origin => origin.kind === kind).length,
  })) : undefined;
  const consistent = summary.missing === 0 && summary.extra === 0 && summary.mismatched === 0 && unmappedOrigins.length === 0;
  const entries = paged ? candidates.slice(0, size) : candidates;
  const detailed = detail === '1' || mismatchField !== undefined;
  const exposedEntries = entries.map(({ mismatchFields, ...entry }) => ({ ...entry,
    ...(detailed ? { mismatchFields } : {}),
    ...(lineDetail === '1' ? { lineDifferences: compareLedgerLines(entry.expected, entry.ledger) } : {}),
  }));
  return { schemaVersion: 1, orderId: order.id, invoiceId: invoice.id, status: consistent ? 'MATCHED' : 'DIVERGENT',
    summary, unmappedOrigins, ...(kindSummary === undefined ? {} : { kindSummary }),
    ...(lineDetail === undefined ? {} : { lineDetail }), entries: exposedEntries, ...(paged ? { filteredCount,
      nextCursor: candidates.length > size ? entries.at(-1).sourceEntryId : null,
      filters: { entryStatus: entryStatus ?? null, kind: kind ?? null, cursor: cursor ?? null, limit: size,
        ...(period === undefined ? {} : { period }), ...(account === undefined ? {} : { account: accountCode }),
        ...(occurredFrom === undefined ? {} : { occurredFrom }), ...(occurredTo === undefined ? {} : { occurredTo }),
        ...(evidenceSide === undefined ? {} : { evidenceSide }), ...(kindBreakdown === undefined ? {} : { kindBreakdown }),
        ...(currency === undefined ? {} : { currency }), ...(minDebitMinor === undefined ? {} : { minDebitMinor }),
        ...(maxDebitMinor === undefined ? {} : { maxDebitMinor }),
        ...(mismatchField === undefined ? {} : { mismatchField }), ...(detail === undefined ? {} : { detail }) } } : {}) };
}
