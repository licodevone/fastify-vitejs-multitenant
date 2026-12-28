import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const allowedRoles = new Set(['controller', 'accounting_manager']);
const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const documentIdFormat = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const accountFormat = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const currencyFormat = /^[A-Z]{3}$/;
const moduleFormat = /^[a-z][a-z0-9_]{0,39}$/;
const detailLimit = 100;
const differenceStatuses = new Set(['MISSING', 'EXTRA', 'MISMATCH']);
const mismatchFields = new Set(['period', 'occurredAt', 'currency', 'sourceType', 'sourceReference', 'reversalOf', 'lines']);

const reportQuery = `
WITH bounds AS (
  SELECT $3::date AS period, ($3::date + interval '1 month')::date AS next_period, time_zone
  FROM erp_accounting_policy WHERE company_id = $1
), documents AS (
  SELECT id, 'purchase' AS module, snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2
  UNION ALL
  SELECT id, 'sales' AS module, snapshot FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2
  UNION ALL
  SELECT id, 'opening_balance' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', id, 'occurredAt', effective_at, 'currency', currency,
      'sourceType', 'opening_balance', 'sourceId', reference, 'lines', lines)))
  FROM erp_accounting_opening WHERE company_id = $1 AND branch_id = $2 AND status = 'APPLIED'
  UNION ALL
  SELECT id, 'correction' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', id, 'occurredAt', effective_at, 'currency', currency,
      'sourceType', 'opening_reversal', 'sourceId', source_reference, 'lines', lines)))
  FROM erp_accounting_correction WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
  UNION ALL
  SELECT id, 'depreciation' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', id, 'occurredAt', effective_at, 'currency', currency,
      'sourceType', 'asset_depreciation', 'sourceId', asset_tag, 'lines', jsonb_build_array(
        jsonb_build_object('account', debit_account, 'debitMinor', amount_minor, 'creditMinor', 0),
        jsonb_build_object('account', credit_account, 'debitMinor', 0, 'creditMinor', amount_minor)))))
  FROM erp_asset_depreciation WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
  UNION ALL
  SELECT id, 'asset_acquisition' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', id, 'occurredAt', effective_at, 'currency', currency,
      'sourceType', 'capital_contribution', 'sourceId', source_reference, 'lines', jsonb_build_array(
        jsonb_build_object('account', debit_account, 'debitMinor', amount_minor, 'creditMinor', 0),
        jsonb_build_object('account', credit_account, 'debitMinor', 0, 'creditMinor', amount_minor)))))
  FROM erp_asset_acquisition WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
  UNION ALL
  SELECT id, 'asset_disposal' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', id, 'occurredAt', effective_at, 'currency', currency,
      'sourceType', 'asset_disposal', 'sourceId', asset_tag, 'lines', lines)))
  FROM erp_asset_disposal WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
  UNION ALL
  SELECT posting.id, 'project_indirect_cost' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', posting.id, 'occurredAt', posting.effective_at, 'currency', cost.currency,
      'sourceType', 'project_indirect_cost', 'sourceId', cost.evidence_reference, 'lines', jsonb_build_array(
        jsonb_build_object('account', posting.debit_account, 'debitMinor', cost.amount_minor, 'creditMinor', 0),
        jsonb_build_object('account', posting.credit_account, 'debitMinor', 0, 'creditMinor', cost.amount_minor)))))
  FROM erp_project_indirect_cost_posting posting
  JOIN erp_project_indirect_cost cost ON cost.id = posting.cost_id
  WHERE posting.company_id = $1 AND posting.branch_id = $2 AND posting.status = 'APPROVED'
  UNION ALL
  SELECT posting.count_id, 'inventory_adjustment' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', posting.source_entry_id, 'occurredAt', count_row.decided_at,
      'currency', evidence.report #>> '{postingDraft,currency}', 'sourceType', 'inventory_count', 'sourceId', posting.count_id::text,
      'lines', evidence.report #> '{postingDraft,lines}')))
  FROM erp_inventory_adjustment_posting posting
  JOIN erp_inventory_count count_row ON count_row.id = posting.count_id
  JOIN erp_inventory_adjustment_official_valuation valuation ON valuation.count_id = posting.count_id
  JOIN erp_inventory_posting_evidence_record evidence ON evidence.id = valuation.evidence_id
  WHERE posting.company_id = $1 AND posting.branch_id = $2
  UNION ALL
  SELECT reversal.count_id, 'inventory_adjustment' AS module, jsonb_build_object('journal', jsonb_build_array(
    jsonb_build_object('id', reversal.id, 'occurredAt', reversal.effective_at,
      'currency', evidence.report #>> '{postingDraft,currency}', 'sourceType', 'inventory_count_reversal',
      'sourceId', reversal.count_id::text, 'reversalOf', reversal.count_id::text, 'lines', inverted.value)))
  FROM erp_inventory_adjustment_posting_reversal reversal
  JOIN erp_inventory_adjustment_official_valuation valuation ON valuation.count_id = reversal.count_id
  JOIN erp_inventory_posting_evidence_record evidence ON evidence.id = valuation.evidence_id
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object('account', line.value->>'account',
      'debitMinor', line.value->>'creditMinor', 'creditMinor', line.value->>'debitMinor') ORDER BY line.number) AS value
    FROM jsonb_array_elements(evidence.report #> '{postingDraft,lines}') WITH ORDINALITY line(value, number)
  ) inverted
  WHERE reversal.company_id = $1 AND reversal.branch_id = $2
  UNION ALL
  SELECT posting.id, 'result_closing' AS module, jsonb_build_object('journal', posting.journal || coalesce(reversal.journal, '[]'::jsonb))
  FROM erp_result_closing_posting posting LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
  WHERE posting.company_id = $1 AND posting.branch_id = $2
), source AS MATERIALIZED (
  SELECT doc.id AS document_id, doc.module, journal.value->>'id' AS source_entry_id,
         bounds.period, (journal.value->>'occurredAt')::timestamptz AS occurred_at,
         journal.value->>'currency' AS currency,
         coalesce(journal.value->>'sourceType', journal.value->>'kind') AS source_type,
         coalesce(journal.value->>'sourceId', journal.value->>'reference') AS source_reference,
         journal.value->>'reversalOf' AS reversal_of,
         (SELECT jsonb_agg(jsonb_build_object(
                     'number', item.number, 'account', item.value->>'account',
                     'debitMinor', item.value->>'debitMinor', 'creditMinor', item.value->>'creditMinor'
                   ) ORDER BY item.number)
          FROM jsonb_array_elements(journal.value->'lines') WITH ORDINALITY item(value, number)) AS lines
  FROM documents doc CROSS JOIN bounds
  CROSS JOIN LATERAL jsonb_array_elements(doc.snapshot->'journal') journal(value)
  WHERE (journal.value->>'occurredAt')::timestamptz >= (bounds.period::timestamp AT TIME ZONE bounds.time_zone)
    AND (journal.value->>'occurredAt')::timestamptz < (bounds.next_period::timestamp AT TIME ZONE bounds.time_zone)
), posted AS (
  SELECT entry.*, (SELECT jsonb_agg(jsonb_build_object(
                       'number', line.line_number, 'account', line.account,
                       'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text
                     ) ORDER BY line.line_number)
                   FROM erp_ledger_line line WHERE line.entry_id = entry.id) AS lines
  FROM erp_ledger_entry entry
  WHERE entry.company_id = $1 AND entry.branch_id = $2
    AND (entry.period = (SELECT period FROM bounds) OR EXISTS (
      SELECT 1 FROM source
      WHERE source.document_id = entry.document_id AND source.module = entry.module
        AND source.source_entry_id = entry.source_entry_id
    ))
), compared AS (
  SELECT module, document_id, source_entry_id,
         source.document_id IS NOT NULL AS source_exists, posted.id IS NOT NULL AS posted_exists,
         array_remove(ARRAY[
           CASE WHEN source.period IS DISTINCT FROM posted.period THEN 'period' END,
           CASE WHEN source.occurred_at IS DISTINCT FROM posted.occurred_at THEN 'occurredAt' END,
           CASE WHEN source.currency IS DISTINCT FROM posted.currency THEN 'currency' END,
           CASE WHEN source.source_type IS DISTINCT FROM posted.source_type THEN 'sourceType' END,
           CASE WHEN source.source_reference IS DISTINCT FROM posted.source_reference THEN 'sourceReference' END,
           CASE WHEN source.reversal_of IS DISTINCT FROM posted.reversal_of THEN 'reversalOf' END,
           CASE WHEN source.lines IS DISTINCT FROM posted.lines THEN 'lines' END
         ], NULL) AS fields, source.lines AS source_lines, posted.lines AS posted_lines,
         jsonb_build_object('period', to_char(source.period, 'YYYY-MM'),
           'occurredAt', to_char(source.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           'currency', source.currency, 'sourceType', source.source_type, 'sourceReference', source.source_reference,
           'reversalOf', source.reversal_of) AS source_metadata,
         jsonb_build_object('period', to_char(posted.period, 'YYYY-MM'),
           'occurredAt', to_char(posted.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           'currency', posted.currency, 'sourceType', posted.source_type, 'sourceReference', posted.source_reference,
           'reversalOf', posted.reversal_of) AS posted_metadata
  FROM source FULL JOIN posted USING (module, document_id, source_entry_id)
), totals AS (
  SELECT count(*) FILTER (WHERE source_exists)::int AS "sourceEntries",
         count(*) FILTER (WHERE posted_exists)::int AS "ledgerEntries",
         count(*) FILTER (WHERE source_exists AND posted_exists AND cardinality(fields) = 0)::int AS matched,
         count(*) FILTER (WHERE source_exists AND NOT posted_exists)::int AS missing,
         count(*) FILTER (WHERE NOT source_exists AND posted_exists)::int AS extra,
         count(*) FILTER (WHERE source_exists AND posted_exists AND cardinality(fields) > 0)::int AS mismatched
  FROM compared
), differences AS (
  SELECT module, document_id AS "documentId", source_entry_id AS "sourceEntryId",
         CASE WHEN NOT posted_exists THEN 'MISSING' WHEN NOT source_exists THEN 'EXTRA' ELSE 'MISMATCH' END AS status,
         CASE WHEN source_exists AND posted_exists THEN fields ELSE ARRAY[]::text[] END AS fields,
         source_lines, posted_lines, source_metadata, posted_metadata
  FROM compared WHERE NOT source_exists OR NOT posted_exists OR cardinality(fields) > 0
), selected AS (
  SELECT * FROM differences
  WHERE ($6::text IS NULL OR status = $6) AND ($7::uuid IS NULL OR "documentId" = $7)
    AND ($8::text IS NULL OR "sourceEntryId" = $8)
    AND ($11::text IS NULL OR module = $11)
    AND (($9::text IS NULL AND $10::text IS NULL AND $17::date IS NULL AND $18::date IS NULL)
      OR (($9 IS NULL OR source_lines @> jsonb_build_array(jsonb_build_object('account', $9)))
        AND ($10 IS NULL OR source_metadata->>'currency' = $10)
        AND ($17 IS NULL OR (source_metadata->>'occurredAt')::timestamptz >= ($17::timestamp AT TIME ZONE 'UTC'))
        AND ($18 IS NULL OR (source_metadata->>'occurredAt')::timestamptz < (($18 + 1)::timestamp AT TIME ZONE 'UTC')))
      OR (($9 IS NULL OR posted_lines @> jsonb_build_array(jsonb_build_object('account', $9)))
        AND ($10 IS NULL OR posted_metadata->>'currency' = $10)
        AND ($17 IS NULL OR (posted_metadata->>'occurredAt')::timestamptz >= ($17::timestamp AT TIME ZONE 'UTC'))
        AND ($18 IS NULL OR (posted_metadata->>'occurredAt')::timestamptz < (($18 + 1)::timestamp AT TIME ZONE 'UTC'))))
), filtered AS (
  SELECT * FROM selected WHERE $13::text IS NULL OR $13 = ANY(fields)
), field_totals AS (
  SELECT field, count(*)::text AS count
  FROM selected CROSS JOIN LATERAL unnest(fields) AS candidate(field)
  WHERE $15::boolean
  GROUP BY field
), details AS (
  SELECT * FROM filtered ORDER BY module, "documentId", "sourceEntryId"
  LIMIT $4 OFFSET $5
), module_totals AS (
  SELECT module, count(*) FILTER (WHERE status = 'MISSING')::int AS missing,
         count(*) FILTER (WHERE status = 'EXTRA')::int AS extra,
         count(*) FILTER (WHERE status = 'MISMATCH')::int AS mismatched
  FROM filtered WHERE $12::boolean GROUP BY module
), amount_lines AS (
  SELECT side.currency, side.origin, line.value->>'account' AS account,
    line.value->>'debitMinor' AS debit, line.value->>'creditMinor' AS credit
  FROM filtered
  CROSS JOIN LATERAL (VALUES
    ('source', source_metadata->>'currency', source_lines, status <> 'EXTRA'),
    ('ledger', posted_metadata->>'currency', posted_lines, status <> 'MISSING')
  ) side(origin, currency, lines, present)
  LEFT JOIN LATERAL jsonb_array_elements(side.lines) line(value) ON true
  WHERE ($14::boolean OR $16::boolean) AND side.present
), amount_totals AS (
  SELECT currency, account, grouping(account) AS by_currency,
    coalesce(sum(debit) FILTER (WHERE origin = 'source'), 0)::text AS "sourceDebitMinor",
    coalesce(sum(credit) FILTER (WHERE origin = 'source'), 0)::text AS "sourceCreditMinor",
    coalesce(sum(debit) FILTER (WHERE origin = 'ledger'), 0)::text AS "ledgerDebitMinor",
    coalesce(sum(credit) FILTER (WHERE origin = 'ledger'), 0)::text AS "ledgerCreditMinor",
    count(*) FILTER (WHERE origin = 'source' AND (debit IS NULL OR credit IS NULL))::text AS "incompleteSourceLines",
    count(*) FILTER (WHERE origin = 'ledger' AND (debit IS NULL OR credit IS NULL))::text AS "incompleteLedgerLines"
  FROM (
    SELECT currency, account, origin, CASE WHEN debit ~ '^[0-9]{1,42}$' THEN debit::numeric END AS debit,
      CASE WHEN credit ~ '^[0-9]{1,42}$' THEN credit::numeric END AS credit
    FROM amount_lines
  ) amounts
  GROUP BY GROUPING SETS ((currency), (currency, account))
  HAVING ($14::boolean AND grouping(account) = 1) OR ($16::boolean AND grouping(account) = 0)
)
SELECT EXISTS (SELECT 1 FROM bounds) AS configured, (SELECT to_jsonb(totals) FROM totals) AS summary,
       CASE WHEN $6::text IS NOT NULL OR $7::uuid IS NOT NULL OR $8::text IS NOT NULL OR $9::text IS NOT NULL
                 OR $10::text IS NOT NULL OR $11::text IS NOT NULL OR $13::text IS NOT NULL OR $17 IS NOT NULL OR $18 IS NOT NULL
            THEN (SELECT count(*)::int FROM filtered) END AS "filteredCount",
       CASE WHEN $12::boolean THEN
         coalesce((SELECT jsonb_agg(to_jsonb(module_totals) ORDER BY module) FROM module_totals), '[]')
       END AS "moduleSummary",
       CASE WHEN $14::boolean THEN
         coalesce((SELECT jsonb_agg(to_jsonb(amount_totals) - ARRAY['account', 'by_currency'] ORDER BY currency NULLS LAST)
           FROM amount_totals WHERE by_currency = 1), '[]')
       END AS "amountSummary",
       CASE WHEN $16::boolean THEN
         coalesce((SELECT jsonb_agg(to_jsonb(amount_totals) - 'by_currency' ORDER BY currency NULLS LAST, account NULLS LAST)
           FROM amount_totals WHERE by_currency = 0), '[]')
       END AS "accountSummary",
       CASE WHEN $15::boolean THEN
         coalesce((SELECT jsonb_agg(to_jsonb(field_totals) ORDER BY field) FROM field_totals), '[]')
       END AS "fieldSummary",
       coalesce((SELECT jsonb_agg(to_jsonb(details) ORDER BY module, "documentId", "sourceEntryId") FROM details), '[]') AS details
`;

function exposeLine(line, currency) {
  if (!line) return null;
  const { account, debitMinor, creditMinor } = line;
  return { account, currency, debitMinor, creditMinor };
}

function compareLines(expected, actual, sourceCurrency, ledgerCurrency) {
  const byNumber = new Map(actual.map(line => [line.number, line]));
  const differences = expected.flatMap(expectedLine => {
    const actualLine = byNumber.get(expectedLine.number);
    const source = exposeLine(expectedLine, sourceCurrency);
    if (!actualLine) return [{ number: expectedLine.number, status: 'MISSING', fields: [], source, ledger: null }];
    byNumber.delete(expectedLine.number);
    const fields = ['account', 'debitMinor', 'creditMinor'].filter(key => expectedLine[key] !== actualLine[key]);
    return fields.length ? [{ number: expectedLine.number, status: 'MISMATCH', fields,
      source, ledger: exposeLine(actualLine, ledgerCurrency) }] : [];
  });
  for (const [number, actualLine] of byNumber) {
    differences.push({ number, status: 'EXTRA', fields: [], source: null, ledger: exposeLine(actualLine, ledgerCurrency) });
  }
  return differences.sort((a, b) => a.number - b.number);
}

export async function reconcileLedger(db, actor,
  { period, offset = 0, status, documentId, sourceEntryId, account, currency, module, mismatchField, occurredFrom, occurredTo,
    includeModuleSummary = false, includeAmountSummary = false, includeFieldSummary = false, includeAccountSummary = false } = {}) {
  if (!allowedRoles.has(actor.role)) fail(403, 'Perfil sem acesso à contabilidade.', 'ACCOUNTING_ACCESS_DENIED');
  if (typeof period !== 'string' || !periodFormat.test(period)) {
    fail(400, 'Informe o período no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
  const start = typeof offset === 'string' && /^(?:0|[1-9][0-9]{0,9})$/.test(offset) ? Number(offset) : offset;
  if (!Number.isInteger(start) || start < 0 || start > 2147483647) {
    fail(400, 'Informe uma posição válida para consultar as divergências.', 'INVALID_LEDGER_DIFFERENCE_OFFSET');
  }
  if (status !== undefined && !differenceStatuses.has(status)) {
    fail(400, 'Informe uma situação de divergência válida.', 'INVALID_LEDGER_DIFFERENCE_STATUS');
  }
  if (documentId !== undefined && (typeof documentId !== 'string' || !documentIdFormat.test(documentId))) {
    fail(400, 'Informe o UUID completo do documento.', 'INVALID_LEDGER_DIFFERENCE_DOCUMENT');
  }
  if (sourceEntryId !== undefined && (typeof sourceEntryId !== 'string' || !sourceEntryId.trim()
      || sourceEntryId.trim().length > 200 || sourceEntryId.includes('\0'))) {
    fail(400, 'Informe o identificador completo do lançamento de origem, com até 200 caracteres.', 'INVALID_LEDGER_DIFFERENCE_SOURCE_ENTRY');
  }
  const accountCode = typeof account === 'string' ? account.trim().toUpperCase() : '';
  const currencyCode = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if ((account !== undefined && !accountFormat.test(accountCode)) || (currency !== undefined && !currencyFormat.test(currencyCode))) {
    fail(400, 'Informe um código completo de conta ou de moeda válido.', 'INVALID_LEDGER_DIFFERENCE_ACCOUNT_FILTER');
  }
  const moduleCode = typeof module === 'string' ? module.trim().toLowerCase() : '';
  if (module !== undefined && !moduleFormat.test(moduleCode)) {
    fail(400, 'Informe um código de módulo de origem válido.', 'INVALID_LEDGER_DIFFERENCE_MODULE');
  }
  if (mismatchField !== undefined && !mismatchFields.has(mismatchField)) {
    fail(400, 'Selecione um campo válido para consultar as divergências.', 'INVALID_LEDGER_MISMATCH_FIELD');
  }
  if ((occurredFrom !== undefined && !isBusinessDate(occurredFrom)) || (occurredTo !== undefined && !isBusinessDate(occurredTo))
      || (occurredFrom && occurredTo && occurredFrom > occurredTo)) {
    fail(400, 'Informe um intervalo válido para a ocorrência em UTC.', 'INVALID_LEDGER_DIFFERENCE_OCCURRENCE_RANGE');
  }
  const { rows: [report] } = await db.query(reportQuery, [actor.companyId, actor.branchId, `${period}-01`,
    detailLimit, start, status ?? null, documentId ?? null, sourceEntryId?.trim() ?? null, accountCode || null, currencyCode || null,
    moduleCode || null, includeModuleSummary, mismatchField ?? null, includeAmountSummary, includeFieldSummary, includeAccountSummary,
    occurredFrom ?? null, occurredTo ?? null]);
  if (!report.configured) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
  const { summary, details } = report;
  const differenceCount = summary.missing + summary.extra + summary.mismatched;
  const differences = details.map(({ source_lines, posted_lines, source_metadata, posted_metadata, ...entry }) => ({
    ...entry,
    fieldDifferences: entry.fields.filter(field => field !== 'lines').map(field => ({
      field, source: source_metadata[field], ledger: posted_metadata[field],
    })),
    lineDifferences: compareLines(source_lines ?? [], posted_lines ?? [], source_metadata.currency, posted_metadata.currency),
  }));
  const filteredCount = report.filteredCount ?? differenceCount;
  return { period, balanced: differenceCount === 0, summary, differences, truncated: filteredCount > start + details.length,
    ...(occurredFrom !== undefined || occurredTo !== undefined ? {
      occurrenceWindow: { fromUtc: occurredFrom ?? null, toUtc: occurredTo ?? null },
    } : {}),
    ...(report.filteredCount == null ? {} : { filteredCount }),
    ...(includeModuleSummary ? { moduleSummary: report.moduleSummary } : {}),
    ...(includeAmountSummary ? { amountSummary: report.amountSummary } : {}),
    ...(includeAccountSummary ? { accountSummary: report.accountSummary } : {}),
    ...(includeFieldSummary ? { fieldSummary: report.fieldSummary } : {}) };
}

export async function exportLedgerReconciliation(db, actor, filter) {
  const report = await reconcileLedger(db, actor, filter);
  return { schemaVersion: 1, ...report };
}
