import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const ageBuckets = new Set(['DAYS_0_7', 'DAYS_8_30', 'DAYS_31_60', 'DAYS_61_PLUS']);
const sources = new Set(['STATEMENT', 'SUPPLIER_PAYMENT', 'CUSTOMER_RECEIPT', 'CUSTOMER_REFUND']);
const accountCodePattern = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
const defaultLimit = 50;

const worklist = `
WITH source_rows AS (
  SELECT 'STATEMENT' AS source, line.direction, line.currency, line.amount_minor::numeric AS amount,
         line.posted_on AS recorded_on, line.reference, line.id AS statement_entry_id,
         account.code AS account_code, NULL::uuid AS document_id
  FROM erp_bank_statement_entry line
  JOIN erp_bank_statement_account account ON account.company_id = line.company_id
    AND account.branch_id = line.branch_id AND account.id = line.account_id
  WHERE line.company_id = $1 AND line.branch_id = $2 AND line.posted_on <= $3::date
    AND line.matched_purchase_id IS NULL AND line.matched_sale_id IS NULL
  UNION ALL
  SELECT 'CUSTOMER_RECEIPT', 'CREDIT', sale.snapshot->>'currency',
         (receipt->>'amountMinor')::numeric, (timezone(policy.time_zone, (receipt->>'occurredAt')::timestamptz))::date,
         receipt->>'id', NULL::uuid, NULL::text, sale.id
  FROM erp_sales_order sale
  JOIN erp_accounting_policy policy ON policy.company_id = sale.company_id
  CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'receipts') receipt
  WHERE sale.company_id = $1 AND sale.branch_id = $2
    AND COALESCE(jsonb_typeof(receipt->'reconciliation'), 'null') = 'null'
  UNION ALL
  SELECT 'CUSTOMER_REFUND', 'DEBIT', sale.snapshot->>'currency',
         (refund->>'amountMinor')::numeric, (timezone(policy.time_zone, (refund->>'occurredAt')::timestamptz))::date,
         refund->>'id', NULL::uuid, NULL::text, sale.id
  FROM erp_sales_order sale
  JOIN erp_accounting_policy policy ON policy.company_id = sale.company_id
  CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'refunds') refund
  WHERE sale.company_id = $1 AND sale.branch_id = $2
    AND COALESCE(jsonb_typeof(refund->'reconciliation'), 'null') = 'null'
  UNION ALL
  SELECT 'SUPPLIER_PAYMENT', 'DEBIT', purchase.snapshot->>'currency',
         (payment->>'amountMinor')::numeric, (timezone(policy.time_zone, (payment->>'occurredAt')::timestamptz))::date,
         payment->>'id', NULL::uuid, NULL::text, purchase.id
  FROM erp_purchase purchase
  JOIN erp_accounting_policy policy ON policy.company_id = purchase.company_id
  CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') payment
  WHERE purchase.company_id = $1 AND purchase.branch_id = $2 AND payment->>'status' = 'RECORDED'
), dated AS (
  SELECT *, $3::date - recorded_on AS age_days FROM source_rows
  WHERE recorded_on <= $3::date AND ($4::text IS NULL OR currency = $4) AND ($5::text IS NULL OR direction = $5)
    AND ($6::text IS NULL OR source = $6)
    AND ($7::text IS NULL OR account_code = $7)
    AND ($10::text IS NULL OR (source = 'STATEMENT' AND strpos(lower(reference), lower($10)) > 0))
), pending AS MATERIALIZED (
  SELECT *, CASE WHEN age_days <= 7 THEN 'DAYS_0_7'
                 WHEN age_days <= 30 THEN 'DAYS_8_30'
                 WHEN age_days <= 60 THEN 'DAYS_31_60'
                 ELSE 'DAYS_61_PLUS' END AS bucket
  FROM dated
), filtered AS (
  SELECT * FROM pending WHERE $8::text IS NULL OR bucket = $8
), summary AS (
  SELECT currency, direction, source, count(*)::text AS count, sum(amount)::text AS "amountMinor"
  FROM filtered GROUP BY currency, direction, source
), aging AS (
  SELECT currency, direction, source, bucket,
         count(*)::text AS count, sum(amount)::text AS "amountMinor", min(age_days) AS youngest
  FROM pending GROUP BY currency, direction, source, bucket
), lines AS (
  SELECT source, direction, currency, amount::text AS "amountMinor", to_char(recorded_on, 'YYYY-MM-DD') AS "recordedOn",
         age_days AS "ageDays", reference, statement_entry_id AS "statementEntryId",
         account_code AS "accountCode", document_id AS "documentId"
  FROM filtered
  ORDER BY recorded_on, source, reference, statement_entry_id, document_id
  LIMIT $9::integer
)
SELECT coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY currency, direction, source) FROM summary), '[]') AS summary,
       coalesce((SELECT jsonb_agg(to_jsonb(aging) - 'youngest' ORDER BY currency, direction, source, youngest) FROM aging), '[]') AS "agingBuckets",
       coalesce((SELECT jsonb_agg(to_jsonb(lines) ORDER BY "recordedOn", source, reference, "statementEntryId", "documentId") FROM lines), '[]') AS lines
`;

async function readBankReconciliationWorklist(db, actor, { asOf, currency, direction, source, accountCode, reference, ageBucket, limit = defaultLimit } = {}) {
  if (!['treasury', 'controller'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso às pendências de conciliação.', 'BANK_WORKLIST_ACCESS_DENIED');
  }
  const limitText = typeof limit === 'number' || typeof limit === 'string' ? String(limit) : '';
  const referenceTerm = typeof reference === 'string' ? reference.trim().normalize('NFC') : '';
  if (!isBusinessDate(asOf) || (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))
    || (direction !== undefined && !['DEBIT', 'CREDIT'].includes(direction)) || (source !== undefined && !sources.has(source))
    || (accountCode !== undefined && (typeof accountCode !== 'string' || !accountCodePattern.test(accountCode)))
    || (reference !== undefined && (typeof reference !== 'string' || referenceTerm.length > 120 || /[\u0000-\u001f\u007f]/.test(reference)))
    || (ageBucket !== undefined && !ageBuckets.has(ageBucket)) || !/^(?:[1-9][0-9]?|100)$/.test(limitText)) {
    fail(400, 'Informe data de referência, filtros válidos e limite entre 1 e 100 linhas.', 'INVALID_BANK_WORKLIST_FILTER');
  }
  const pageSize = Number(limitText);
  const { rows: [{ summary, agingBuckets, lines }] } = await db.query(worklist,
    [actor.companyId, actor.branchId, asOf, currency ?? null, direction ?? null, source ?? null, accountCode ?? null,
      ageBucket ?? null, pageSize + 1, referenceTerm || null]);
  return {
    report: { asOf, summary, agingBuckets, lines: lines.slice(0, pageSize), truncated: lines.length > pageSize },
    filters: { asOf, currency: currency ?? null, direction: direction ?? null, source: source ?? null,
      accountCode: accountCode ?? null, ageBucket: ageBucket ?? null, limit: pageSize,
      ...(referenceTerm ? { reference: referenceTerm } : {}) },
  };
}

export async function listBankReconciliationWorklist(db, actor, selection) {
  const { report } = await readBankReconciliationWorklist(db, actor, selection);
  return report;
}

export async function exportBankReconciliationWorklist(db, actor, selection) {
  const { report, filters } = await readBankReconciliationWorklist(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}
