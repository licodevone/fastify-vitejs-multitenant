import { fail } from '../platform/errors.mjs';
import { exportSalesInvoiceDossier } from './index.mjs';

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
)
SELECT EXISTS (SELECT 1 FROM policy) AS configured,
  coalesce((SELECT jsonb_agg(to_jsonb(compared) - 'ordinal' ORDER BY ordinal, "sourceEntryId") FROM compared), '[]') AS entries
`;

export async function inspectSalesInvoiceLedger(db, actor, order, invoiceId) {
  requireInvoiceLedgerReader(actor);
  const { invoice, receipts, returns, refunds, journal } = exportSalesInvoiceDossier(order, invoiceId);
  const origins = [
    { kind: 'INVOICE', reference: invoice.id },
    ...receipts.map(receipt => ({ kind: 'COLLECTION', reference: receipt.id })),
    ...returns.map(record => ({ kind: 'RETURN', reference: record.id })),
    ...refunds.map(refund => ({ kind: 'REFUND', reference: refund.id })),
  ];
  const { rows: [{ configured, entries }] } = await db.query(reconciliationQuery,
    [actor.companyId, actor.branchId, order.id, JSON.stringify(journal), JSON.stringify(origins)]);
  if (!configured) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
  const summary = { matched: 0, missing: 0, extra: 0, mismatched: 0 };
  for (const entry of entries) {
    if (entry.status === 'MATCHED') summary.matched += 1;
    if (entry.status === 'MISSING') summary.missing += 1;
    if (entry.status === 'EXTRA') summary.extra += 1;
    if (entry.status === 'MISMATCH') summary.mismatched += 1;
  }
  const originKeys = new Set(journal.map(row => JSON.stringify([row.kind, row.reference])));
  const unmappedOrigins = origins.filter(row => !originKeys.has(JSON.stringify([row.kind, row.reference])));
  const consistent = summary.missing === 0 && summary.extra === 0 && summary.mismatched === 0 && unmappedOrigins.length === 0;
  return { schemaVersion: 1, orderId: order.id, invoiceId: invoice.id, status: consistent ? 'MATCHED' : 'DIVERGENT',
    summary, unmappedOrigins, entries };
}
