import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { candidateDatePositions, matchesCandidateDatePosition } from './candidate-dates.mjs';

const ageBuckets = new Set(['DAYS_0_7', 'DAYS_8_30', 'DAYS_31_60', 'DAYS_61_PLUS']);
const sources = new Set(['STATEMENT', 'SUPPLIER_PAYMENT', 'CUSTOMER_RECEIPT', 'CUSTOMER_REFUND']);
const candidateStates = new Set(['NONE', 'UNIQUE', 'MULTIPLE']);
const candidateOverlapFilters = new Set(['ALL', 'SHARED', 'EXCLUSIVE']);
const candidateGapFilters = new Set(['ALL', 'OUTSIDE_WINDOW', 'NO_COMPATIBLE_DOCUMENT']);
const accountCodePattern = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const defaultLimit = 50;

function ageBound(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,6})$/.test(value) || Number(value) > 3652058) {
    fail(400, 'Informe uma idade válida em dias completos.', 'INVALID_BANK_WORKLIST_AGE_RANGE');
  }
  return Number(value);
}

function amountBound(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() !== value || !/^(?:0|[1-9]\d{0,18})$/.test(value)) {
    fail(400, 'Informe valores inteiros em unidades monetárias mínimas.', 'INVALID_BANK_WORKLIST_AMOUNT_RANGE');
  }
  return value;
}

function readCursor(cursor, priorityCurrency) {
  if (cursor === undefined) return null;
  const invalid = () => fail(400, 'Informe um cursor válido para a fila de conciliação.', 'INVALID_BANK_WORKLIST_CURSOR');
  if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) invalid();
  let fields;
  try {
    const decoded = Buffer.from(cursor, 'base64url');
    if (decoded.toString('base64url') !== cursor) invalid();
    fields = JSON.parse(decoded.toString('utf8'));
  } catch {
    invalid();
  }
  if (!Array.isArray(fields) || fields.length !== (priorityCurrency ? 6 : 4)) invalid();
  const [date, source, reference, id, amount, currency] = fields;
  if (!isBusinessDate(date) || !sources.has(source) || typeof reference !== 'string'
    || reference.length > 120 || reference.includes('\0') || typeof id !== 'string' || !uuid.test(id)) invalid();
  if (priorityCurrency && (currency !== priorityCurrency || typeof amount !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(amount))) invalid();
  return [date, source, reference, id.toLowerCase(), ...(priorityCurrency ? [amount, currency] : [])];
}

function writeCursor(fields) {
  return Buffer.from(JSON.stringify(fields)).toString('base64url');
}

const worklist = `
WITH receipt_scope AS (
  SELECT account_id, line_evidence FROM erp_bank_statement_import_receipt
  WHERE company_id = $1 AND branch_id = $2 AND id = $11::uuid
), receipt_entries AS (
  SELECT DISTINCT receipt.account_id, (line.evidence->>'statementEntryId')::uuid AS entry_id
  FROM receipt_scope receipt
  CROSS JOIN LATERAL jsonb_array_elements(receipt.line_evidence) AS line(evidence)
), source_rows AS (
  SELECT 'STATEMENT' AS source, line.direction, line.currency, line.amount_minor::numeric AS amount,
         line.posted_on AS recorded_on, line.reference, line.id AS statement_entry_id,
         account.code AS account_code, NULL::uuid AS document_id, NULL::text AS invoice_id
  FROM erp_bank_statement_entry line
  JOIN erp_bank_statement_account account ON account.company_id = line.company_id
    AND account.branch_id = line.branch_id AND account.id = line.account_id
  WHERE line.company_id = $1 AND line.branch_id = $2 AND line.posted_on <= $3::date
    AND ($12::date IS NULL OR line.posted_on >= $12::date)
    AND ($14::date IS NULL OR line.posted_on <= $14::date)
    AND line.matched_purchase_id IS NULL AND line.matched_sale_id IS NULL
    AND ($11::uuid IS NULL OR EXISTS (
      SELECT 1 FROM receipt_entries WHERE account_id = line.account_id AND entry_id = line.id
    ))
  UNION ALL
  SELECT 'CUSTOMER_RECEIPT', 'CREDIT', sale.snapshot->>'currency',
         (receipt->>'amountMinor')::numeric, (timezone(policy.time_zone, (receipt->>'occurredAt')::timestamptz))::date,
         receipt->>'id', NULL::uuid, NULL::text, sale.id, receipt->>'invoiceId'
  FROM erp_sales_order sale
  JOIN erp_accounting_policy policy ON policy.company_id = sale.company_id
  CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'receipts') receipt
  WHERE ($11::uuid IS NULL OR $27::boolean) AND sale.company_id = $1 AND sale.branch_id = $2
    AND COALESCE(jsonb_typeof(receipt->'reconciliation'), 'null') = 'null'
  UNION ALL
  SELECT 'CUSTOMER_REFUND', 'DEBIT', sale.snapshot->>'currency',
         (refund->>'amountMinor')::numeric, (timezone(policy.time_zone, (refund->>'occurredAt')::timestamptz))::date,
         refund->>'id', NULL::uuid, NULL::text, sale.id, refund->>'invoiceId'
  FROM erp_sales_order sale
  JOIN erp_accounting_policy policy ON policy.company_id = sale.company_id
  CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'refunds') refund
  WHERE ($11::uuid IS NULL OR $27::boolean) AND sale.company_id = $1 AND sale.branch_id = $2
    AND COALESCE(jsonb_typeof(refund->'reconciliation'), 'null') = 'null'
  UNION ALL
  SELECT 'SUPPLIER_PAYMENT', 'DEBIT', purchase.snapshot->>'currency',
         (payment->>'amountMinor')::numeric, (timezone(policy.time_zone, (payment->>'occurredAt')::timestamptz))::date,
         payment->>'id', NULL::uuid, NULL::text, purchase.id, payment->>'invoiceId'
  FROM erp_purchase purchase
  JOIN erp_accounting_policy policy ON policy.company_id = purchase.company_id
  CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') payment
  WHERE ($11::uuid IS NULL OR $27::boolean) AND purchase.company_id = $1 AND purchase.branch_id = $2 AND payment->>'status' = 'RECORDED'
), dated AS (
  SELECT *, $3::date - recorded_on AS age_days FROM source_rows
  WHERE recorded_on <= $3::date AND ($4::text IS NULL OR currency = $4) AND ($5::text IS NULL OR direction = $5)
    AND ($12::date IS NULL OR recorded_on >= $12::date)
    AND ($14::date IS NULL OR recorded_on <= $14::date)
    AND ($13::uuid IS NULL OR document_id = $13)
    AND ($26::text IS NULL OR invoice_id = $26)
    AND ($6::text IS NULL OR source = $6)
    AND ($7::text IS NULL OR account_code = $7)
    AND ($10::text IS NULL OR (source = 'STATEMENT' AND strpos(lower(reference), lower($10)) > 0))
    AND ($19::numeric IS NULL OR amount >= $19)
    AND ($20::numeric IS NULL OR amount <= $20)
), pending AS MATERIALIZED (
  SELECT *, CASE WHEN age_days <= 7 THEN 'DAYS_0_7'
                 WHEN age_days <= 30 THEN 'DAYS_8_30'
                 WHEN age_days <= 60 THEN 'DAYS_31_60'
                 ELSE 'DAYS_61_PLUS' END AS bucket
  FROM dated WHERE ($33::integer IS NULL OR age_days >= $33)
    AND ($34::integer IS NULL OR age_days <= $34)
), candidate_targets AS (
  SELECT DISTINCT currency, direction, amount,
    CASE WHEN $28::integer IS NOT NULL OR $32::text IS NOT NULL THEN recorded_on END AS match_date
  FROM pending
  WHERE $24::boolean AND (source = 'STATEMENT') = $27::boolean
), candidate_counts AS (
  SELECT target.currency, target.direction, target.amount, target.match_date, count(*) AS candidates, NULL::bigint AS shared
  FROM erp_bank_statement_entry entry
  JOIN candidate_targets target
    ON (target.currency, target.direction, target.amount) = (entry.currency, entry.direction, entry.amount_minor)
    AND ($28::integer IS NULL OR entry.posted_on BETWEEN target.match_date - $28::integer AND target.match_date + $28::integer)
    AND (${matchesCandidateDatePosition('target.match_date - entry.posted_on', '$32')})
  WHERE $24::boolean AND NOT $27::boolean AND entry.company_id = $1 AND entry.branch_id = $2 AND entry.posted_on <= $3::date
    AND entry.matched_purchase_id IS NULL AND entry.matched_sale_id IS NULL
  GROUP BY target.currency, target.direction, target.amount, target.match_date
  UNION ALL
  SELECT target.currency, target.direction, target.amount, target.match_date, count(*),
    count(*) FILTER (WHERE CASE WHEN $29::text IS NOT NULL THEN EXISTS (
      SELECT 1 FROM erp_bank_statement_entry competing
      WHERE competing.company_id = $1 AND competing.branch_id = $2 AND competing.posted_on <= $3::date
        AND competing.matched_purchase_id IS NULL AND competing.matched_sale_id IS NULL
        AND (competing.currency, competing.direction, competing.amount_minor) = (document.currency, document.direction, document.amount)
        AND ($28::integer IS NULL OR competing.posted_on BETWEEN document.recorded_on - $28::integer AND document.recorded_on + $28::integer)
        AND (${matchesCandidateDatePosition('document.recorded_on - competing.posted_on', '$32')})
      OFFSET 1
    ) ELSE false END)
  FROM source_rows document
  JOIN candidate_targets target
    ON (target.currency, target.direction, target.amount) = (document.currency, document.direction, document.amount)
    AND ($28::integer IS NULL OR document.recorded_on BETWEEN target.match_date - $28::integer AND target.match_date + $28::integer)
    AND (${matchesCandidateDatePosition('document.recorded_on - target.match_date', '$32')})
  WHERE $27::boolean AND document.source <> 'STATEMENT' AND document.recorded_on <= $3::date
  GROUP BY target.currency, target.direction, target.amount, target.match_date
), assessed AS (
  SELECT pending.*, CASE WHEN $24::boolean AND (source = 'STATEMENT') = $27::boolean
      THEN coalesce(candidates, 0)::text END AS candidate_count,
    CASE WHEN $24::boolean AND (source = 'STATEMENT') = $27::boolean THEN CASE coalesce(candidates, 0)
      WHEN 0 THEN 'NONE' WHEN 1 THEN 'UNIQUE' ELSE 'MULTIPLE' END END AS candidate_state,
    CASE WHEN $29::text IS NOT NULL THEN coalesce(shared, 0)::text END AS shared_candidate_count,
    CASE WHEN $29::text IS NOT NULL THEN CASE
      WHEN coalesce(candidates, 0) = 0 THEN 'NONE'
      WHEN shared > 0 THEN 'SHARED' ELSE 'EXCLUSIVE' END END AS candidate_overlap
  FROM pending LEFT JOIN candidate_counts ON
    (pending.currency, pending.direction, pending.amount) = (candidate_counts.currency, candidate_counts.direction, candidate_counts.amount)
    AND (candidate_counts.match_date IS NULL OR candidate_counts.match_date = pending.recorded_on)
), compatible_documents AS (
  SELECT DISTINCT currency, direction, amount FROM source_rows
  WHERE $31::text IS NOT NULL AND source <> 'STATEMENT' AND recorded_on <= $3::date
), diagnosed AS (
  SELECT assessed.*, CASE WHEN $31::text IS NOT NULL AND candidate_state = 'NONE' THEN
    CASE WHEN compatible_documents.amount IS NULL THEN 'NO_COMPATIBLE_DOCUMENT' ELSE 'OUTSIDE_WINDOW' END
  END AS candidate_gap
  FROM assessed LEFT JOIN compatible_documents USING (currency, direction, amount)
), available AS (
  SELECT * FROM diagnosed WHERE ($25::text IS NULL OR candidate_state = $25)
    AND ($29::text IS NULL OR $29 = 'ALL' OR candidate_overlap = $29)
    AND ($31::text IS NULL OR ($31 = 'ALL' AND candidate_gap IS NOT NULL) OR candidate_gap = $31)
), filtered AS (
  SELECT *, CASE WHEN $21::boolean THEN -amount ELSE 0 END AS priority_amount
  FROM available WHERE $8::text IS NULL OR bucket = $8
), summary AS (
  SELECT currency, direction, source, count(*)::text AS count, sum(amount)::text AS "amountMinor"
  FROM filtered GROUP BY currency, direction, source
), currency_totals AS (
  SELECT currency, count(*) FILTER (WHERE direction = 'CREDIT')::text AS "creditCount",
         count(*) FILTER (WHERE direction = 'DEBIT')::text AS "debitCount",
         coalesce(sum(amount) FILTER (WHERE direction = 'CREDIT'), 0)::text AS "creditMinor",
         coalesce(sum(amount) FILTER (WHERE direction = 'DEBIT'), 0)::text AS "debitMinor",
         sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)::text AS "netMinor"
  FROM filtered WHERE $23::boolean GROUP BY currency
), aging AS (
  SELECT currency, direction, source, bucket,
         count(*)::text AS count, sum(amount)::text AS "amountMinor", min(age_days) AS youngest
  FROM available GROUP BY currency, direction, source, bucket
), candidate_amounts AS (
  SELECT breakdown.kind, breakdown.category, currency, direction,
    count(*)::text AS count, sum(amount)::text AS "amountMinor"
  FROM assessed
  CROSS JOIN LATERAL (VALUES ('AVAILABILITY', candidate_state), ('OVERLAP', candidate_overlap)) AS breakdown(kind, category)
  WHERE $30::boolean AND breakdown.category IS NOT NULL AND ($8::text IS NULL OR bucket = $8)
  GROUP BY breakdown.kind, breakdown.category, currency, direction
), lines AS (
  SELECT source, direction, currency, amount::text AS "amountMinor", to_char(recorded_on, 'YYYY-MM-DD') AS "recordedOn",
         age_days AS "ageDays", reference, statement_entry_id AS "statementEntryId",
         account_code AS "accountCode", document_id AS "documentId",
         COALESCE(statement_entry_id, document_id) AS cursor_id, priority_amount,
         candidate_count, candidate_state, shared_candidate_count, candidate_overlap, candidate_gap, invoice_id
  FROM filtered
  WHERE $15::date IS NULL OR (priority_amount, recorded_on, source, reference, COALESCE(statement_entry_id, document_id))
    > (-$22::numeric, $15::date, $16::text, $17::text, $18::uuid)
  ORDER BY priority_amount, recorded_on, source, reference, cursor_id
  LIMIT $9::integer
)
SELECT EXISTS (SELECT 1 FROM receipt_scope) AS "receiptFound",
       EXISTS (SELECT 1 FROM receipt_scope WHERE line_evidence IS NOT NULL) AS "receiptEvidenceRecorded",
       coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY currency, direction, source) FROM summary), '[]') AS summary,
       coalesce((SELECT jsonb_agg(to_jsonb(currency_totals) ORDER BY currency) FROM currency_totals), '[]') AS "currencyTotals",
       coalesce((SELECT jsonb_agg(to_jsonb(aging) - 'youngest' ORDER BY currency, direction, source, youngest) FROM aging), '[]') AS "agingBuckets",
       CASE WHEN $24::boolean THEN (
         SELECT jsonb_build_object('none', count(*) FILTER (WHERE candidate_state = 'NONE')::text,
           'unique', count(*) FILTER (WHERE candidate_state = 'UNIQUE')::text,
           'multiple', count(*) FILTER (WHERE candidate_state = 'MULTIPLE')::text)
         FROM assessed WHERE $8::text IS NULL OR bucket = $8
       ) END AS "candidateSummary",
       CASE WHEN $29::text IS NOT NULL THEN (
         SELECT jsonb_build_object('none', count(*) FILTER (WHERE candidate_overlap = 'NONE')::text,
           'shared', count(*) FILTER (WHERE candidate_overlap = 'SHARED')::text,
           'exclusive', count(*) FILTER (WHERE candidate_overlap = 'EXCLUSIVE')::text)
         FROM assessed WHERE $8::text IS NULL OR bucket = $8
       ) END AS "candidateOverlapSummary",
       CASE WHEN $30::boolean THEN coalesce((
         SELECT jsonb_agg(to_jsonb(candidate_amounts) ORDER BY kind, currency, direction, category) FROM candidate_amounts
       ), '[]') END AS "candidateAmounts",
       CASE WHEN $31::text IS NOT NULL THEN (
         SELECT jsonb_build_object('outsideWindow', count(*) FILTER (WHERE candidate_gap = 'OUTSIDE_WINDOW')::text,
           'noCompatibleDocument', count(*) FILTER (WHERE candidate_gap = 'NO_COMPATIBLE_DOCUMENT')::text)
         FROM diagnosed WHERE $8::text IS NULL OR bucket = $8
       ) END AS "candidateGapSummary",
       coalesce((SELECT jsonb_agg((to_jsonb(lines) - ARRAY['cursor_id', 'priority_amount', 'candidate_count', 'candidate_state',
         'shared_candidate_count', 'candidate_overlap', 'candidate_gap', 'invoice_id'])
         || CASE WHEN invoice_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('invoiceId', invoice_id) END
         || CASE WHEN candidate_state IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object('candidateCount', candidate_count, 'candidateState', candidate_state) END
         || CASE WHEN candidate_overlap IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object('sharedCandidateCount', shared_candidate_count, 'candidateOverlap', candidate_overlap) END
         || CASE WHEN candidate_gap IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('candidateGap', candidate_gap) END
         ORDER BY priority_amount, "recordedOn", source, reference, cursor_id) FROM lines), '[]') AS lines
`;

async function readBankReconciliationWorklist(db, actor, {
  asOf, from, to, currency, direction, source, accountCode, reference, ageBucket, receiptId, documentId, invoiceId,
  minAmountMinor, maxAmountMinor, minAgeDays, maxAgeDays, sort, cursor, limit = defaultLimit, currencyTotals, candidateCoverage, candidateState,
  candidatePerspective, candidateMaxDays, candidateDatePosition, candidateOverlap, candidateAmounts, candidateGap,
} = {}) {
  if (!['treasury', 'controller'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso às pendências de conciliação.', 'BANK_WORKLIST_ACCESS_DENIED');
  }
  const limitText = typeof limit === 'number' || typeof limit === 'string' ? String(limit) : '';
  const referenceTerm = typeof reference === 'string' ? reference.trim().normalize('NFC') : '';
  const invoiceTerm = typeof invoiceId === 'string' ? invoiceId.trim() : '';
  if (!isBusinessDate(asOf) || (from !== undefined && (!isBusinessDate(from) || from > asOf))
    || (to !== undefined && (!isBusinessDate(to) || to > asOf || (from !== undefined && from > to)))) {
    fail(400, 'Informe datas válidas em ordem e um intervalo de lançamentos que termine até a data de referência.', 'INVALID_BANK_WORKLIST_FILTER');
  }
  if ((currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))
    || (direction !== undefined && !['DEBIT', 'CREDIT'].includes(direction)) || (source !== undefined && !sources.has(source))
    || (accountCode !== undefined && (typeof accountCode !== 'string' || !accountCodePattern.test(accountCode)))
    || (reference !== undefined && (typeof reference !== 'string' || referenceTerm.length > 120 || /[\u0000-\u001f\u007f]/.test(reference)))
    || (receiptId !== undefined && (typeof receiptId !== 'string' || !uuid.test(receiptId)))
    || (documentId !== undefined && (typeof documentId !== 'string' || !uuid.test(documentId)))
    || (invoiceId !== undefined && (!invoiceTerm || invoiceTerm.length > 120 || /[\u0000-\u001f\u007f]/.test(invoiceId)))
    || (ageBucket !== undefined && !ageBuckets.has(ageBucket)) || !/^(?:[1-9][0-9]?|100)$/.test(limitText)) {
    fail(400, 'Informe filtros válidos e limite entre 1 e 100 linhas.', 'INVALID_BANK_WORKLIST_FILTER');
  }
  if (sort !== undefined && (sort !== 'HIGHEST_AMOUNT' || currency === undefined)) {
    fail(400, 'Selecione uma única moeda para ordenar as pendências pelo maior valor.', 'INVALID_BANK_WORKLIST_SORT');
  }
  if (currencyTotals !== undefined && currencyTotals !== '1') {
    fail(400, 'Use currencyTotals=1 para consultar os totais por moeda.', 'INVALID_BANK_WORKLIST_CURRENCY_TOTALS');
  }
  if ((candidateCoverage !== undefined && candidateCoverage !== '1')
    || (candidateState !== undefined && !candidateStates.has(candidateState))
    || (candidatePerspective !== undefined && candidatePerspective !== 'STATEMENT')) {
    fail(400, 'Informe uma situação válida da disponibilidade de candidatos ou use candidateCoverage=1.',
      'INVALID_BANK_WORKLIST_CANDIDATE_COVERAGE');
  }
  if (candidateAmounts !== undefined && candidateAmounts !== '1') {
    fail(400, 'Use candidateAmounts=1 para consultar os valores por situação dos candidatos.',
      'INVALID_BANK_WORKLIST_CANDIDATE_AMOUNTS');
  }
  const statementPerspective = candidatePerspective === 'STATEMENT';
  if (candidateOverlap !== undefined && (!statementPerspective || !candidateOverlapFilters.has(candidateOverlap))) {
    fail(400, 'Selecione a perspectiva do extrato e uma opção válida de compartilhamento de candidatos.',
      'INVALID_BANK_WORKLIST_CANDIDATE_OVERLAP');
  }
  if (statementPerspective && ((source !== undefined && source !== 'STATEMENT') || documentId !== undefined || invoiceId !== undefined)) {
    fail(400, 'Consulte os candidatos de extrato com filtros de linhas bancárias.', 'INVALID_BANK_WORKLIST_CANDIDATE_PERSPECTIVE');
  }
  const effectiveSource = statementPerspective ? 'STATEMENT' : source;
  if (candidateMaxDays !== undefined
    && (typeof candidateMaxDays !== 'string' || !/^(0|[1-9][0-9]{0,2})$/.test(candidateMaxDays) || Number(candidateMaxDays) > 366)) {
    fail(400, 'Informe uma distância de 0 a 366 dias entre os candidatos.', 'INVALID_BANK_WORKLIST_CANDIDATE_DATE_WINDOW');
  }
  if (candidateDatePosition !== undefined && !candidateDatePositions.has(candidateDatePosition)) {
    fail(400, 'Selecione uma posição válida da data do documento em relação ao extrato.', 'INVALID_BANK_WORKLIST_CANDIDATE_DATE_POSITION');
  }
  if (candidateGap !== undefined && (!candidateGapFilters.has(candidateGap) || !statementPerspective
    || (candidateMaxDays === undefined && candidateDatePosition === undefined) || (candidateState !== undefined && candidateState !== 'NONE')
    || (candidateOverlap !== undefined && candidateOverlap !== 'ALL'))) {
    fail(400, 'Selecione linhas de extrato e um critério de data para diagnosticar a ausência de candidatos.',
      'INVALID_BANK_WORKLIST_CANDIDATE_GAP');
  }
  const includeCandidates = candidateCoverage === '1' || candidateState !== undefined || statementPerspective
    || candidateMaxDays !== undefined || candidateDatePosition !== undefined || candidateAmounts === '1';
  const pageSize = Number(limitText);
  const position = readCursor(cursor, sort ? currency : null);
  const normalizedReceiptId = receiptId?.toLowerCase() ?? null;
  const normalizedDocumentId = documentId?.toLowerCase() ?? null;
  const minimumAmount = amountBound(minAmountMinor);
  const maximumAmount = amountBound(maxAmountMinor);
  const minimumAge = ageBound(minAgeDays);
  const maximumAge = ageBound(maxAgeDays);
  if (minimumAge !== null && maximumAge !== null && minimumAge > maximumAge) {
    fail(400, 'Informe a menor idade antes da maior.', 'INVALID_BANK_WORKLIST_AGE_RANGE');
  }
  if (minimumAmount !== null && maximumAmount !== null && BigInt(minimumAmount) > BigInt(maximumAmount)) {
    fail(400, 'Informe o menor valor antes do maior.', 'INVALID_BANK_WORKLIST_AMOUNT_RANGE');
  }
  const { rows: [{ receiptFound, receiptEvidenceRecorded, summary, agingBuckets, lines,
    currencyTotals: totals, candidateSummary, candidateOverlapSummary, candidateAmounts: amounts, candidateGapSummary }] } = await db.query(worklist,
    [actor.companyId, actor.branchId, asOf, currency ?? null, direction ?? null, effectiveSource ?? null, accountCode ?? null,
      ageBucket ?? null, pageSize + 1, referenceTerm || null, normalizedReceiptId, from ?? null, normalizedDocumentId, to ?? null,
      ...(position?.slice(0, 4) ?? [null, null, null, null]), minimumAmount, maximumAmount, Boolean(sort), position?.[4] ?? '0',
      currencyTotals === '1', includeCandidates, candidateState ?? null, invoiceTerm || null, statementPerspective,
      candidateMaxDays ?? null, candidateOverlap ?? null, candidateAmounts === '1', candidateGap ?? null, candidateDatePosition ?? null,
      minimumAge, maximumAge]);
  if (normalizedReceiptId && !receiptFound) {
    fail(404, 'Recibo de importação não encontrado na filial.', 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND');
  }
  if (normalizedReceiptId && !receiptEvidenceRecorded) {
    fail(409, 'O recibo de importação não tem evidência das linhas do lote.', 'BANK_STATEMENT_IMPORT_RECEIPT_EVIDENCE_UNAVAILABLE');
  }
  const page = lines.slice(0, pageSize);
  const truncated = lines.length > pageSize;
  const last = page.at(-1);
  return {
    report: { asOf, summary, agingBuckets, lines: page, truncated,
      ...(currencyTotals ? { currencyTotals: totals } : {}),
      ...(includeCandidates ? { candidateSummary } : {}),
      ...(candidateOverlap === undefined ? {} : { candidateOverlapSummary }),
      ...(candidateAmounts === undefined ? {} : { candidateAmounts: amounts }),
      ...(candidateGap === undefined ? {} : { candidateGapSummary }),
      ...(truncated ? { nextCursor: writeCursor([last.recordedOn, last.source, last.reference, last.statementEntryId ?? last.documentId,
        ...(sort ? [last.amountMinor, currency] : [])]) } : {}) },
    filters: { asOf, currency: currency ?? null, direction: direction ?? null, source: effectiveSource ?? null,
      accountCode: accountCode ?? null, ageBucket: ageBucket ?? null, limit: pageSize,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(minimumAge === null ? {} : { minAgeDays: minimumAge }),
      ...(maximumAge === null ? {} : { maxAgeDays: maximumAge }),
      ...(minimumAmount === null ? {} : { minAmountMinor: minimumAmount }),
      ...(maximumAmount === null ? {} : { maxAmountMinor: maximumAmount }),
      ...(normalizedDocumentId ? { documentId: normalizedDocumentId } : {}),
      ...(invoiceTerm ? { invoiceId: invoiceTerm } : {}),
      ...(sort ? { sort } : {}),
      ...(currencyTotals ? { currencyTotals } : {}),
      ...(candidateCoverage === undefined ? {} : { candidateCoverage }),
      ...(candidateState === undefined ? {} : { candidateState }),
      ...(candidatePerspective === undefined ? {} : { candidatePerspective }),
      ...(candidateMaxDays === undefined ? {} : { candidateMaxDays: Number(candidateMaxDays) }),
      ...(candidateDatePosition === undefined ? {} : { candidateDatePosition }),
      ...(candidateOverlap === undefined ? {} : { candidateOverlap }),
      ...(candidateAmounts === undefined ? {} : { candidateAmounts }),
      ...(candidateGap === undefined ? {} : { candidateGap }),
      ...(position ? { cursor: writeCursor(position) } : {}),
      ...(referenceTerm ? { reference: referenceTerm } : {}),
      ...(normalizedReceiptId ? { receiptId: normalizedReceiptId } : {}) },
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
