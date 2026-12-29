import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { getCashForecast } from '../treasury/index.mjs';
import { candidateDatePositions, matchesCandidateDatePosition } from './candidate-dates.mjs';

const accountCodePattern = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const matchedDocumentTypes = new Set(['PURCHASE_PAYMENT', 'SALE_RECEIPT', 'SALE_REFUND']);
const ledgerStates = ['CONSISTENT', 'DIVERGENT', 'MISSING_ENTRY', 'AMBIGUOUS', 'UNMATCHED'];

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta operação de extrato.', 'BANK_STATEMENT_ACCESS_DENIED');
}

function code(value) {
  if (typeof value !== 'string' || !accountCodePattern.test(value)) {
    fail(400, 'Informe um código interno de conta válido.', 'INVALID_BANK_ACCOUNT_CODE');
  }
  return value;
}

function label(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/.test(value.trim())) {
    fail(400, `Informe ${field} em uma linha, com até ${max} caracteres.`, 'INVALID_BANK_STATEMENT_FIELD');
  }
  return value.trim().normalize('NFC');
}

function validateEntry(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw)
    .some(key => !['reference', 'postedOn', 'currency', 'direction', 'amountMinor'].includes(key))) {
    fail(400, `Campos inválidos na linha ${index + 1} do extrato.`, 'INVALID_BANK_STATEMENT_ENTRY');
  }
  const { postedOn, currency, direction, amountMinor } = raw;
  if (!isBusinessDate(postedOn) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
      || !['DEBIT', 'CREDIT'].includes(direction) || !Number.isSafeInteger(amountMinor) || amountMinor < 1) {
    fail(400, `Data, moeda, direção ou valor inválido na linha ${index + 1} do extrato.`, 'INVALID_BANK_STATEMENT_ENTRY');
  }
  return { reference: label(raw.reference, 'a referência', 120), postedOn, currency, direction, amountMinor };
}

function expose(row) {
  return {
    id: row.id, accountCode: row.account_code, accountLabel: row.account_label, reference: row.reference,
    postedOn: row.posted_text, currency: row.currency, direction: row.direction, amountMinor: Number(row.amount_minor),
    importedBy: row.imported_by, importedAt: row.imported_at, matchedPurchaseId: row.matched_purchase_id,
    matchedPaymentId: row.matched_payment_id, matchedSaleId: row.matched_sale_id, matchedReceiptId: row.matched_receipt_id,
    matchedRefundId: row.matched_refund_id,
    matchedBy: row.matched_by ?? row.sale_matched_by, matchedAt: row.matched_at ?? row.sale_matched_at,
  };
}

const records = `SELECT entry.*, to_char(entry.posted_on, 'YYYY-MM-DD') AS posted_text, account.code AS account_code,
    account.label AS account_label FROM erp_bank_statement_entry entry
    JOIN erp_bank_statement_account account ON account.company_id = entry.company_id AND account.branch_id = entry.branch_id
      AND account.id = entry.account_id`;

function statementReferenceTerm(reference) {
  if (reference !== undefined && (typeof reference !== 'string' || reference.trim().length > 120 || /[\u0000-\u001f\u007f]/.test(reference))) {
    fail(400, 'Informe até 120 caracteres da referência do extrato.', 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH');
  }
  return reference?.trim().normalize('NFC') || null;
}

async function statementRegistry(db, actor, {
  accountCode, reference, status, from, to, currency, direction, amountMinor, matchedOrderId, matchedDocumentType, cursor, limit, accountTotals,
  linkStatus, nearDate, maxDays, datePosition, pendingAge, minimumPendingHours, pendingOrigin, ledgerStatus,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  if (accountCode !== undefined) code(accountCode);
  if (accountTotals !== undefined && accountTotals !== '1') {
    fail(400, 'Use accountTotals=1 para consultar a movimentação por conta.', 'INVALID_BANK_STATEMENT_ACCOUNT_TOTALS');
  }
  if (linkStatus !== undefined && !['ALL', 'CONSISTENT', 'DIVERGENT', 'NO_HISTORY'].includes(linkStatus)) {
    fail(400, 'Informe uma situação válida da trilha de conciliação.', 'INVALID_BANK_STATEMENT_LINK_STATUS');
  }
  const includeLedger = ledgerStatus !== undefined;
  if (includeLedger) {
    authorize(actor, ['controller']);
    if (ledgerStatus !== 'ALL' && !ledgerStates.includes(ledgerStatus)) {
      fail(400, 'Informe uma situação válida da conferência do razão.', 'INVALID_BANK_STATEMENT_LEDGER_STATUS');
    }
  }
  const term = statementReferenceTerm(reference);
  if (status !== undefined && !['MATCHED', 'UNMATCHED'].includes(status)) {
    fail(400, 'Informe uma situação válida da conciliação do extrato.', 'INVALID_BANK_STATEMENT_STATUS');
  }
  if ((matchedOrderId !== undefined && (typeof matchedOrderId !== 'string' || matchedOrderId.length !== 36 || !uuid.test(matchedOrderId)))
    || (matchedDocumentType !== undefined && !matchedDocumentTypes.has(matchedDocumentType))) {
    fail(400, 'Informe o UUID do pedido ou um tipo válido de documento conciliado.', 'INVALID_BANK_STATEMENT_MATCH_FILTER');
  }
  if ((currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))
      || (direction !== undefined && !['DEBIT', 'CREDIT'].includes(direction))
      || (amountMinor !== undefined && (typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amountMinor)
        || !Number.isSafeInteger(Number(amountMinor))))) {
    fail(400, 'Informe moeda, direção e valor inteiro positivo válidos para filtrar o extrato.', 'INVALID_BANK_STATEMENT_AMOUNT_FILTER');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))
      || (from !== undefined && to !== undefined && from > to)) {
    fail(400, 'Informe um intervalo válido de datas do extrato, no formato AAAA-MM-DD.', 'INVALID_BANK_STATEMENT_DATE_RANGE');
  }
  if ((nearDate !== undefined && !isBusinessDate(nearDate))
    || (maxDays !== undefined && (nearDate === undefined || typeof maxDays !== 'string'
      || !/^(0|[1-9][0-9]{0,2})$/.test(maxDays) || Number(maxDays) > 366))) {
    fail(400, 'Informe uma data de referência e uma distância opcional de 0 a 366 dias.', 'INVALID_BANK_STATEMENT_DATE_WINDOW');
  }
  if (datePosition !== undefined && (nearDate === undefined || !candidateDatePositions.has(datePosition))) {
    fail(400, 'Informe a data de referência e sua posição em relação ao extrato.', 'INVALID_BANK_STATEMENT_DATE_POSITION');
  }
  const minimumHours = typeof minimumPendingHours === 'string' && /^(0|[1-9][0-9]{0,4})$/.test(minimumPendingHours)
    ? Number(minimumPendingHours) : minimumPendingHours;
  if ((pendingAge !== undefined && pendingAge !== '1')
    || (minimumHours !== undefined && (!Number.isInteger(minimumHours) || minimumHours < 0 || minimumHours > 87600))) {
    fail(400, 'Use pendingAge=1 ou informe um mínimo de 0 a 87600 horas pendentes.', 'INVALID_BANK_STATEMENT_PENDING_AGE');
  }
  if (pendingOrigin !== undefined && !['ALL', 'IMPORTED', 'REOPENED', 'DIVERGENT'].includes(pendingOrigin)) {
    fail(400, 'Informe uma origem válida para a pendência de conciliação.', 'INVALID_BANK_STATEMENT_PENDING_ORIGIN');
  }
  const includePendingAge = pendingAge === '1' || minimumHours !== undefined || pendingOrigin !== undefined;
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 47 || cursor[10] !== ':'
      || !isBusinessDate(cursor.slice(0, 10)) || !uuid.test(cursor.slice(11)))) {
    fail(400, 'Informe um cursor válido para a consulta do extrato.', 'INVALID_BANK_STATEMENT_CURSOR');
  }
  const pageSize = limit === undefined ? 100 : typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || (typeof limit === 'string' && limit !== String(pageSize))) {
    fail(400, 'Informe um limite entre 1 e 100 linhas.', 'INVALID_BANK_STATEMENT_LIMIT');
  }
  const cursorDate = cursor?.slice(0, 10) ?? null;
  const cursorId = cursor?.slice(11).toLowerCase() ?? null;
  const { rows: [{ entries, summary, netByCurrency, movementsByAccount, linkAuditSummary, ledgerAuditSummary, pendingOriginSummary }] } = await db.query(
    `WITH selected AS (
       ${records} WHERE entry.company_id = $1 AND entry.branch_id = $2 AND ($3::text IS NULL OR account.code = $3)
         AND ($4::text IS NULL OR strpos(lower(entry.reference), lower($4)) > 0)
         AND ($6::date IS NULL OR entry.posted_on >= $6) AND ($7::date IS NULL OR entry.posted_on <= $7)
         AND ($19::integer IS NULL OR entry.posted_on BETWEEN ($18::date - $19) AND ($18::date + $19))
         AND (${matchesCandidateDatePosition('$18::date - entry.posted_on', '$22')})
         AND ($11::text IS NULL OR entry.currency = $11) AND ($12::text IS NULL OR entry.direction = $12)
         AND ($13::bigint IS NULL OR entry.amount_minor = $13)
         AND ($14::uuid IS NULL OR entry.matched_purchase_id = $14 OR entry.matched_sale_id = $14)
         AND ($15::text IS NULL OR CASE WHEN entry.matched_purchase_id IS NOT NULL THEN 'PURCHASE_PAYMENT'
           WHEN entry.matched_sale_id IS NOT NULL AND entry.matched_refund_id IS NOT NULL THEN 'SALE_REFUND'
           WHEN entry.matched_sale_id IS NOT NULL AND entry.matched_receipt_id IS NOT NULL THEN 'SALE_RECEIPT' END = $15)
     ), classified AS (
       SELECT selected.*, posted_on - $18::date AS days_from_reference,
         coalesce(abs(posted_on - $18::date), 0) AS date_distance, CASE WHEN matched_purchase_id IS NOT NULL OR matched_sale_id IS NOT NULL
         THEN 'MATCHED' ELSE 'UNMATCHED' END AS status
       FROM selected
     ), reconciliation_scope AS (
       SELECT * FROM classified WHERE $5::text IS NULL OR status = $5
     ), audited AS (
       SELECT current.*, latest.id::text AS latest_event_id,
         CASE WHEN $20::boolean AND current.status = 'UNMATCHED' THEN greatest(current.imported_at,
           CASE WHEN latest.action = 'UNMATCHED' THEN latest.occurred_at END) END AS pending_since,
         CASE WHEN $23::text IS NOT NULL AND current.status = 'UNMATCHED' THEN
           CASE WHEN latest.id IS NULL THEN 'IMPORTED' WHEN latest.action = 'UNMATCHED' THEN 'REOPENED' ELSE 'DIVERGENT' END
         END AS pending_origin,
         CASE WHEN $17::text IS NULL THEN NULL
           WHEN latest.id IS NULL THEN 'NO_HISTORY'
           WHEN ROW(
             CASE WHEN current.matched_purchase_id IS NOT NULL THEN 'PURCHASE_PAYMENT'
               WHEN current.matched_sale_id IS NOT NULL AND current.matched_refund_id IS NOT NULL THEN 'SALE_REFUND'
               WHEN current.matched_sale_id IS NOT NULL THEN 'SALE_RECEIPT' END,
             coalesce(current.matched_purchase_id, current.matched_sale_id),
             coalesce(current.matched_payment_id, current.matched_receipt_id, current.matched_refund_id)
           ) IS NOT DISTINCT FROM ROW(
             CASE WHEN latest.action = 'MATCHED' THEN latest.document_type END,
             CASE WHEN latest.action = 'MATCHED' THEN latest.order_id END,
             CASE WHEN latest.action = 'MATCHED' THEN latest.document_id END
           ) THEN 'CONSISTENT' ELSE 'DIVERGENT' END AS link_status
       FROM reconciliation_scope current
       LEFT JOIN LATERAL (
         SELECT event.id, event.action, event.document_type, event.order_id, event.document_id, event.occurred_at
         FROM erp_bank_statement_reconciliation_event event
         WHERE ($17::text IS NOT NULL OR ($20::boolean AND current.status = 'UNMATCHED')) AND event.statement_entry_id = current.id
         ORDER BY event.id DESC LIMIT 1
       ) latest ON true
     ), aged AS (
       SELECT audited.*, CASE WHEN pending_since <= statement_timestamp()
         THEN floor(extract(epoch FROM statement_timestamp() - pending_since) / 3600) END AS pending_hours
       FROM audited
     ), ledger_scope AS (
       SELECT target.*${includeLedger ? `, ledger_audit.status AS ledger_status,
         CASE WHEN cardinality(candidates.entries) = 1 THEN candidates.entries[1]->>'id' END AS ledger_entry_id` : ''}
       FROM aged target ${includeLedger ? ledgerAuditJoin : ''}
       WHERE $21::integer IS NULL OR pending_hours >= $21
     ), audit_filtered AS (
       SELECT * FROM ledger_scope WHERE ($17::text IS NULL OR $17 = 'ALL' OR link_status = $17)
         ${includeLedger ? "AND ($24::text = 'ALL' OR ledger_status = $24)" : ''}
     ), filtered AS (
       SELECT * FROM audit_filtered
       WHERE $23::text IS NULL OR ($23 = 'ALL' AND pending_origin IS NOT NULL) OR pending_origin = $23
     ), pending_origin_totals AS (
       SELECT pending_origin AS origin, currency, direction, count(*)::text AS count, sum(amount_minor)::text AS "amountMinor"
       FROM audit_filtered WHERE pending_origin IS NOT NULL GROUP BY pending_origin, currency, direction
     ), totals AS (
       SELECT currency, direction, status, count(*) AS count, sum(amount_minor) AS amount_minor
       FROM filtered GROUP BY currency, direction, status
     ), net AS (
       SELECT currency, sum(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE -amount_minor END)::text AS "netMinor"
       FROM totals GROUP BY currency
     ), account_movements AS (
       SELECT account_code AS "accountCode", currency, count(*)::text AS "entryCount",
         count(*) FILTER (WHERE status = 'UNMATCHED')::text AS "unmatchedCount",
         coalesce(sum(amount_minor) FILTER (WHERE direction = 'CREDIT'), 0)::text AS "creditMinor",
         coalesce(sum(amount_minor) FILTER (WHERE direction = 'DEBIT'), 0)::text AS "debitMinor",
         sum(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE -amount_minor END)::text AS "netMinor"
       FROM filtered WHERE $16::boolean GROUP BY account_code, currency
     ), page AS (
       SELECT * FROM filtered WHERE $9::date IS NULL OR date_distance > coalesce(abs($9 - $18::date), 0)
         OR (date_distance = coalesce(abs($9 - $18::date), 0) AND (posted_on, id) < ($9, $10::uuid))
       ORDER BY date_distance, posted_on DESC, id DESC LIMIT $8
     )
     SELECT coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY date_distance, posted_on DESC, id DESC) FROM page), '[]') AS entries,
       coalesce((SELECT jsonb_agg(jsonb_build_object('currency', currency, 'direction', direction, 'status', status,
         'count', count::text, 'amountMinor', amount_minor::text) ORDER BY currency, direction, status) FROM totals), '[]') AS summary,
       coalesce((SELECT jsonb_agg(to_jsonb(net) ORDER BY currency) FROM net), '[]') AS "netByCurrency",
       coalesce((SELECT jsonb_agg(to_jsonb(account_movements) ORDER BY "accountCode", currency)
         FROM account_movements), '[]') AS "movementsByAccount",
       CASE WHEN $23::text IS NOT NULL THEN coalesce((SELECT jsonb_agg(to_jsonb(pending_origin_totals)
         ORDER BY currency, direction, origin) FROM pending_origin_totals), '[]') END AS "pendingOriginSummary",
       CASE WHEN $17::text IS NOT NULL THEN (SELECT jsonb_build_object(
         'consistent', count(*) FILTER (WHERE link_status = 'CONSISTENT')::text,
         'divergent', count(*) FILTER (WHERE link_status = 'DIVERGENT')::text,
         'noHistory', count(*) FILTER (WHERE link_status = 'NO_HISTORY')::text
       ) FROM ledger_scope
       WHERE ($23::text IS NULL OR ($23 = 'ALL' AND pending_origin IS NOT NULL) OR pending_origin = $23)
         ${includeLedger ? "AND ($24::text = 'ALL' OR ledger_status = $24)" : ''}) END AS "linkAuditSummary"
       ${includeLedger ? `, (SELECT jsonb_build_object(
         'consistent', count(*) FILTER (WHERE ledger_status = 'CONSISTENT')::text,
         'divergent', count(*) FILTER (WHERE ledger_status = 'DIVERGENT')::text,
         'missingEntry', count(*) FILTER (WHERE ledger_status = 'MISSING_ENTRY')::text,
         'ambiguous', count(*) FILTER (WHERE ledger_status = 'AMBIGUOUS')::text,
         'unmatched', count(*) FILTER (WHERE ledger_status = 'UNMATCHED')::text
       ) FROM ledger_scope WHERE ($17::text IS NULL OR $17 = 'ALL' OR link_status = $17)
         AND ($23::text IS NULL OR ($23 = 'ALL' AND pending_origin IS NOT NULL) OR pending_origin = $23)) AS "ledgerAuditSummary"` : ''}`,
    [actor.companyId, actor.branchId, accountCode ?? null, term, status ?? null, from ?? null, to ?? null,
      pageSize + 1, cursorDate, cursorId, currency ?? null, direction ?? null, amountMinor ?? null, matchedOrderId ?? null,
      matchedDocumentType ?? null, accountTotals === '1', linkStatus ?? null, nearDate ?? null, maxDays ?? null,
      includePendingAge, minimumHours ?? null, datePosition ?? null, pendingOrigin ?? null, ...(includeLedger ? [ledgerStatus] : [])],
  );
  const page = entries.slice(0, pageSize);
  const truncated = entries.length > pageSize;
  const last = page.at(-1);
  return {
    filters: { accountCode: accountCode ?? null, reference: term, status: status ?? null,
      ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
      ...(currency === undefined ? {} : { currency }), ...(direction === undefined ? {} : { direction }),
      ...(amountMinor === undefined ? {} : { amountMinor }),
      ...(matchedOrderId === undefined ? {} : { matchedOrderId: matchedOrderId.toLowerCase() }),
      ...(matchedDocumentType === undefined ? {} : { matchedDocumentType }),
      ...(accountTotals === undefined ? {} : { accountTotals }),
      ...(linkStatus === undefined ? {} : { linkStatus }),
      ...(includeLedger ? { ledgerStatus } : {}),
      ...(nearDate === undefined ? {} : { nearDate }), ...(maxDays === undefined ? {} : { maxDays: Number(maxDays) }),
      ...(datePosition === undefined ? {} : { datePosition }),
      ...(pendingAge === undefined ? {} : { pendingAge }),
      ...(pendingOrigin === undefined ? {} : { pendingOrigin }),
      ...(minimumHours === undefined ? {} : { minimumPendingHours: minimumHours }),
      ...(cursor === undefined ? {} : { cursor: `${cursorDate}:${cursorId}` }), ...(limit === undefined ? {} : { limit: pageSize }) },
    report: {
      entries: page.map(entry => {
        const row = expose(entry);
        return { ...row, importedAt: new Date(row.importedAt), matchedAt: row.matchedAt === null ? null : new Date(row.matchedAt),
          ...(nearDate === undefined ? {} : { daysFromReference: entry.days_from_reference }),
          ...(includePendingAge ? { pendingSince: entry.pending_since === null ? null : new Date(entry.pending_since).toISOString(),
            pendingHours: entry.pending_hours === null ? null : String(entry.pending_hours) } : {}),
          ...(pendingOrigin === undefined ? {} : { pendingOrigin: entry.pending_origin }),
          ...(includeLedger ? { ledgerAudit: { status: entry.ledger_status, entryId: entry.ledger_entry_id } } : {}),
          ...(linkStatus === undefined ? {} : { linkAudit: { status: entry.link_status, latestEventId: entry.latest_event_id } }) };
      }),
      summary,
      netByCurrency,
      ...(accountTotals === '1' ? { movementsByAccount } : {}),
      ...(linkStatus === undefined ? {} : { linkAuditSummary }),
      ...(includeLedger ? { ledgerAuditSummary } : {}),
      ...(pendingOrigin === undefined ? {} : { pendingOriginSummary }),
      truncated,
      nextCursor: truncated ? `${last.posted_text}:${last.id}` : null,
    },
  };
}

export async function readBankStatementRegistry(db, actor, filters) {
  const { report } = await statementRegistry(db, actor, filters);
  return report;
}

export async function exportBankStatementRegistry(db, actor, filters) {
  const result = await statementRegistry(db, actor, filters);
  return { schemaVersion: 1, filters: result.filters, ...result.report };
}

function isSignedMinor(value) {
  return typeof value === 'string' && /^(?:0|-?[1-9][0-9]{0,37})$/.test(value) && value === value.trim();
}

export async function readBankStatementBalance(db, actor, {
  accountCode, currency, from, to, openingMinor, declaredClosingMinor, daily, asOf,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  const account = code(accountCode);
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
    || !isBusinessDate(from) || !isBusinessDate(to) || from > to) {
    fail(400, 'Informe a moeda e um intervalo válido de datas do extrato.', 'INVALID_BANK_STATEMENT_BALANCE_FILTER');
  }
  if (!isSignedMinor(openingMinor) || !isSignedMinor(declaredClosingMinor)) {
    fail(400, 'Informe os saldos inicial e final como inteiros em unidades monetárias mínimas.', 'INVALID_BANK_STATEMENT_BALANCE_AMOUNT');
  }
  if (daily !== undefined && (daily !== '1' || Date.parse(to) - Date.parse(from) >= 366 * 86_400_000)) {
    fail(400, 'Use daily=1 com um período de até 366 dias para a evolução do saldo.', 'INVALID_BANK_STATEMENT_BALANCE_DAILY');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_BANK_STATEMENT_BALANCE_CUTOFF');
  }
  const statementRows = asOf === undefined
    ? `SELECT posted_on, amount_minor, direction, matched_purchase_id IS NULL AND matched_sale_id IS NULL AS unmatched
      FROM erp_bank_statement_entry
      WHERE company_id = $1 AND branch_id = $2 AND account_id = (SELECT id FROM account)
        AND currency = $4 AND posted_on BETWEEN $5::date AND $6::date`
    : `SELECT entry.posted_on, entry.amount_minor, entry.direction,
        NOT coalesce(last_event.action = 'MATCHED', entry.matched_at < cutoff.ends_at, entry.sale_matched_at < cutoff.ends_at, false) AS unmatched
      FROM erp_bank_statement_entry entry
      CROSS JOIN (SELECT (($8::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at) cutoff
      LEFT JOIN LATERAL (
        SELECT event.action FROM erp_bank_statement_reconciliation_event event
        WHERE event.statement_entry_id = entry.id AND event.occurred_at < cutoff.ends_at
        ORDER BY event.id DESC LIMIT 1
      ) last_event ON true
      WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.account_id = (SELECT id FROM account)
        AND entry.currency = $4 AND entry.posted_on BETWEEN $5::date AND $6::date AND entry.imported_at < cutoff.ends_at`;
  const { rows: [row] } = await db.query(`
    WITH account AS (
      SELECT id FROM erp_bank_statement_account WHERE company_id = $1 AND branch_id = $2 AND code = $3
    ), totals AS (
      SELECT ${daily ? 'posted_on' : 'NULL::date AS posted_on'}, count(*)::text AS "entryCount",
        coalesce(sum(amount_minor) FILTER (WHERE direction = 'CREDIT'), 0)::text AS "creditMinor",
        coalesce(sum(amount_minor) FILTER (WHERE direction = 'DEBIT'), 0)::text AS "debitMinor",
        count(*) FILTER (WHERE unmatched)::text AS "unmatchedCount",
        coalesce(sum(amount_minor) FILTER (WHERE unmatched AND direction = 'CREDIT'), 0)::text AS "unmatchedCreditMinor",
        coalesce(sum(amount_minor) FILTER (WHERE unmatched AND direction = 'DEBIT'), 0)::text AS "unmatchedDebitMinor"
      FROM (${statementRows}) entries
      ${daily ? 'GROUP BY GROUPING SETS ((), (posted_on))' : ''}
    )
    SELECT totals.*, CASE WHEN $7::boolean THEN coalesce((
      SELECT jsonb_agg((to_jsonb(day) - 'posted_on') || jsonb_build_object('postedOn', to_char(day.posted_on, 'YYYY-MM-DD'))
        ORDER BY day.posted_on) FROM totals day WHERE day.posted_on IS NOT NULL
    ), '[]'::jsonb) END AS "dailyTotals"
    FROM totals WHERE posted_on IS NULL AND EXISTS (SELECT 1 FROM account)`,
  [actor.companyId, actor.branchId, account, currency, from, to, daily === '1', ...(asOf === undefined ? [] : [asOf])]);
  if (!row) fail(404, 'Conta de extrato não encontrada nesta filial.', 'BANK_STATEMENT_ACCOUNT_NOT_FOUND');
  const { posted_on, dailyTotals, ...totals } = row;
  const net = BigInt(totals.creditMinor) - BigInt(totals.debitMinor);
  const calculated = BigInt(openingMinor) + net;
  const difference = calculated - BigInt(declaredClosingMinor);
  const status = totals.entryCount === '0' ? 'NO_ENTRIES' : difference === 0n ? 'CONSISTENT' : 'DIVERGENT';
  let running = BigInt(openingMinor);
  const dailyBalances = dailyTotals?.map(day => {
    const opening = running;
    const change = BigInt(day.creditMinor) - BigInt(day.debitMinor);
    running += change;
    return { ...day, openingMinor: String(opening), netMinor: String(change), closingMinor: String(running) };
  });
  return { schemaVersion: 1, accountCode: account, currency, from, to, status,
    openingMinor, declaredClosingMinor, calculatedClosingMinor: String(calculated),
    differenceMinor: String(difference), netMinor: String(net), ...totals,
    ...(asOf === undefined ? {} : { asOf }),
    ...(dailyBalances ? { dailyBalances } : {}) };
}

export async function compareBankStatementClosingBalances(db, actor, { checkpoints, ...filters } = {}) {
  authorize(actor, ['treasury', 'controller']);
  if (!Array.isArray(checkpoints) || checkpoints.length < 1 || checkpoints.length > 366) {
    fail(400, 'Informe de 1 a 366 saldos por data para conferir.', 'INVALID_BANK_STATEMENT_CHECKPOINTS');
  }
  const declaredByDate = new Map();
  for (const point of checkpoints) {
    if (!point || typeof point !== 'object' || Array.isArray(point)
      || !isBusinessDate(point.date) || point.date < filters.from || point.date > filters.to
      || !isSignedMinor(point.closingMinor) || declaredByDate.has(point.date)) {
      fail(400, 'Informe saldos inteiros para datas distintas dentro do período.', 'INVALID_BANK_STATEMENT_CHECKPOINTS');
    }
    const { closingMinor, creditMinor, debitMinor } = point;
    if ((creditMinor !== undefined || debitMinor !== undefined)
      && [creditMinor, debitMinor].some(value => !isSignedMinor(value) || value.startsWith('-'))) {
      fail(400, 'Informe créditos e débitos juntos, como totais inteiros não negativos.',
        'INVALID_BANK_STATEMENT_CHECKPOINT_MOVEMENTS');
    }
    declaredByDate.set(point.date, { closingMinor, creditMinor, debitMinor });
  }
  const lastDeclared = declaredByDate.get(filters.to)?.closingMinor;
  if (lastDeclared !== undefined && lastDeclared !== filters.declaredClosingMinor) {
    fail(400, 'O saldo declarado para a última data deve conferir com o saldo final informado.', 'BANK_STATEMENT_CHECKPOINT_CLOSING_CONFLICT');
  }
  const report = await readBankStatementBalance(db, actor, { ...filters, daily: '1' });
  let dayIndex = 0;
  let calculated = report.openingMinor;
  let divergent = 0;
  let comparedMovements = 0;
  let divergentMovements = 0;
  const comparisons = [...declaredByDate.keys()].sort().map(date => {
    while (dayIndex < report.dailyBalances.length && report.dailyBalances[dayIndex].postedOn <= date) {
      calculated = report.dailyBalances[dayIndex].closingMinor;
      dayIndex++;
    }
    const lastDay = report.dailyBalances[dayIndex - 1];
    const day = lastDay?.postedOn === date ? lastDay : null;
    const entryCount = day?.entryCount ?? '0';
    const { closingMinor: declaredClosingMinor, creditMinor, debitMinor } = declaredByDate.get(date);
    const difference = BigInt(calculated) - BigInt(declaredClosingMinor);
    if (difference !== 0n) divergent++;
    let movements;
    if (creditMinor !== undefined) {
      const calculatedCreditMinor = day?.creditMinor ?? '0';
      const calculatedDebitMinor = day?.debitMinor ?? '0';
      const creditDifference = BigInt(calculatedCreditMinor) - BigInt(creditMinor);
      const debitDifference = BigInt(calculatedDebitMinor) - BigInt(debitMinor);
      const matches = creditDifference === 0n && debitDifference === 0n;
      comparedMovements++;
      if (!matches) divergentMovements++;
      movements = { status: matches ? 'CONSISTENT' : 'DIVERGENT',
        declaredCreditMinor: creditMinor, calculatedCreditMinor, creditDifferenceMinor: String(creditDifference),
        declaredDebitMinor: debitMinor, calculatedDebitMinor, debitDifferenceMinor: String(debitDifference) };
    }
    return { date, entryCount, declaredClosingMinor, calculatedClosingMinor: calculated, differenceMinor: String(difference),
      status: difference === 0n ? 'CONSISTENT' : 'DIVERGENT', ...(movements ? { movements } : {}) };
  });
  return { ...report, checkpointSummary: { compared: comparisons.length, consistent: comparisons.length - divergent, divergent },
    ...(comparedMovements ? { movementSummary: {
      compared: comparedMovements, consistent: comparedMovements - divergentMovements, divergent: divergentMovements,
    } } : {}), checkpoints: comparisons };
}

export async function listBankStatementEntries(db, actor, filters) {
  const { entries } = await readBankStatementRegistry(db, actor, filters);
  return entries;
}

const evidenceColumns = `evidence.id, evidence.source_reference AS "sourceReference", evidence.created_by AS "createdBy",
  evidence.created_at AS "createdAt", evidence.report->>'accountCode' AS "accountCode",
  evidence.report->>'currency' AS currency, evidence.report->>'from' AS "from", evidence.report->>'to' AS "to",
  review.decision, review.reason AS "reviewReason", review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt"`;
const evidenceJoin = `FROM erp_bank_balance_evidence evidence
  LEFT JOIN erp_bank_balance_evidence_review review ON review.evidence_id = evidence.id`;
const evidenceScope = 'WHERE evidence.company_id = $1 AND evidence.branch_id = $2';
const evidenceCutoff = parameter => `SELECT ((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at`;

function validateEvidenceCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_BANK_BALANCE_EVIDENCE_CUTOFF');
  }
}

export async function getBankBalanceEvidence(db, actor, id, { asOf } = {}) {
  authorize(actor, ['treasury', 'controller']);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) {
    fail(404, 'Evidência bancária não encontrada.', 'BANK_BALANCE_EVIDENCE_NOT_FOUND');
  }
  validateEvidenceCutoff(asOf);
  const { rows: [evidence] } = await db.query(`WITH cutoff AS (${evidenceCutoff('$4')})
    SELECT ${evidenceColumns}, evidence.report ${evidenceJoin}
    AND ($4::date IS NULL OR review.reviewed_at < (SELECT ends_at FROM cutoff))
    ${evidenceScope} AND evidence.id = $3
    AND ($4::date IS NULL OR evidence.created_at < (SELECT ends_at FROM cutoff))`, [actor.companyId, actor.branchId, id, asOf ?? null]);
  if (!evidence) fail(404, 'Evidência bancária não encontrada.', 'BANK_BALANCE_EVIDENCE_NOT_FOUND');
  return asOf === undefined ? evidence : { ...evidence, asOf };
}

export async function listBankBalanceEvidence(db, actor, {
  cursor, accountCode, currency, recordedFrom, recordedTo, asOf, reviewStatus, reviewedFrom, reviewedTo, minReviewHours, limit, validity,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  const scope = [actor.companyId, actor.branchId];
  if (accountCode !== undefined) code(accountCode);
  if ((currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)))
    || (recordedFrom !== undefined && !isBusinessDate(recordedFrom)) || (recordedTo !== undefined && !isBusinessDate(recordedTo))
    || (recordedFrom && recordedTo && recordedFrom > recordedTo)
    || (reviewStatus !== undefined && !['ALL', 'PENDING', 'APPROVED', 'REJECTED'].includes(reviewStatus))) {
    fail(400, 'Informe moeda, datas de registro e situação do parecer válidas.', 'INVALID_BANK_BALANCE_EVIDENCE_FILTER');
  }
  if (validity !== undefined && validity !== '1') {
    fail(400, 'Use validity=1 para conferir a vigência dos pareceres aprovados.', 'INVALID_BANK_BALANCE_EVIDENCE_VALIDITY');
  }
  validateEvidenceCutoff(asOf);
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe datas inclusivas válidas para o parecer em UTC.', 'INVALID_BANK_BALANCE_EVIDENCE_REVIEW_WINDOW');
  }
  const minimumHours = typeof minReviewHours === 'string' && /^(0|[1-9]\d{0,4})$/.test(minReviewHours)
    ? Number(minReviewHours) : minReviewHours;
  if (minimumHours !== undefined && (!Number.isInteger(minimumHours) || minimumHours < 0 || minimumHours > 87600)) {
    fail(400, 'Informe um mínimo entre zero e 87600 horas completas de revisão.', 'INVALID_BANK_BALANCE_EVIDENCE_REVIEW_HOURS');
  }
  const includeReviewHours = reviewedFrom !== undefined || reviewedTo !== undefined || minimumHours !== undefined;
  const maxSize = validity ? 10 : 100;
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? (validity ? 10 : 50);
  if (!Number.isInteger(size) || size < 1 || size > maxSize) {
    fail(400, `Informe um limite entre 1 e ${maxSize} evidências.`, 'INVALID_BANK_BALANCE_EVIDENCE_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as evidências bancárias.', 'INVALID_BANK_BALANCE_EVIDENCE_CURSOR');
  }
  const filters = Object.fromEntries(Object.entries({ accountCode, currency, recordedFrom, recordedTo, asOf, reviewStatus, validity,
    reviewedFrom, reviewedTo, minReviewHours: minimumHours,
    limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined));
  const includeSummary = Object.keys(filters).length > 0;
  const { rows } = await db.query(`WITH cutoff AS (${evidenceCutoff('$12')}), eligible AS (
      SELECT ${evidenceColumns}, timing.hours::text AS "reviewHours" ${evidenceJoin}
        AND ($12::date IS NULL OR review.reviewed_at < (SELECT ends_at FROM cutoff))
      CROSS JOIN LATERAL (SELECT CASE WHEN $16::boolean AND review.reviewed_at >= evidence.created_at
        THEN floor(extract(epoch FROM (review.reviewed_at - evidence.created_at)) / 3600)::bigint END AS hours) timing
      ${evidenceScope}
      AND ($12::date IS NULL OR evidence.created_at < (SELECT ends_at FROM cutoff))
      AND ($4::text IS NULL OR evidence.report->>'accountCode' = $4)
      AND ($5::text IS NULL OR evidence.report->>'currency' = $5)
      AND ($6::date IS NULL OR evidence.created_at >= ($6::date::timestamp AT TIME ZONE 'UTC'))
      AND ($7::date IS NULL OR evidence.created_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND ($13::date IS NULL OR review.reviewed_at >= ($13::date::timestamp AT TIME ZONE 'UTC'))
      AND ($14::date IS NULL OR review.reviewed_at < (($14::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND ($15::integer IS NULL OR timing.hours >= $15)
    ), filtered AS (
      SELECT * FROM eligible WHERE $8::text IS NULL OR $8 = 'ALL'
        OR CASE decision WHEN 'approve' THEN 'APPROVED' WHEN 'reject' THEN 'REJECTED' ELSE 'PENDING' END = $8
    ), anchor AS (
      SELECT "createdAt", id FROM filtered WHERE id = $3
    ), page AS (
      SELECT * FROM filtered
      WHERE ($3::uuid IS NULL OR ("createdAt", id) < (SELECT "createdAt", id FROM anchor))
      ORDER BY "createdAt" DESC, id DESC LIMIT $9
    )
    SELECT page.*, ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
      CASE WHEN $10::boolean THEN (SELECT jsonb_build_object(
        'pending', count(*) FILTER (WHERE decision IS NULL)::text,
        'approved', count(*) FILTER (WHERE decision = 'approve')::text,
        'rejected', count(*) FILTER (WHERE decision = 'reject')::text) FROM eligible) END AS "reviewSummary",
      CASE WHEN $11::boolean AND page.decision = 'approve' THEN (
        SELECT report FROM erp_bank_balance_evidence
        WHERE company_id = $1 AND branch_id = $2 AND id = page.id
      ) END AS "frozenReport"
    FROM (SELECT 1) AS scope LEFT JOIN page ON true ORDER BY "createdAt" DESC, id DESC`,
  [...scope, cursor ?? null, accountCode ?? null, currency ?? null, recordedFrom ?? null, recordedTo ?? null, reviewStatus ?? null,
    size + 1, includeSummary, validity === '1', asOf ?? null, reviewedFrom ?? null, reviewedTo ?? null, minimumHours ?? null, includeReviewHours]);
  if (!rows[0].cursorFound) fail(404, 'Evidência bancária não encontrada.', 'BANK_BALANCE_EVIDENCE_NOT_FOUND');
  const { filteredCount, reviewSummary } = rows[0];
  const evidence = [];
  const validitySummary = { current: 0, outdated: 0 };
  for (const { cursorFound, filteredCount, reviewSummary, frozenReport, reviewHours, ...row } of rows.slice(0, size)) {
    if (!row.id) break;
    const item = { ...row, ...(includeReviewHours ? { reviewHours } : {}) };
    if (frozenReport) {
      const comparison = await compareRecordedBankBalance(db, actor, frozenReport);
      validitySummary[comparison.status === 'CURRENT' ? 'current' : 'outdated']++;
      evidence.push({ ...item, validity: comparison.status });
    } else evidence.push(item);
  }
  return { schemaVersion: 1, evidence, nextCursor: rows.length > size ? evidence.at(-1).id : null,
    ...(validity ? { validitySummary } : {}),
    ...(includeSummary ? { filters: { ...filters, ...(cursor ? { cursor: cursor.toLowerCase() } : {}) }, filteredCount, reviewSummary } : {}) };
}

export async function createBankBalanceEvidence(client, actor, { sourceReference, ...selection } = {}) {
  authorize(actor, ['treasury']);
  if (selection.asOf !== undefined) {
    fail(400, 'Registre a evidência com a conferência atual do extrato.', 'BANK_BALANCE_EVIDENCE_HISTORICAL');
  }
  const reference = label(sourceReference, 'a referência do extrato de origem', 160);
  const report = await compareBankStatementClosingBalances(client, actor, selection);
  const id = randomUUID();
  await client.query(`INSERT INTO erp_bank_balance_evidence (id, company_id, branch_id, source_reference, report, created_by)
    VALUES ($1,$2,$3,$4,$5,$6)`, [id, actor.companyId, actor.branchId, reference, report, actor.id]);
  return getBankBalanceEvidence(client, actor, id);
}

function balanceEvidenceAssessment(report) {
  const datesCovered = new Set(report.checkpoints.filter(row => row.movements).map(row => row.date));
  const missingMovementDates = report.dailyBalances.map(row => row.postedOn).filter(date => !datesCovered.has(date));
  return {
    ready: report.status === 'CONSISTENT' && report.checkpointSummary.divergent === 0 && report.movementSummary?.divergent === 0
      && missingMovementDates.length === 0,
    closingStatus: report.status,
    missingMovementDates,
    divergentClosingDates: report.checkpoints.filter(row => row.status === 'DIVERGENT').map(row => row.date),
    divergentMovementDates: report.checkpoints.filter(row => row.movements?.status === 'DIVERGENT').map(row => row.date),
  };
}

function balanceEvidenceApprovalBlocker(recordedReady, movementsChanged, currentReady) {
  if (!recordedReady) return 'BANK_BALANCE_EVIDENCE_NOT_READY';
  if (movementsChanged || !currentReady) return 'BANK_BALANCE_EVIDENCE_OUTDATED';
  return null;
}

async function compareRecordedBankBalance(client, actor, report, includeApprovalDetail = false) {
  const { accountCode, currency, from, to, openingMinor, declaredClosingMinor, checkpoints } = report;
  const current = await compareBankStatementClosingBalances(client, actor, { accountCode, currency, from, to, openingMinor,
    declaredClosingMinor, checkpoints: checkpoints.map(({ date, declaredClosingMinor: closingMinor, movements }) => ({
      date, closingMinor, ...(movements ? { creditMinor: movements.declaredCreditMinor, debitMinor: movements.declaredDebitMinor } : {}),
    })),
  });
  const recordedByDate = new Map(report.dailyBalances.map(row => [row.postedOn, row]));
  const currentByDate = new Map(current.dailyBalances.map(row => [row.postedOn, row]));
  const changes = [];
  const dates = [...new Set([...recordedByDate.keys(), ...currentByDate.keys()])].sort();
  for (const date of dates) {
    const recorded = recordedByDate.get(date) ?? null;
    const live = currentByDate.get(date) ?? null;
    const movementsChanged = ['entryCount', 'creditMinor', 'debitMinor']
      .some(field => (recorded?.[field] ?? '0') !== (live?.[field] ?? '0'));
    const reconciliationChanged = ['unmatchedCount', 'unmatchedCreditMinor', 'unmatchedDebitMinor']
      .some(field => (recorded?.[field] ?? '0') !== (live?.[field] ?? '0'));
    if (movementsChanged || reconciliationChanged) changes.push({ date, movementsChanged, reconciliationChanged, recorded, current: live });
  }
  const movementsChanged = changes.some(row => row.movementsChanged);
  const recorded = balanceEvidenceAssessment(report);
  const live = balanceEvidenceAssessment(current);
  return { status: movementsChanged ? 'OUTDATED' : 'CURRENT', changes,
    recordedClosingMinor: report.calculatedClosingMinor, currentClosingMinor: current.calculatedClosingMinor,
    recordedReady: recorded.ready, currentReady: live.ready,
    ...(includeApprovalDetail ? { approvalDetail: { recorded, current: live,
      evidenceBlocker: balanceEvidenceApprovalBlocker(recorded.ready, movementsChanged, live.ready) } } : {}) };
}

function balanceEvidenceReviewBlocker(actor, evidence) {
  if (actor.role !== 'controller') return 'BANK_STATEMENT_ACCESS_DENIED';
  if (evidence.createdBy === actor.id) return 'BANK_BALANCE_EVIDENCE_SEGREGATION';
  return evidence.decision ? 'BANK_BALANCE_EVIDENCE_REVIEWED' : null;
}

export async function compareBankBalanceEvidence(client, actor, id, { approvalDetail, reviewActions } = {}) {
  const evidence = await getBankBalanceEvidence(client, actor, id);
  if (approvalDetail !== undefined && approvalDetail !== '1') {
    fail(400, 'Use approvalDetail=1 para consultar os critérios da evidência de saldo.', 'INVALID_BANK_BALANCE_EVIDENCE_APPROVAL_DETAIL');
  }
  if (reviewActions !== undefined && reviewActions !== '1') {
    fail(400, 'Use reviewActions=1 para consultar as decisões disponíveis.', 'INVALID_BANK_BALANCE_EVIDENCE_REVIEW_ACTIONS');
  }
  const comparison = await compareRecordedBankBalance(client, actor, evidence.report, approvalDetail === '1');
  const report = { schemaVersion: 1, evidenceId: evidence.id, accountCode: evidence.accountCode, currency: evidence.currency,
    from: evidence.from, to: evidence.to, ...comparison };
  if (reviewActions === undefined) return report;
  const blocker = balanceEvidenceReviewBlocker(actor, evidence);
  const approvalBlocker = blocker ?? balanceEvidenceApprovalBlocker(comparison.recordedReady, comparison.status === 'OUTDATED', comparison.currentReady);
  return { ...report, reviewActions: {
    approve: { allowed: approvalBlocker === null, blocker: approvalBlocker },
    reject: { allowed: blocker === null, blocker },
  } };
}

export async function reviewBankBalanceEvidence(client, actor, id, { decision, reason } = {}) {
  authorize(actor, ['controller']);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'INVALID_BANK_BALANCE_EVIDENCE_DECISION');
  const justification = label(reason, 'a justificativa', 400);
  const evidence = await getBankBalanceEvidence(client, actor, id);
  const blocker = balanceEvidenceReviewBlocker(actor, evidence);
  if (blocker === 'BANK_BALANCE_EVIDENCE_SEGREGATION') fail(403, 'A evidência exige outro responsável pela revisão.', blocker);
  if (blocker === 'BANK_BALANCE_EVIDENCE_REVIEWED') fail(409, 'A evidência já recebeu um parecer.', blocker);
  if (decision === 'approve') {
    if (!balanceEvidenceAssessment(evidence.report).ready) {
      fail(409, 'A aprovação exige saldos consistentes e créditos e débitos conferidos para todos os dias com lançamentos.',
        'BANK_BALANCE_EVIDENCE_NOT_READY');
    }
    const comparison = await compareRecordedBankBalance(client, actor, evidence.report);
    if (balanceEvidenceApprovalBlocker(comparison.recordedReady, comparison.status === 'OUTDATED', comparison.currentReady)) {
      fail(409, 'Os lançamentos do período mudaram desde o registro da evidência.', 'BANK_BALANCE_EVIDENCE_OUTDATED');
    }
  }
  const { rowCount } = await client.query(`INSERT INTO erp_bank_balance_evidence_review (evidence_id, decision, reason, reviewed_by)
    VALUES ($1,$2,$3,$4) ON CONFLICT (evidence_id) DO NOTHING`, [id, decision, justification, actor.id]);
  if (!rowCount) fail(409, 'A evidência já recebeu um parecer.', 'BANK_BALANCE_EVIDENCE_REVIEWED');
  return getBankBalanceEvidence(client, actor, id);
}

export async function listBankReconciliationEvents(db, actor, {
  eventFrom, eventTo, accountCode, action, currency, direction, minimumUnmatches, statementEntryId, documentType, orderId,
  documentId, reference, cursor, limit = 50, firstMatchTiming, minimumFirstMatchMinutes, minAmountMinor, maxAmountMinor,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  if (accountCode !== undefined) code(accountCode);
  if (firstMatchTiming !== undefined && firstMatchTiming !== '1') {
    fail(400, 'Use firstMatchTiming=1 para consultar o prazo até a primeira conciliação.', 'INVALID_BANK_EVENT_FIRST_MATCH_TIMING');
  }
  const minimumMinutes = typeof minimumFirstMatchMinutes === 'string'
    && /^(0|[1-9][0-9]{0,6})$/.test(minimumFirstMatchMinutes) ? Number(minimumFirstMatchMinutes) : minimumFirstMatchMinutes;
  if (minimumMinutes !== undefined && (!Number.isInteger(minimumMinutes) || minimumMinutes < 0 || minimumMinutes > 5256000)) {
    fail(400, 'Informe um mínimo de 0 a 5256000 minutos até a primeira conciliação.', 'INVALID_BANK_EVENT_FIRST_MATCH_MINIMUM');
  }
  const includeTiming = firstMatchTiming === '1' || minimumMinutes !== undefined;
  if ((eventFrom !== undefined && !isBusinessDate(eventFrom)) || (eventTo !== undefined && !isBusinessDate(eventTo))
    || (eventFrom && eventTo && eventFrom > eventTo)
    || (action !== undefined && !['MATCHED', 'UNMATCHED'].includes(action))
    || (direction !== undefined && !['DEBIT', 'CREDIT'].includes(direction))
    || (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)))) {
    fail(400, 'Informe datas, moeda, direção e ação válidas.', 'INVALID_BANK_EVENT_FILTER');
  }
  const hasAmountRange = minAmountMinor !== undefined || maxAmountMinor !== undefined;
  const validAmount = value => value === undefined
    || (typeof value === 'string' && value === value.trim() && /^(?:0|[1-9]\d{0,18})$/.test(value));
  if ((hasAmountRange && currency === undefined) || !validAmount(minAmountMinor) || !validAmount(maxAmountMinor)
    || (minAmountMinor !== undefined && maxAmountMinor !== undefined && BigInt(minAmountMinor) > BigInt(maxAmountMinor))) {
    fail(400, 'Informe uma moeda e limites inteiros em ordem crescente para o valor da linha.', 'INVALID_BANK_EVENT_AMOUNT_RANGE');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor)
    || cursor.trim() !== cursor || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Informe um cursor válido para a trilha de conciliação.', 'INVALID_BANK_EVENT_CURSOR');
  }
  const pageSize = typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) && limit === limit.trim() ? Number(limit) : limit;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    fail(400, 'Informe o limite da página entre 1 e 100.', 'INVALID_BANK_EVENT_LIMIT');
  }
  const threshold = typeof minimumUnmatches === 'string' && minimumUnmatches === String(Number(minimumUnmatches))
    ? Number(minimumUnmatches) : minimumUnmatches;
  if (threshold !== undefined && (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000)) {
    fail(400, 'Informe um mínimo de 1 a 1000 desconciliações por linha.', 'INVALID_BANK_EVENT_MINIMUM_UNMATCHES');
  }
  if (statementEntryId !== undefined && (typeof statementEntryId !== 'string' || statementEntryId.length !== 36 || !uuid.test(statementEntryId))) {
    fail(400, 'Informe o UUID completo da linha do extrato.', 'INVALID_BANK_EVENT_STATEMENT_ENTRY');
  }
  if (documentType !== undefined && !['PURCHASE_PAYMENT', 'SALE_RECEIPT', 'SALE_REFUND'].includes(documentType)) {
    fail(400, 'Informe um tipo de documento válido para a trilha de conciliação.', 'INVALID_BANK_EVENT_DOCUMENT_TYPE');
  }
  if (orderId !== undefined && (typeof orderId !== 'string' || orderId.length !== 36 || !uuid.test(orderId))) {
    fail(400, 'Informe o UUID completo do pedido.', 'INVALID_BANK_EVENT_ORDER');
  }
  if (documentId !== undefined && (typeof documentId !== 'string' || !documentId.trim() || documentId.trim().length > 120
    || /[\u0000-\u001f\u007f]/.test(documentId))) {
    fail(400, 'Informe a referência completa do documento, com até 120 caracteres.', 'INVALID_BANK_EVENT_DOCUMENT_ID');
  }
  const selectedDocument = documentId?.trim();
  const referenceTerm = statementReferenceTerm(reference);
  const { rows: [report] } = await db.query(`
    WITH scoped_events AS (
      SELECT event.id, event.statement_entry_id, event.action, event.document_type, event.order_id, event.document_id,
        event.actor_id, event.occurred_at, entry.reference, entry.currency, entry.direction, entry.amount_minor,
        account.code AS account_code, entry.imported_at,
        count(*) FILTER (WHERE event.action = 'UNMATCHED') OVER (PARTITION BY event.statement_entry_id) AS entry_unmatched_count
      FROM erp_bank_statement_entry entry
      JOIN erp_bank_statement_account account ON account.id = entry.account_id
        AND account.company_id = entry.company_id AND account.branch_id = entry.branch_id
      JOIN erp_bank_statement_reconciliation_event event ON event.statement_entry_id = entry.id
      WHERE entry.company_id = $1 AND entry.branch_id = $2
        AND ($3::date IS NULL OR event.occurred_at >= ($3::date::timestamp AT TIME ZONE 'UTC'))
        AND ($4::date IS NULL OR event.occurred_at < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($5::text IS NULL OR account.code = $5)
        AND ($7::text IS NULL OR entry.currency = $7) AND ($8::text IS NULL OR entry.direction = $8)
        AND ($12::uuid IS NULL OR entry.id = $12)
        AND ($15::text IS NULL OR strpos(lower(entry.reference), lower($15)) > 0)
        AND ($19::numeric IS NULL OR entry.amount_minor >= $19)
        AND ($20::numeric IS NULL OR entry.amount_minor <= $20)
    ), filtered AS (
      SELECT * FROM scoped_events WHERE ($6::text IS NULL OR action = $6)
        AND ($11::integer IS NULL OR entry_unmatched_count >= $11)
        AND ($13::text IS NULL OR document_type = $13) AND ($14::uuid IS NULL OR order_id = $14)
        AND ($16::text IS NULL OR document_id = $16)
    ), first_match_flags AS (
      SELECT filtered.*, $17::boolean AND action = 'MATCHED' AND NOT EXISTS (
        SELECT 1 FROM erp_bank_statement_reconciliation_event prior
        WHERE prior.statement_entry_id = filtered.statement_entry_id AND prior.id < filtered.id AND prior.action = 'MATCHED'
      ) AS is_first_match
      FROM filtered
    ), timed AS (
      SELECT first_match_flags.*, CASE WHEN is_first_match AND occurred_at >= imported_at
        THEN floor(extract(epoch FROM occurred_at - imported_at) / 60) END AS elapsed_minutes
      FROM first_match_flags
    ), selected AS (
      SELECT * FROM timed WHERE $18::integer IS NULL OR elapsed_minutes >= $18
    ), groups AS (
      SELECT action, document_type AS "documentType", currency, count(*)::text AS "eventCount",
        count(DISTINCT statement_entry_id)::text AS "statementEntryCount", sum(amount_minor)::text AS "amountMinor"
      FROM selected GROUP BY action, document_type, currency
    ), direction_groups AS (
      SELECT currency, direction, count(DISTINCT statement_entry_id)::text AS "statementEntryCount",
        count(*) FILTER (WHERE action = 'MATCHED')::text AS "matchedEventCount",
        coalesce(sum(amount_minor) FILTER (WHERE action = 'MATCHED'), 0)::text AS "matchedAmountMinor",
        count(*) FILTER (WHERE action = 'UNMATCHED')::text AS "unmatchedEventCount",
        coalesce(sum(amount_minor) FILTER (WHERE action = 'UNMATCHED'), 0)::text AS "unmatchedAmountMinor"
      FROM selected GROUP BY currency, direction
    ), timing_groups AS (
      SELECT account_code AS "accountCode", currency, direction,
        count(elapsed_minutes)::text AS "measuredCount",
        count(*) FILTER (WHERE elapsed_minutes IS NULL)::text AS "invalidChronologyCount",
        min(elapsed_minutes)::text AS "minimumMinutes", max(elapsed_minutes)::text AS "maximumMinutes",
        floor(avg(elapsed_minutes))::text AS "averageMinutes"
      FROM selected WHERE is_first_match GROUP BY account_code, currency, direction
    ), page AS (
      SELECT * FROM selected WHERE ($9::bigint IS NULL OR id < $9) ORDER BY id DESC LIMIT $10
    )
    SELECT ARRAY(SELECT to_jsonb(groups) FROM groups ORDER BY action, "documentType", currency) AS summary,
      ARRAY(SELECT to_jsonb(direction_groups) FROM direction_groups ORDER BY currency, direction) AS "activityByDirection",
      ARRAY(SELECT to_jsonb(timing_groups) FROM timing_groups ORDER BY "accountCode", currency, direction) AS "firstMatchTiming",
      ARRAY(SELECT jsonb_build_object('id', id::text, 'action', action, 'documentType', document_type,
        'orderId', order_id, 'documentId', document_id, 'actorId', actor_id, 'occurredAt', occurred_at,
        'statementEntryId', statement_entry_id, 'accountCode', account_code, 'reference', reference,
        'currency', currency, 'direction', direction, 'amountMinor', amount_minor::text,
        'entryUnmatchedEventCount', entry_unmatched_count::text)
        || CASE WHEN $17::boolean THEN jsonb_build_object('isFirstMatch', is_first_match, 'firstMatchMinutes', elapsed_minutes::text)
          ELSE '{}'::jsonb END FROM page ORDER BY id DESC) AS events`,
  [actor.companyId, actor.branchId, eventFrom ?? null, eventTo ?? null, accountCode ?? null, action ?? null,
    currency ?? null, direction ?? null, cursor ?? null, pageSize + 1, threshold ?? null, statementEntryId ?? null,
    documentType ?? null, orderId ?? null, referenceTerm, selectedDocument ?? null, includeTiming, minimumMinutes ?? null,
    minAmountMinor ?? null, maxAmountMinor ?? null]);
  const events = report.events.slice(0, pageSize).map(event => ({ ...event, occurredAt: new Date(event.occurredAt).toISOString() }));
  const truncated = report.events.length > pageSize;
  return { schemaVersion: 1, filters: { eventFrom: eventFrom ?? null, eventTo: eventTo ?? null, accountCode: accountCode ?? null,
    action: action ?? null, currency: currency ?? null, ...(direction === undefined ? {} : { direction }),
    ...(threshold === undefined ? {} : { minimumUnmatches: threshold }),
    ...(statementEntryId === undefined ? {} : { statementEntryId: statementEntryId.toLowerCase() }),
    ...(documentType === undefined ? {} : { documentType }), ...(orderId === undefined ? {} : { orderId: orderId.toLowerCase() }),
    ...(selectedDocument === undefined ? {} : { documentId: selectedDocument }), ...(referenceTerm ? { reference: referenceTerm } : {}),
    ...(firstMatchTiming === undefined ? {} : { firstMatchTiming }),
    ...(minimumMinutes === undefined ? {} : { minimumFirstMatchMinutes: minimumMinutes }),
    ...(minAmountMinor === undefined ? {} : { minAmountMinor }), ...(maxAmountMinor === undefined ? {} : { maxAmountMinor }),
    cursor: cursor ?? null, limit: pageSize },
  summary: report.summary, activityByDirection: report.activityByDirection, events, truncated,
  ...(includeTiming ? { firstMatchTiming: report.firstMatchTiming } : {}),
  nextCursor: truncated ? events.at(-1).id : null };
}

function linkedStatementDocument(entry) {
  const documentType = entry.matchedPurchaseId ? 'PURCHASE_PAYMENT'
    : entry.matchedSaleId ? (entry.matchedRefundId ? 'SALE_REFUND' : 'SALE_RECEIPT') : null;
  return { documentType, orderId: entry.matchedPurchaseId ?? entry.matchedSaleId,
    documentId: entry.matchedPaymentId ?? entry.matchedReceiptId ?? entry.matchedRefundId };
}

function auditStatementLink(entry, latestEvent) {
  const current = linkedStatementDocument(entry);
  if (!latestEvent) return { status: 'NO_HISTORY', latestEventId: null, differences: [] };
  const expected = latestEvent.action === 'MATCHED' ? latestEvent : { documentType: null, orderId: null, documentId: null };
  const differences = Object.keys(current).filter(field => current[field] !== expected[field]);
  return { status: differences.length ? 'DIVERGENT' : 'CONSISTENT', latestEventId: latestEvent.id, differences };
}

function auditStatementDocument(entry, document) {
  const link = linkedStatementDocument(entry);
  if (!link.documentType) return { status: 'UNMATCHED', document: null, differences: [] };
  if (!document) return { status: 'DOCUMENT_MISSING', document: link, differences: [] };
  const expected = { currency: entry.currency, direction: entry.direction, amountMinor: String(entry.amountMinor),
    statementEntryId: entry.id, ...(link.documentType === 'PURCHASE_PAYMENT' ? { paymentStatus: 'RECONCILED' } : {}) };
  const differences = Object.entries(expected).filter(([field, value]) => value !== document[field])
    .map(([field, value]) => ({ field, statement: value, document: document[field] }));
  return { status: differences.length ? 'DIVERGENT' : 'CONSISTENT', document: link, differences };
}

const matchedDocumentEvidence = `SELECT purchase.snapshot->>'currency' AS currency, 'DEBIT' AS direction,
    payment->>'amountMinor' AS "amountMinor", payment->'reconciliation'->'bankStatement'->>'id' AS "statementEntryId",
    payment->>'status' AS "paymentStatus", payment->>'invoiceId' AS "invoiceId"
  FROM erp_purchase purchase CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') payment
  WHERE purchase.id = target.matched_purchase_id AND purchase.company_id = target.company_id
    AND purchase.branch_id = target.branch_id AND payment->>'id' = target.matched_payment_id
  UNION ALL
  SELECT sale.snapshot->>'currency', CASE WHEN target.matched_refund_id IS NULL THEN 'CREDIT' ELSE 'DEBIT' END,
    record->>'amountMinor', record->'reconciliation'->>'statementEntryId', NULL::text, record->>'invoiceId'
  FROM erp_sales_order sale CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN target.matched_refund_id IS NULL
    THEN sale.snapshot->'receipts' ELSE sale.snapshot->'refunds' END) record
  WHERE sale.id = target.matched_sale_id AND sale.company_id = target.company_id
    AND sale.branch_id = target.branch_id AND record->>'id' = coalesce(target.matched_receipt_id, target.matched_refund_id)`;

const matchedLedgerEvidence = `SELECT journal.id::text AS id, to_char(journal.period, 'YYYY-MM') AS period, journal.currency,
    EXISTS (SELECT 1 FROM erp_ledger_entry reversal
      WHERE (reversal.company_id, reversal.branch_id, reversal.module, reversal.document_id, reversal.reversal_of)
        = (journal.company_id, journal.branch_id, journal.module, journal.document_id, journal.source_entry_id)) AS reversed,
    coalesce(amounts.total, 0)::text AS "amountMinor", amounts.accounts
  FROM erp_ledger_entry journal CROSS JOIN LATERAL (
    SELECT sum(side.amount) AS total, coalesce(array_agg(DISTINCT line.account ORDER BY line.account), '{}') AS accounts
    FROM erp_ledger_line line
    CROSS JOIN LATERAL (
      SELECT CASE WHEN target.matched_receipt_id IS NOT NULL THEN line.debit_minor ELSE line.credit_minor END AS amount
    ) side
    WHERE line.entry_id = journal.id AND side.amount > 0
  ) amounts
  WHERE journal.company_id = target.company_id AND journal.branch_id = target.branch_id AND journal.reversal_of IS NULL
    AND journal.document_id = coalesce(target.matched_purchase_id, target.matched_sale_id)
    AND journal.source_reference = coalesce(target.matched_payment_id, target.matched_receipt_id, target.matched_refund_id)
    AND journal.module = CASE WHEN target.matched_purchase_id IS NOT NULL THEN 'purchase' ELSE 'sales' END
    AND journal.source_type = CASE WHEN target.matched_payment_id IS NOT NULL THEN 'payment'
      WHEN target.matched_receipt_id IS NOT NULL THEN 'COLLECTION' ELSE 'REFUND' END
  ORDER BY journal.id LIMIT 2`;

const ledgerAuditJoin = `CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT to_jsonb(journal) FROM (${matchedLedgerEvidence}) journal) AS entries
  ) candidates CROSS JOIN LATERAL (
    SELECT CASE WHEN target.matched_purchase_id IS NULL AND target.matched_sale_id IS NULL THEN 'UNMATCHED'
      WHEN cardinality(candidates.entries) = 0 THEN 'MISSING_ENTRY'
      WHEN cardinality(candidates.entries) > 1 THEN 'AMBIGUOUS'
      WHEN candidates.entries[1]->>'currency' IS DISTINCT FROM target.currency
        OR candidates.entries[1]->>'amountMinor' IS DISTINCT FROM target.amount_minor::text
        OR candidates.entries[1]->'reversed' IS DISTINCT FROM 'false'::jsonb THEN 'DIVERGENT'
      ELSE 'CONSISTENT' END AS status
  ) ledger_audit`;

function auditStatementLedger(entry, candidates, status) {
  if (candidates.length !== 1) return { status, entry: null, differences: [] };
  const [ledger] = candidates;
  const expected = { currency: entry.currency, amountMinor: String(entry.amountMinor), reversed: false };
  const differences = Object.entries(expected).filter(([field, value]) => value !== ledger[field])
    .map(([field, value]) => ({ field, expected: value, recorded: ledger[field] }));
  return { status, entry: ledger, differences };
}

export async function getBankStatementEntryDossier(db, actor, id, {
  auditLink, auditDocument, auditLedger, historyAction, historyFrom, historyTo, historyLimit, historyCursor,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) {
    fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  if (auditLink !== undefined && auditLink !== '1') {
    fail(400, 'Use auditLink=1 para conferir o vínculo com a trilha.', 'INVALID_BANK_STATEMENT_LINK_AUDIT');
  }
  if (auditDocument !== undefined && auditDocument !== '1') {
    fail(400, 'Use auditDocument=1 para conferir o documento conciliado.', 'INVALID_BANK_STATEMENT_DOCUMENT_AUDIT');
  }
  if (auditLedger !== undefined && auditLedger !== '1') {
    fail(400, 'Use auditLedger=1 para conferir a partida contábil.', 'INVALID_BANK_STATEMENT_LEDGER_AUDIT');
  }
  if (auditLedger === '1') authorize(actor, ['controller']);
  const receiptLimit = 100;
  const size = typeof historyLimit === 'string' && /^[1-9]\d{0,2}$/.test(historyLimit) ? Number(historyLimit)
    : historyLimit === undefined ? receiptLimit : historyLimit;
  if (!Number.isInteger(size) || size < 1 || size > receiptLimit) {
    fail(400, 'Informe um limite de 1 a 100 eventos.', 'INVALID_BANK_STATEMENT_HISTORY_LIMIT');
  }
  if (historyAction !== undefined && !['MATCHED', 'UNMATCHED'].includes(historyAction)) {
    fail(400, 'Informe uma ação válida para o histórico.', 'INVALID_BANK_STATEMENT_HISTORY_ACTION');
  }
  if ((historyFrom !== undefined && !isBusinessDate(historyFrom)) || (historyTo !== undefined && !isBusinessDate(historyTo))
    || (historyFrom && historyTo && historyFrom > historyTo)) {
    fail(400, 'Informe datas válidas em ordem crescente para o histórico.', 'INVALID_BANK_STATEMENT_HISTORY_DATES');
  }
  if (historyCursor !== undefined && (typeof historyCursor !== 'string' || !/^[1-9]\d{0,18}$/.test(historyCursor)
      || historyCursor.trim() !== historyCursor || BigInt(historyCursor) > 9223372036854775807n)) {
    fail(400, 'Informe um cursor válido para o histórico.', 'INVALID_BANK_STATEMENT_HISTORY_CURSOR');
  }
  const paged = [historyAction, historyFrom, historyTo, historyLimit, historyCursor].some(value => value !== undefined);
  const eventJson = `jsonb_build_object('id', event.id::text, 'action', event.action, 'documentType', event.document_type,
    'orderId', event.order_id, 'documentId', event.document_id, 'actorId', event.actor_id, 'occurredAt', event.occurred_at)`;
  const { rows: [row] } = await db.query(`
    WITH target AS (${records} WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.id = $3),
    receipts AS (
      SELECT receipt.id, receipt.sequence, receipt.imported_by, receipt.imported_at, receipt.line_evidence
      FROM target JOIN erp_bank_statement_import_receipt receipt ON receipt.company_id = target.company_id
        AND receipt.branch_id = target.branch_id AND receipt.account_id = target.account_id
      WHERE receipt.line_evidence @> jsonb_build_array(jsonb_build_object('statementEntryId', target.id))
      ORDER BY receipt.sequence DESC LIMIT $4
    ),
    history_scope AS NOT MATERIALIZED (
      SELECT event.* FROM target JOIN erp_bank_statement_reconciliation_event event ON event.statement_entry_id = target.id
      WHERE ($5::text IS NULL OR event.action = $5)
        AND ($11::date IS NULL OR event.occurred_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
        AND ($12::date IS NULL OR event.occurred_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
    )
    SELECT target.*, ARRAY(
      SELECT jsonb_build_object('id', receipt.id, 'importedBy', receipt.imported_by, 'importedAt', receipt.imported_at,
        'positions', (SELECT jsonb_agg(jsonb_build_object('lineNumber', line.evidence->'lineNumber', 'status', line.evidence->'status')
          ORDER BY line.ordinal) FROM jsonb_array_elements(receipt.line_evidence) WITH ORDINALITY AS line(evidence, ordinal)
          WHERE line.evidence->>'statementEntryId' = target.id::text))
      FROM receipts receipt ORDER BY receipt.sequence DESC
    ) AS receipts, ARRAY(
      SELECT ${eventJson}
      FROM history_scope event WHERE ($6::bigint IS NULL OR event.id < $6)
      ORDER BY event.id DESC LIMIT $7
    ) AS history,
    CASE WHEN $8::boolean THEN (SELECT ${eventJson} FROM erp_bank_statement_reconciliation_event event
      WHERE event.statement_entry_id = target.id ORDER BY event.id DESC LIMIT 1) END AS "latestEvent",
    CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM history_scope) END AS "historyTotal",
    CASE WHEN $10::boolean THEN (SELECT to_jsonb(document) FROM (${matchedDocumentEvidence}) document LIMIT 1) END AS "linkedDocument",
    ${auditLedger === '1' ? 'candidates.entries AS "ledgerCandidates", ledger_audit.status AS "ledgerStatus",' : ''}
    ($6::bigint IS NULL OR EXISTS (SELECT 1 FROM history_scope event WHERE event.id = $6)) AS "cursorFound"
    FROM target ${auditLedger === '1' ? ledgerAuditJoin : ''}`, [actor.companyId, actor.branchId, id, receiptLimit + 1, historyAction ?? null, historyCursor ?? null,
    size + 1, auditLink === '1', paged, auditDocument === '1', historyFrom ?? null, historyTo ?? null]);
  if (!row) fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  if (!row.cursorFound) fail(400, 'Use um cursor do histórico deste lançamento e recorte.', 'INVALID_BANK_STATEMENT_HISTORY_CURSOR');
  const entry = expose(row);
  const importReceipts = row.receipts.slice(0, receiptLimit).map(receipt => ({ ...receipt, importedAt: new Date(receipt.importedAt) }));
  const reconciliationHistory = row.history.slice(0, size).map(event => ({ ...event, occurredAt: new Date(event.occurredAt) }));
  const truncated = row.history.length > size;
  return { schemaVersion: 1, entry,
    reconciliationStatus: entry.matchedPurchaseId || entry.matchedSaleId ? 'MATCHED' : 'UNMATCHED',
    importReceipts, importReceiptsTruncated: row.receipts.length > receiptLimit,
    reconciliationHistory, reconciliationHistoryTruncated: truncated,
    ...(paged ? { historyPage: { action: historyAction ?? null, limit: size, cursor: historyCursor ?? null,
      ...(historyFrom === undefined ? {} : { from: historyFrom }), ...(historyTo === undefined ? {} : { to: historyTo }),
      total: row.historyTotal, nextCursor: truncated ? reconciliationHistory.at(-1).id : null } } : {}),
    ...(auditLink === '1' ? { linkAudit: auditStatementLink(entry, row.latestEvent) } : {}),
    ...(auditDocument === '1' ? { documentAudit: auditStatementDocument(entry, row.linkedDocument) } : {}),
    ...(auditLedger === '1' ? { ledgerAudit: auditStatementLedger(entry, row.ledgerCandidates, row.ledgerStatus) } : {}) };
}

function readBankStatementImport(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).some(key => !['accountCode', 'accountLabel', 'entries'].includes(key))) {
    fail(400, 'Use apenas código, rótulo e linhas do extrato.', 'INVALID_BANK_STATEMENT_IMPORT');
  }
  const { accountCode, accountLabel, entries } = payload;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 100) {
    fail(400, 'Informe de 1 a 100 linhas do extrato.', 'INVALID_BANK_STATEMENT_IMPORT');
  }
  const input = entries.map(validateEntry);
  return { accountCode: code(accountCode), name: label(accountLabel, 'o rótulo da conta', 120), input };
}

function sameStatementEntry(left, right) {
  return left.postedOn === right.postedOn && left.currency === right.currency
    && left.direction === right.direction && left.amountMinor === right.amountMinor;
}

function addImportTotal(totals, row, status) {
  const { currency, direction, amountMinor } = row;
  const group = `${currency}:${direction}:${status}`;
  const total = totals.get(group) ?? { currency, direction, status, count: 0, amountMinor: 0n };
  total.count += 1;
  total.amountMinor += BigInt(amountMinor);
  totals.set(group, total);
}

function importSummary(totals) {
  return [...totals.keys()].sort().map(key => {
    const total = totals.get(key);
    return { ...total, count: String(total.count), amountMinor: total.amountMinor.toString() };
  });
}

export async function previewBankStatementImport(db, actor, payload) {
  authorize(actor, ['treasury']);
  const { accountCode, name, input } = readBankStatementImport(payload);
  const scope = { companyId: actor.companyId, branchId: actor.branchId, accountCode };
  const { rows } = await db.query(
    `SELECT account.label AS "accountLabel", entry.reference, to_char(entry.posted_on, 'YYYY-MM-DD') AS "postedOn",
       entry.currency, entry.direction, entry.amount_minor AS "amountMinor"
     FROM erp_bank_statement_account account
     LEFT JOIN erp_bank_statement_entry entry ON entry.company_id = account.company_id AND entry.branch_id = account.branch_id
       AND entry.account_id = account.id AND entry.reference = ANY($4::text[])
     WHERE account.company_id = $1 AND account.branch_id = $2 AND account.code = $3`,
    [scope.companyId, scope.branchId, accountCode, input.map(row => row.reference)],
  );
  const blockers = [];
  if (rows.length && rows[0].accountLabel !== name) blockers.push('BANK_STATEMENT_ACCOUNT_CONFLICT');
  const stored = new Map(rows.filter(row => row.reference !== null).map(row => [
    row.reference, { ...row, amountMinor: Number(row.amountMinor) },
  ]));
  const inFile = new Map();
  const totals = new Map();
  const counts = { new: 0, repeated: 0, conflict: 0 };
  const lines = input.map((row, index) => {
    const earlier = inFile.get(row.reference);
    const registered = stored.get(row.reference);
    const sources = [];
    if (earlier) sources.push('FILE');
    else inFile.set(row.reference, row);
    if (registered) sources.push('REGISTRY');
    const conflict = (earlier && !sameStatementEntry(earlier, row)) || (registered && !sameStatementEntry(registered, row));
    const status = conflict ? 'CONFLICT' : sources.length ? 'REPEATED' : 'NEW';
    counts[status.toLowerCase()] += 1;
    addImportTotal(totals, row, status);
    return { lineNumber: index + 1, reference: row.reference, status, sources };
  });
  if (counts.conflict) blockers.push('BANK_STATEMENT_ENTRY_CONFLICT');
  return { schemaVersion: 1, scope, ready: blockers.length === 0, blockers, counts, lines, summary: importSummary(totals) };
}

export async function importBankStatement(client, actor, payload) {
  authorize(actor, ['treasury']);
  const { accountCode, name, input } = readBankStatementImport(payload);
  const scope = [actor.companyId, actor.branchId, accountCode];
  await client.query(
    `INSERT INTO erp_bank_statement_account (id, company_id, branch_id, code, label, registered_by)
     VALUES ($4, $1, $2, $3, $5, $6) ON CONFLICT (company_id, branch_id, code) DO NOTHING`,
    [...scope, randomUUID(), name, actor.id],
  );
  const { rows: [account] } = await client.query(
    'SELECT id, label FROM erp_bank_statement_account WHERE company_id = $1 AND branch_id = $2 AND code = $3 FOR UPDATE', scope,
  );
  if (account.label !== name) fail(409, 'O código da conta já está cadastrado com outro rótulo.', 'BANK_STATEMENT_ACCOUNT_CONFLICT');

  const result = { accountCode, inserted: 0, repeated: 0, entries: [] };
  const totals = new Map();
  const lineEvidence = [];
  function recordLine(entry, status) {
    const { id: statementEntryId, currency, direction, amountMinor } = entry;
    lineEvidence.push({ lineNumber: result.entries.length + 1, statementEntryId, currency, direction,
      status, amountMinor: String(amountMinor) });
    result.entries.push(entry);
    addImportTotal(totals, entry, status);
  }
  for (const row of input) {
    const entryScope = [actor.companyId, actor.branchId, account.id, row.reference];
    const inserted = await client.query(
      `INSERT INTO erp_bank_statement_entry (id, company_id, branch_id, account_id, reference, posted_on, currency, direction,
        amount_minor, imported_by) VALUES ($5, $1, $2, $3, $4, $6, $7, $8, $9, $10)
       ON CONFLICT (company_id, branch_id, account_id, reference) DO NOTHING
       RETURNING *, to_char(posted_on, 'YYYY-MM-DD') AS posted_text`,
      [...entryScope, randomUUID(), row.postedOn, row.currency, row.direction, row.amountMinor, actor.id],
    );
    if (inserted.rowCount) {
      result.inserted += 1;
      recordLine(expose({ ...inserted.rows[0], account_code: accountCode, account_label: name }), 'NEW');
      continue;
    }
    const { rows: [existing] } = await client.query(
      `${records} WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.account_id = $3 AND entry.reference = $4`, entryScope,
    );
    const previous = expose(existing);
    if (!sameStatementEntry(previous, row)) {
      fail(409, 'Uma referência do extrato já existe com dados divergentes. O lote completo foi recusado.', 'BANK_STATEMENT_ENTRY_CONFLICT');
    }
    result.repeated += 1;
    recordLine(previous, 'REPEATED');
  }
  const { rows: [receipt] } = await client.query(
    `INSERT INTO erp_bank_statement_import_receipt
       (id, company_id, branch_id, account_id, imported_by, inserted, repeated, summary, line_evidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
     RETURNING id, imported_by AS "importedBy", imported_at AS "importedAt", inserted, repeated, summary`,
    [randomUUID(), actor.companyId, actor.branchId, account.id, actor.id, result.inserted, result.repeated,
      JSON.stringify(importSummary(totals)), JSON.stringify(lineEvidence)],
  );
  return { ...result, receipt: { ...receipt, accountCode } };
}

const receiptLineClassification = `
  SELECT line.evidence, line.ordinal, entry.reference,
    entry.currency AS current_currency, entry.direction AS current_direction, entry.amount_minor::text AS current_amount_minor,
    CASE
    WHEN entry.id IS NULL THEN 'UNAVAILABLE'
    WHEN entry.matched_purchase_id IS NOT NULL OR entry.matched_sale_id IS NOT NULL THEN 'MATCHED'
    ELSE 'UNMATCHED' END AS status
  FROM jsonb_array_elements(receipt.line_evidence) WITH ORDINALITY AS line(evidence, ordinal)
  LEFT JOIN erp_bank_statement_entry entry ON entry.company_id = receipt.company_id AND entry.branch_id = receipt.branch_id
    AND entry.account_id = receipt.account_id AND entry.id = (line.evidence->>'statementEntryId')::uuid`;

function validateReceiptReconciliationStatus(status) {
  if (status !== undefined && !['MATCHED', 'UNMATCHED', 'UNAVAILABLE'].includes(status)) {
    fail(400, 'Informe uma situação de conciliação válida para as linhas do recibo.',
      'INVALID_BANK_STATEMENT_RECEIPT_RECONCILIATION_STATUS');
  }
}

async function statementImportReceiptRegistry(db, actor, {
  accountCode, cursor, limit = 50, reconciliationStatus, from, to, reference, summarize,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  const accountFilter = accountCode === undefined ? null : code(accountCode);
  const term = statementReferenceTerm(reference);
  validateReceiptReconciliationStatus(reconciliationStatus);
  if (summarize !== undefined && summarize !== '1') {
    fail(400, 'Use summarize=1 para consultar os totais dos recibos.', 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_SUMMARY');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)) {
    fail(400, 'Informe um intervalo válido de datas de importação em UTC.', 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_DATES');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para os recibos de importação.', 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_CURSOR');
  }
  const size = typeof limit === 'string' && /^(?:[1-9]\d?|100)$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite entre 1 e 100 recibos.', 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_LIMIT');
  }
  const normalizedCursor = cursor?.toLowerCase() ?? null;
  const { rows: [registry] } = await db.query(
    `WITH scoped AS NOT MATERIALIZED (
       SELECT receipt.*, account.code AS account_code FROM erp_bank_statement_import_receipt receipt
       JOIN erp_bank_statement_account account ON account.company_id = receipt.company_id AND account.branch_id = receipt.branch_id
         AND account.id = receipt.account_id
       WHERE receipt.company_id = $1 AND receipt.branch_id = $2
         AND ($3::text IS NULL OR account.code = $3)
         AND ($7::date IS NULL OR receipt.imported_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
         AND ($8::date IS NULL OR receipt.imported_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
         AND ($9::text IS NULL OR EXISTS (
           SELECT 1 FROM (${receiptLineClassification}) evidence WHERE strpos(lower(evidence.reference), lower($9)) > 0
         ))
     ), cursor_position AS (
       SELECT sequence FROM scoped WHERE id = $4::uuid
     ), selected AS NOT MATERIALIZED (
       SELECT receipt.id, receipt.sequence, receipt.account_code AS "accountCode",
         receipt.imported_by AS "importedBy", receipt.imported_at AS "importedAt", receipt.inserted, receipt.repeated, receipt.summary,
         reconciliation.status AS "reconciliationStatus", reconciliation.unmatched AS "unmatchedLineCount",
         reconciliation.reference_matches AS "referenceMatchLineCount"
       FROM scoped receipt
       CROSS JOIN LATERAL (
         SELECT CASE
           WHEN bool_or(classified.status = 'UNMATCHED') THEN 'UNMATCHED'
           WHEN count(*) = 0 OR bool_or(classified.status = 'UNAVAILABLE') THEN 'UNAVAILABLE'
           ELSE 'MATCHED' END AS status,
           CASE WHEN receipt.line_evidence IS NOT NULL
             THEN (count(*) FILTER (WHERE classified.status = 'UNMATCHED'))::text END AS unmatched,
           CASE WHEN $9::text IS NOT NULL
             THEN (count(*) FILTER (WHERE strpos(lower(classified.reference), lower($9)) > 0))::text END AS reference_matches
         FROM (${receiptLineClassification}) classified
       ) reconciliation
       WHERE ($6::text IS NULL OR reconciliation.status = $6)
     ), page AS (
       SELECT * FROM selected WHERE ($4::uuid IS NULL OR sequence < (SELECT sequence FROM cursor_position))
       ORDER BY sequence DESC LIMIT $5
     )
     SELECT ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM cursor_position)) AS "validCursor",
       CASE WHEN $10::boolean THEN (SELECT jsonb_build_object('receiptCount', count(*)::text,
         'insertedLineCount', coalesce(sum(inserted), 0)::text, 'repeatedLineCount', coalesce(sum(repeated), 0)::text,
         'matchedReceiptCount', (count(*) FILTER (WHERE "reconciliationStatus" = 'MATCHED'))::text,
         'unmatchedReceiptCount', (count(*) FILTER (WHERE "reconciliationStatus" = 'UNMATCHED'))::text,
         'unavailableReceiptCount', (count(*) FILTER (WHERE "reconciliationStatus" = 'UNAVAILABLE'))::text) FROM selected) END AS totals,
       coalesce((SELECT jsonb_agg(to_jsonb(page) - 'sequence' ORDER BY sequence DESC) FROM page), '[]') AS receipts`,
    [actor.companyId, actor.branchId, accountFilter, normalizedCursor, size + 1, reconciliationStatus ?? null, from ?? null, to ?? null, term,
      summarize === '1'],
  );
  if (!registry.validCursor) {
    fail(400, 'Informe um cursor válido para o recorte dos recibos de importação.', 'INVALID_BANK_STATEMENT_IMPORT_RECEIPT_CURSOR');
  }
  const truncated = registry.receipts.length > size;
  const receipts = registry.receipts.slice(0, size).map(({ referenceMatchLineCount, ...row }) => ({
    ...row, importedAt: new Date(row.importedAt),
    ...(term ? { referenceMatchLineCount } : {}),
  }));
  return {
    filters: { accountCode: accountFilter, cursor: normalizedCursor, limit: size,
      ...(reconciliationStatus === undefined ? {} : { reconciliationStatus }),
      ...(term ? { reference: term } : {}),
      ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(summarize === undefined ? {} : { summarize }) },
    report: { receipts, truncated, nextCursor: truncated ? receipts.at(-1).id : null,
      ...(summarize === '1' ? { totals: registry.totals } : {}) },
  };
}

export async function listBankStatementImportReceipts(db, actor, filters) {
  const { report } = await statementImportReceiptRegistry(db, actor, filters);
  return report;
}

export async function exportBankStatementImportReceipts(db, actor, filters) {
  const { filters: applied, report } = await statementImportReceiptRegistry(db, actor, filters);
  return { schemaVersion: 1, filters: applied, ...report };
}

export async function getBankStatementImportReceiptDossier(db, actor, receiptId, {
  reconciliationStatus, reference, lineNumber, statementEntryId, importStatus, integrity, currency, direction, minAmountMinor, maxAmountMinor,
} = {}) {
  authorize(actor, ['treasury', 'controller']);
  if (typeof receiptId !== 'string' || receiptId.length !== 36 || !uuid.test(receiptId)) {
    fail(404, 'Recibo de importação não encontrado na filial.', 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND');
  }
  validateReceiptReconciliationStatus(reconciliationStatus);
  if (integrity !== undefined && !['ALL', 'CONSISTENT', 'DIVERGENT', 'MISSING'].includes(integrity)) {
    fail(400, 'Informe uma situação válida para a integridade das linhas.', 'INVALID_BANK_STATEMENT_RECEIPT_LINE_INTEGRITY');
  }
  const hasRange = minAmountMinor !== undefined || maxAmountMinor !== undefined;
  const validCurrency = typeof currency === 'string' && currency.length === 3 && /^[A-Z]{3}$/.test(currency);
  if ((currency !== undefined && !validCurrency) || (direction !== undefined && !['DEBIT', 'CREDIT'].includes(direction))) {
    fail(400, 'Informe moeda e direção válidas para consultar as linhas.', 'INVALID_BANK_STATEMENT_RECEIPT_LINE_MONEY_FILTER');
  }
  const validAmount = value => value === undefined
    || (typeof value === 'string' && value.trim() === value && /^(0|[1-9][0-9]{0,18})$/.test(value));
  if ((hasRange && !validCurrency) || !validAmount(minAmountMinor) || !validAmount(maxAmountMinor)
    || (minAmountMinor !== undefined && maxAmountMinor !== undefined && BigInt(minAmountMinor) > BigInt(maxAmountMinor))) {
    fail(400, 'Informe a moeda e limites inteiros em ordem crescente para o valor importado.', 'INVALID_BANK_STATEMENT_RECEIPT_LINE_AMOUNT_RANGE');
  }
  const term = statementReferenceTerm(reference);
  const position = typeof lineNumber === 'string' && /^[1-9][0-9]{0,2}$/.test(lineNumber) && lineNumber === String(Number(lineNumber))
    ? Number(lineNumber) : lineNumber;
  if ((position !== undefined && (!Number.isInteger(position) || position < 1 || position > 100))
      || (statementEntryId !== undefined && (typeof statementEntryId !== 'string' || statementEntryId.length !== 36 || !uuid.test(statementEntryId)))
      || (importStatus !== undefined && !['NEW', 'REPEATED'].includes(importStatus))) {
    fail(400, 'Informe uma posição de 1 a 100, um UUID de lançamento ou uma situação de importação válida.', 'INVALID_BANK_STATEMENT_RECEIPT_LINE_FILTER');
  }
  const entryId = statementEntryId?.toLowerCase();
  const { rows: [record] } = await db.query(
    `SELECT receipt.id, account.code AS "accountCode", receipt.imported_by AS "importedBy",
       receipt.imported_at AS "importedAt", receipt.inserted, receipt.repeated, receipt.summary,
       CASE WHEN receipt.line_evidence IS NULL THEN 'UNAVAILABLE' ELSE 'RECORDED' END AS "lineEvidenceStatus",
       dossier.lines
     FROM erp_bank_statement_import_receipt receipt
     JOIN erp_bank_statement_account account ON account.company_id = receipt.company_id
       AND account.branch_id = receipt.branch_id AND account.id = receipt.account_id
     CROSS JOIN LATERAL (
       SELECT coalesce(jsonb_agg(classified.evidence || jsonb_build_object('reconciliationStatus', classified.status, 'reference', classified.reference)
         || CASE WHEN $9::boolean THEN jsonb_build_object('current', CASE WHEN classified.status <> 'UNAVAILABLE' THEN
           jsonb_build_object('currency', classified.current_currency, 'direction', classified.current_direction,
             'amountMinor', classified.current_amount_minor) END) ELSE '{}'::jsonb END
         ORDER BY classified.ordinal), '[]'::jsonb) AS lines
       FROM (${receiptLineClassification}) classified
       WHERE ($4::text IS NULL OR classified.status = $4)
         AND ($5::text IS NULL OR strpos(lower(classified.reference), lower($5)) > 0)
         AND ($6::int IS NULL OR classified.evidence->'lineNumber' = to_jsonb($6::int))
         AND ($7::text IS NULL OR classified.evidence->>'statementEntryId' = $7)
         AND ($8::text IS NULL OR classified.evidence->>'status' = $8)
         AND ($10::text IS NULL OR classified.evidence->>'currency' = $10)
         AND ($11::text IS NULL OR classified.evidence->>'direction' = $11)
         AND ($12::numeric IS NULL OR (classified.evidence->>'amountMinor')::numeric >= $12)
         AND ($13::numeric IS NULL OR (classified.evidence->>'amountMinor')::numeric <= $13)
     ) dossier
     WHERE receipt.company_id = $1 AND receipt.branch_id = $2 AND receipt.id = $3`,
    [actor.companyId, actor.branchId, receiptId, reconciliationStatus ?? null, term, position ?? null, entryId ?? null,
      importStatus ?? null, integrity !== undefined, currency ?? null, direction ?? null, minAmountMinor ?? null, maxAmountMinor ?? null],
  );
  if (!record) fail(404, 'Recibo de importação não encontrado na filial.', 'BANK_STATEMENT_IMPORT_RECEIPT_NOT_FOUND');
  const { lineEvidenceStatus, lines: sourceLines, ...receipt } = record;
  const integritySummary = { consistent: 0, divergent: 0, missing: 0 };
  const auditedLines = integrity === undefined ? sourceLines : sourceLines.map(({ current, ...line }) => {
    const differences = current ? ['currency', 'direction', 'amountMinor'].filter(key => String(line[key]) !== current[key])
      .map(field => ({ field, expected: String(line[field]), current: current[field] })) : [];
    const status = !current ? 'MISSING' : differences.length ? 'DIVERGENT' : 'CONSISTENT';
    integritySummary[status.toLowerCase()] += 1;
    return { ...line, integrity: { status, differences } };
  });
  const lines = integrity === undefined || integrity === 'ALL' ? auditedLines : auditedLines.filter(line => line.integrity.status === integrity);
  const totals = new Map();
  for (const line of lines) addImportTotal(totals, line, line.reconciliationStatus);
  const reconciliationSummary = importSummary(totals).map(({ status, ...group }) => ({ ...group, reconciliationStatus: status }));
  return { schemaVersion: 1, receipt, lineEvidenceStatus,
    filters: { reconciliationStatus: reconciliationStatus ?? null, ...(term ? { reference: term } : {}),
      ...Object.fromEntries(Object.entries({ lineNumber: position, statementEntryId: entryId, importStatus, integrity,
        currency, direction, minAmountMinor, maxAmountMinor })
        .filter(([, value]) => value !== undefined)) },
    ...(integrity === undefined ? {} : { integritySummary: lineEvidenceStatus === 'RECORDED' ? integritySummary : null }),
    lines, reconciliationSummary };
}

export async function listBankStatementMatchCandidates(db, actor, statementEntryId, {
  reference, documentId, source, referenceMode = 'CONTAINS', dateEvidence, minDays, maxDays, through, competingLines, competition, datePosition,
} = {}) {
  authorize(actor, ['controller']);
  if (typeof statementEntryId !== 'string' || !uuid.test(statementEntryId)) {
    fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  if (reference !== undefined && (typeof reference !== 'string' || reference.trim().length > 120 || /[\u0000-\u001f\u007f]/.test(reference))) {
    fail(400, 'Informe até 120 caracteres da referência do documento.', 'INVALID_BANK_MATCH_CANDIDATE_REFERENCE');
  }
  if (documentId !== undefined && (typeof documentId !== 'string' || !uuid.test(documentId))) {
    fail(400, 'Informe o identificador válido de um pedido.', 'INVALID_BANK_MATCH_CANDIDATE_DOCUMENT');
  }
  if (!['CONTAINS', 'EXACT'].includes(referenceMode) || (referenceMode === 'EXACT' && !reference?.trim())) {
    fail(400, 'Informe um modo de busca válido com a referência para a busca exata.', 'INVALID_BANK_MATCH_CANDIDATE_REFERENCE_MODE');
  }
  if (source !== undefined && !['SUPPLIER_PAYMENT', 'CUSTOMER_RECEIPT', 'CUSTOMER_REFUND'].includes(source)) {
    fail(400, 'Informe uma origem válida para a busca de documentos.', 'INVALID_BANK_MATCH_CANDIDATE_SOURCE');
  }
  if ((dateEvidence !== undefined && dateEvidence !== '1')
    || [minDays, maxDays].some(bound => bound !== undefined
      && (typeof bound !== 'string' || !/^(0|[1-9][0-9]{0,2})$/.test(bound) || bound.trim() !== bound || Number(bound) > 366))
    || (minDays !== undefined && maxDays !== undefined && Number(minDays) > Number(maxDays))) {
    fail(400, 'Use dateEvidence=1 ou uma faixa crescente de 0 a 366 dias.', 'INVALID_BANK_MATCH_CANDIDATE_DATE_WINDOW');
  }
  if (through !== undefined && !isBusinessDate(through)) {
    fail(400, 'Informe uma data final válida para os candidatos.', 'INVALID_BANK_MATCH_CANDIDATE_CUTOFF');
  }
  if (competingLines !== undefined && competingLines !== '1') {
    fail(400, 'Use competingLines=1 para consultar linhas concorrentes.', 'INVALID_BANK_MATCH_CANDIDATE_COMPETING_LINES');
  }
  if (competition !== undefined && !['EXCLUSIVE', 'SHARED'].includes(competition)) {
    fail(400, 'Selecione candidatos exclusivos ou compartilhados.', 'INVALID_BANK_MATCH_CANDIDATE_COMPETITION');
  }
  if (datePosition !== undefined && !candidateDatePositions.has(datePosition)) {
    fail(400, 'Selecione uma posição válida da data do documento em relação ao extrato.', 'INVALID_BANK_MATCH_CANDIDATE_DATE_POSITION');
  }
  const includeCompetition = competingLines === '1' || competition !== undefined;
  const includeDates = dateEvidence === '1' || minDays !== undefined || maxDays !== undefined || through !== undefined || datePosition !== undefined || includeCompetition;
  const competingPredicate = `other.company_id = $1 AND other.branch_id = $2 AND other.id <> target.id
    AND (other.currency, other.direction, other.amount_minor) = (target.currency, target.direction, target.amount_minor)
    AND other.matched_purchase_id IS NULL AND other.matched_sale_id IS NULL
    AND ($8::integer IS NULL OR abs(candidate."documentOn"::date - other.posted_on) <= $8)
    AND ($11::integer IS NULL OR abs(candidate."documentOn"::date - other.posted_on) >= $11)
    AND ($9::date IS NULL OR other.posted_on <= $9)
    AND (${matchesCandidateDatePosition('candidate."documentOn"::date - other.posted_on', '$10')})`;
  const term = referenceMode === 'EXACT' ? reference : reference?.trim().normalize('NFC') || null;
  const { rows: [report] } = await db.query(`
    WITH target AS (
      SELECT entry.id, entry.direction, entry.currency, entry.amount_minor, entry.posted_on,
        entry.matched_purchase_id IS NOT NULL OR entry.matched_sale_id IS NOT NULL AS matched
        ${includeDates ? ", coalesce(policy.time_zone, 'UTC') AS zone" : ''}
      FROM erp_bank_statement_entry entry
      ${includeDates ? 'LEFT JOIN erp_accounting_policy policy ON policy.company_id = entry.company_id' : ''}
      WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.id = $3
    ), candidates AS (
      SELECT 'SUPPLIER_PAYMENT' AS source, purchase.id AS "documentId", item->>'id' AS reference,
        purchase.snapshot->>'supplier' AS counterparty, item->>'occurredAt' AS "occurredAt"
      FROM target JOIN erp_purchase purchase ON purchase.company_id = $1 AND purchase.branch_id = $2
        AND purchase.snapshot->>'currency' = target.currency
        AND ($4::uuid IS NULL OR purchase.id = $4)
      CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') item
      WHERE NOT target.matched AND target.direction = 'DEBIT' AND item->>'status' = 'RECORDED'
        AND item->>'amountMinor' = target.amount_minor::text
      UNION ALL
      SELECT document.source, sale.id, item->>'id', sale.snapshot->>'customer', item->>'occurredAt'
      FROM target JOIN erp_sales_order sale ON sale.company_id = $1 AND sale.branch_id = $2
        AND sale.snapshot->>'currency' = target.currency
        AND ($4::uuid IS NULL OR sale.id = $4)
      CROSS JOIN LATERAL (
        SELECT CASE WHEN target.direction = 'CREDIT' THEN 'CUSTOMER_RECEIPT' ELSE 'CUSTOMER_REFUND' END AS source,
          CASE WHEN target.direction = 'CREDIT' THEN sale.snapshot->'receipts' ELSE sale.snapshot->'refunds' END AS records
      ) document
      CROSS JOIN LATERAL jsonb_array_elements(document.records) item
      WHERE NOT target.matched AND coalesce(jsonb_typeof(item->'reconciliation'), 'null') = 'null'
        AND item->>'amountMinor' = target.amount_minor::text
    ), selected AS (
      SELECT *
      FROM candidates WHERE ($6::text IS NULL OR source = $6)
        AND ($5::text IS NULL OR CASE WHEN $7::boolean THEN reference = $5 ELSE strpos(lower(reference), lower($5)) > 0 END)
    )${includeDates ? `, dated AS (
      SELECT selected.*, to_char(document_date.value, 'YYYY-MM-DD') AS "documentOn",
        document_date.value - target.posted_on AS "daysFromStatement"
      FROM selected CROSS JOIN target
      CROSS JOIN LATERAL (
        SELECT CASE WHEN selected."occurredAt" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]'
          AND pg_input_is_valid(selected."occurredAt", 'timestamp with time zone')
          THEN (selected."occurredAt"::timestamptz AT TIME ZONE target.zone)::date END AS value
      ) document_date
    ), eligible AS (
      SELECT * FROM dated WHERE ($8::integer IS NULL OR abs("daysFromStatement") <= $8)
        AND ($11::integer IS NULL OR abs("daysFromStatement") >= $11)
        AND ($9::date IS NULL OR "documentOn"::date <= $9)
        AND (${matchesCandidateDatePosition('"daysFromStatement"', '$10')})
    )` : ''}, numbered AS (
      SELECT *, row_number() OVER (PARTITION BY source ORDER BY
        ${includeDates ? 'abs("daysFromStatement") NULLS LAST, ' : ''}"occurredAt" DESC NULLS LAST, "documentId", reference) AS position
      FROM ${includeDates ? 'eligible' : 'selected'} candidate
      ${competition === undefined ? '' : `WHERE EXISTS (
        SELECT 1 FROM erp_bank_statement_entry other CROSS JOIN target WHERE ${competingPredicate}
      ) = $12::boolean`}
    ), page AS (
      SELECT candidate.*${includeCompetition ? `, coalesce(competing.lines, '[]') AS "competingLines",
        coalesce(competing.total, '0') AS "competingLineCount"` : ''}
      FROM numbered candidate
      ${includeCompetition ? `CROSS JOIN target
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(to_jsonb(line) - 'total' ORDER BY line."postedOn", line.id) AS lines,
          max(line.total)::text AS total
        FROM (
          SELECT other.id, account.code AS "accountCode", other.reference,
            to_char(other.posted_on, 'YYYY-MM-DD') AS "postedOn",
            count(*) OVER () AS total
          FROM erp_bank_statement_entry other
          JOIN erp_bank_statement_account account ON account.company_id = other.company_id AND account.branch_id = other.branch_id
            AND account.id = other.account_id
          WHERE ${competingPredicate}
          ORDER BY other.posted_on, other.id LIMIT 10
        ) line
      ) competing ON true` : ''}
      WHERE candidate.position <= 100
    )
    SELECT id AS "statementEntryId", matched, coalesce((
      SELECT jsonb_agg(to_jsonb(page) - 'position' ORDER BY source, position) FROM page
    ), '[]') AS candidates, EXISTS (SELECT 1 FROM numbered WHERE position > 100) AS truncated
    ${includeDates ? `, jsonb_build_object('statementOn', to_char(posted_on, 'YYYY-MM-DD'), 'timeZone', zone,
      'maxDays', $8::integer, 'candidateCount', (SELECT count(*)::text FROM numbered)
      ${minDays === undefined ? '' : ", 'minDays', $11::integer"}
      ${datePosition === undefined ? '' : ", 'datePosition', $10::text"}
      ${through === undefined ? '' : ", 'through', to_char($9::date, 'YYYY-MM-DD')"}) AS "dateEvidence"` : ''}
    FROM target`, [actor.companyId, actor.branchId, statementEntryId, documentId ?? null, term, source ?? null, referenceMode === 'EXACT',
    ...(includeDates ? [maxDays ?? null, through ?? null, datePosition ?? null, minDays ?? null] : []),
    ...(competition === undefined ? [] : [competition === 'SHARED'])]);
  if (!report) fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  return competition === undefined ? report : { ...report, competition };
}

const projectedReviewColumns = `document, reason, reviewed_by AS "reviewedBy",
  to_char(reviewed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "reviewedAt"`;
const projectedKinds = {
  payableMinor: 'payable', blockedPayableMinor: 'blockedPayable', collectibleMinor: 'collectible', refundableMinor: 'refundable',
};
const projectedSettlements = {
  payableMinor: { kind: 'SUPPLIER_PAYMENT', records: 'payments', idField: 'paymentId', direction: 'DEBIT' },
  blockedPayableMinor: { kind: 'SUPPLIER_PAYMENT', records: 'payments', idField: 'paymentId', direction: 'DEBIT' },
  collectibleMinor: { kind: 'CUSTOMER_RECEIPT', records: 'receipts', idField: 'receiptId', direction: 'CREDIT' },
  refundableMinor: { kind: 'CUSTOMER_REFUND', records: 'refunds', idField: 'refundId', direction: 'DEBIT' },
};
const projectedLinkTypes = {
  SUPPLIER_PAYMENT: 'PURCHASE_PAYMENT', CUSTOMER_RECEIPT: 'SALE_RECEIPT', CUSTOMER_REFUND: 'SALE_REFUND',
};

async function readProjectedDocumentEntry(db, actor, id, lock = false) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) {
    fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  const { rows: [row] } = await db.query(`SELECT entry.id, to_char(entry.posted_on, 'YYYY-MM-DD') AS "postedOn", entry.currency,
    entry.direction, entry.amount_minor::text AS "amountMinor", entry.imported_by AS "importedBy",
    entry.matched_purchase_id IS NOT NULL OR entry.matched_sale_id IS NOT NULL AS matched,
    (SELECT row_to_json(review) FROM (
      SELECT ${projectedReviewColumns} FROM erp_bank_projected_document_review WHERE statement_entry_id = entry.id
    ) review) AS review
    FROM erp_bank_statement_entry entry WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.id = $3
    ${lock ? 'FOR UPDATE OF entry' : ''}`, [actor.companyId, actor.branchId, id]);
  if (!row) fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  return row;
}

async function exactProjectedDocuments(db, actor, entry, selection) {
  const { documents } = await getCashForecast(db, actor, {
    asOf: entry.postedOn, currency: entry.currency,
    field: entry.direction === 'CREDIT' ? 'collectibleMinor' : undefined, ...selection,
  });
  return documents.filter(document => document.amountMinor === entry.amountMinor
    && (entry.direction === 'CREDIT' ? document.field === 'collectibleMinor' : document.field !== 'collectibleMinor'));
}

async function reviewedSettlementCandidates(db, actor, entry, reference = null) {
  const document = entry.review.document;
  const settlement = projectedSettlements[document.field];
  if (entry.matched || !settlement || settlement.direction !== entry.direction
      || document.currency !== entry.currency || document.amountMinor !== entry.amountMinor) {
    return { documents: [], truncated: false };
  }
  const purchase = settlement.kind === 'SUPPLIER_PAYMENT';
  const { rows } = await db.query(`SELECT record->>'id' AS reference, record->>'occurredAt' AS "occurredAt"
    FROM ${purchase ? 'erp_purchase' : 'erp_sales_order'} source
    CROSS JOIN LATERAL jsonb_array_elements(source.snapshot->$4::text) record
    WHERE source.company_id = $1 AND source.branch_id = $2 AND source.id = $3 AND source.snapshot->>'currency' = $5
      AND record->>'invoiceId' = $6 AND record->>'amountMinor' = $7
      AND ($8::text IS NULL OR record->>'id' = $8)
      AND ${purchase ? "record->>'status' = 'RECORDED'" : "coalesce(jsonb_typeof(record->'reconciliation'), 'null') = 'null'"}
    ORDER BY "occurredAt" DESC NULLS LAST, reference LIMIT 101`,
  [actor.companyId, actor.branchId, document.documentId, settlement.records, entry.currency, document.invoiceId, entry.amountMinor, reference]);
  return { kind: settlement.kind, documents: rows.slice(0, 100), truncated: rows.length > 100 };
}

async function auditProjectedDocumentMatch(db, actor, { id, review }) {
  const { rows: [entry] } = await db.query(`SELECT target.id, target.currency, target.direction, target.amount_minor::text AS "amountMinor",
    target.matched_purchase_id AS "matchedPurchaseId", target.matched_sale_id AS "matchedSaleId",
    target.matched_payment_id AS "matchedPaymentId", target.matched_receipt_id AS "matchedReceiptId",
    target.matched_refund_id AS "matchedRefundId",
    ARRAY(SELECT row_to_json(settlement) FROM (${matchedDocumentEvidence}) settlement LIMIT 2) AS settlements,
    (SELECT row_to_json(event) FROM (
      SELECT event.id::text, event.action, event.document_type AS "documentType", event.order_id AS "orderId",
        event.document_id AS "documentId", event.actor_id AS "actorId",
        to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt"
      FROM erp_bank_statement_reconciliation_event event
      WHERE event.statement_entry_id = target.id AND event.occurred_at >= reviewed.reviewed_at
      ORDER BY event.id DESC LIMIT 1
    ) event) AS "latestEvent"
    FROM erp_bank_statement_entry target
    JOIN erp_bank_projected_document_review reviewed ON reviewed.statement_entry_id = target.id
    WHERE target.company_id = $1 AND target.branch_id = $2 AND target.id = $3`, [actor.companyId, actor.branchId, id]);
  const { latestEvent, settlements } = entry;
  const link = linkedStatementDocument(entry);
  const differences = [];
  if (!link.documentType) {
    if (latestEvent?.action === 'MATCHED') {
      return { status: 'DIVERGENT', current: null, latestEvent, differences: ['linkHistory'] };
    }
    return { status: latestEvent ? 'UNLINKED' : 'AWAITING_MATCH', current: null, latestEvent, differences };
  }

  const projected = review.document;
  const settlement = settlements.length === 1 ? settlements[0] : null;
  const expectedType = projectedLinkTypes[projectedSettlements[projected.field]?.kind];
  if (link.documentType !== expectedType) differences.push('documentType');
  if (link.orderId !== projected.documentId) differences.push('orderId');
  if (latestEvent && auditStatementLink(entry, latestEvent).status !== 'CONSISTENT') differences.push('linkHistory');
  if (settlement) {
    for (const field of ['currency', 'amountMinor']) {
      if (settlement[field] !== projected[field]) differences.push(field);
    }
    if (settlement.invoiceId && settlement.invoiceId !== projected.invoiceId) differences.push('invoiceId');
    const audit = auditStatementDocument(entry, settlement);
    for (const { field } of audit.differences) {
      if (!differences.includes(field)) differences.push(field);
    }
  }
  const current = { ...link, invoiceId: settlement?.invoiceId ?? null };
  let status = 'UNVERIFIED';
  if (differences.length) status = 'DIVERGENT';
  else if (settlement?.invoiceId && latestEvent) status = 'CONFIRMED';
  return { status, current, latestEvent, differences };
}

export async function compareBankStatementProjectedDocuments(db, actor, id, { dueFrom, dueTo } = {}) {
  authorize(actor, ['treasury', 'controller']);
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo))
      || (dueFrom && dueTo && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo válido de vencimentos dos documentos projetados.', 'INVALID_BANK_PROJECTED_DUE_WINDOW');
  }
  const { importedBy, review, ...entry } = await readProjectedDocumentEntry(db, actor, id);
  const basis = 'OPEN_DOCUMENTS_CURRENT_BALANCES';
  const filters = { dueFrom: dueFrom ?? null, dueTo: dueTo ?? null };
  const summary = { payable: 0, blockedPayable: 0, collectible: 0, refundable: 0 };
  const view = { schemaVersion: 1, basis, entry, filters, summary,
    ...(review ? { review, reconciliationAudit: await auditProjectedDocumentMatch(db, actor, { ...entry, review }),
      reconciliationCandidates: await reviewedSettlementCandidates(db, actor, { ...entry, review }) } : {}) };
  if (entry.matched) return { ...view, documents: [], truncated: false };
  const exact = await exactProjectedDocuments(db, actor, entry, { dueFrom, dueTo });
  for (const document of exact) summary[projectedKinds[document.field]]++;
  exact.sort((left, right) => (left.dueDate ?? '9999-12-31').localeCompare(right.dueDate ?? '9999-12-31')
    || left.documentId.localeCompare(right.documentId) || String(left.invoiceId).localeCompare(String(right.invoiceId))
    || left.field.localeCompare(right.field));
  return { ...view, documents: exact.slice(0, 100), truncated: exact.length > 100 };
}

export async function recordBankProjectedDocumentReview(client, actor, id, payload) {
  authorize(actor, ['controller']);
  const { documentId, invoiceId, field, reason } = payload;
  if (typeof documentId !== 'string' || documentId.length !== 36 || !uuid.test(documentId)
      || typeof invoiceId !== 'string' || !invoiceId.trim() || invoiceId.length > 120 || invoiceId.includes('\0')
      || typeof field !== 'string' || !Object.hasOwn(projectedKinds, field)
      || Object.keys(payload).some(key => !['documentId', 'invoiceId', 'field', 'reason'].includes(key))) {
    fail(400, 'Informe a referência completa do documento projetado.', 'INVALID_BANK_PROJECTED_DOCUMENT');
  }
  const justification = label(reason, 'a justificativa da conferência', 400);
  const entry = await readProjectedDocumentEntry(client, actor, id, true);
  if (entry.matched) fail(409, 'Lançamento bancário já conciliado.', 'BANK_STATEMENT_ALREADY_MATCHED');
  if (entry.review) fail(409, 'O lançamento já tem uma conferência de documento projetado.', 'BANK_PROJECTED_REVIEW_EXISTS');
  if (entry.importedBy === actor.id) {
    fail(403, 'A conferência exige responsável distinto de quem importou a linha.', 'BANK_PROJECTED_REVIEW_SEGREGATION');
  }
  const candidates = await exactProjectedDocuments(client, actor, entry, { documentId, invoiceId, field });
  if (candidates.length !== 1) {
    fail(409, 'O documento deve estar em aberto e apresentar moeda, direção e valor exatos.', 'BANK_PROJECTED_DOCUMENT_UNAVAILABLE');
  }
  const { rows: [review] } = await client.query(`INSERT INTO erp_bank_projected_document_review
    (statement_entry_id, document, reason, reviewed_by) VALUES ($1, $2, $3, $4)
    ON CONFLICT (statement_entry_id) DO NOTHING RETURNING ${projectedReviewColumns}`,
  [entry.id, candidates[0], justification, actor.id]);
  if (!review) fail(409, 'O lançamento já tem uma conferência de documento projetado.', 'BANK_PROJECTED_REVIEW_EXISTS');
  return { schemaVersion: 1, statementEntryId: entry.id, review };
}

export async function prepareBankProjectedDocumentMatch(client, actor, id, payload) {
  authorize(actor, ['controller']);
  const { reference, reason } = payload;
  if (typeof reference !== 'string' || !reference.trim() || reference.length > 120 || /[\u0000-\u001f\u007f]/.test(reference)
      || Object.keys(payload).some(key => !['reference', 'reason'].includes(key))) {
    fail(400, 'Selecione a referência do pagamento, recebimento ou reembolso registrado.', 'INVALID_BANK_PROJECTED_MATCH');
  }
  const entry = await readProjectedDocumentEntry(client, actor, id);
  if (entry.matched) fail(409, 'Lançamento bancário já conciliado.', 'BANK_STATEMENT_ALREADY_MATCHED');
  if (!entry.review) fail(409, 'Registre a conferência do documento projetado antes de usar este fluxo.', 'BANK_PROJECTED_REVIEW_REQUIRED');
  const { kind, documents } = await reviewedSettlementCandidates(client, actor, entry, reference);
  if (documents.length !== 1) {
    fail(409, 'O documento registrado precisa estar pendente de conciliação e corresponder à conferência.', 'BANK_PROJECTED_MATCH_UNAVAILABLE');
  }
  const { documentId, field } = entry.review.document;
  const { idField } = projectedSettlements[field];
  return { kind, documentId, reference: documents[0].reference,
    input: { statementEntryId: entry.id, [idField]: documents[0].reference,
      ...(kind === 'SUPPLIER_PAYMENT' ? {} : { reason: label(reason, 'a justificativa da conciliação', 400) }) } };
}

async function recordReconciliationEvent(client, actor, statementEntryId, action, documentType, orderId, documentId) {
  await client.query(
    `INSERT INTO erp_bank_statement_reconciliation_event (statement_entry_id, action, document_type, order_id, document_id, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6)`, [statementEntryId, action, documentType, orderId, documentId, actor.id],
  );
}

export async function matchBankStatementEntry(client, actor, { statementEntryId, purchase, paymentId }) {
  authorize(actor, ['controller']);
  if (typeof statementEntryId !== 'string' || !uuid.test(statementEntryId) || !purchase
      || purchase.companyId !== actor.companyId || purchase.branchId !== actor.branchId) {
    fail(404, 'Lançamento ou pedido não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  const scope = [actor.companyId, actor.branchId, statementEntryId];
  const payment = purchase.payments.find(record => record.id === paymentId);
  if (payment?.status !== 'RECORDED') fail(409, 'O pagamento precisa estar pendente de conciliação.', 'BANK_STATEMENT_PAYMENT_UNAVAILABLE');
  const { rows: [row] } = await client.query(
    `${records} WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.id = $3 FOR UPDATE OF entry`, scope,
  );
  if (!row) fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  if (row.matched_purchase_id || row.matched_sale_id) fail(409, 'Lançamento bancário já conciliado.', 'BANK_STATEMENT_ALREADY_MATCHED');
  if (row.direction !== 'DEBIT' || row.currency !== purchase.currency || Number(row.amount_minor) !== payment.amountMinor) {
    fail(409, 'O lançamento precisa ser um débito com a moeda e o valor exatos do pagamento.', 'BANK_STATEMENT_PAYMENT_MISMATCH');
  }
  const { rows: [matched] } = await client.query(
    `UPDATE erp_bank_statement_entry SET matched_purchase_id = $4, matched_payment_id = $5, matched_by = $6,
       matched_at = clock_timestamp() WHERE company_id = $1 AND branch_id = $2 AND id = $3
     RETURNING *, to_char(posted_on, 'YYYY-MM-DD') AS posted_text`, [...scope, purchase.id, payment.id, actor.id],
  );
  await recordReconciliationEvent(client, actor, statementEntryId, 'MATCHED', 'PURCHASE_PAYMENT', purchase.id, payment.id);
  return expose({ ...matched, account_code: row.account_code, account_label: row.account_label });
}

export async function matchSaleBankStatementEntry(client, actor, { statementEntryId, order, receiptId, refundId }) {
  authorize(actor, ['controller']);
  if (typeof statementEntryId !== 'string' || !uuid.test(statementEntryId) || !order
      || order.companyId !== actor.companyId || order.branchId !== actor.branchId) {
    fail(404, 'Lançamento ou venda não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  const isRefund = refundId !== undefined;
  const document = isRefund
    ? order.refunds.find(record => record.id === refundId)
    : order.receipts.find(record => record.id === receiptId);
  if (!document || document.reconciliation) {
    fail(409, isRefund ? 'O reembolso precisa estar pendente de conciliação.' : 'O recebimento precisa estar pendente de conciliação.',
      isRefund ? 'BANK_STATEMENT_REFUND_UNAVAILABLE' : 'BANK_STATEMENT_RECEIPT_UNAVAILABLE');
  }
  const scope = [actor.companyId, actor.branchId, statementEntryId];
  const { rows: [row] } = await client.query(
    'SELECT * FROM erp_bank_statement_entry WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!row) fail(404, 'Lançamento não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  if (row.matched_purchase_id || row.matched_sale_id) fail(409, 'Lançamento bancário já conciliado.', 'BANK_STATEMENT_ALREADY_MATCHED');
  if (row.direction !== (isRefund ? 'DEBIT' : 'CREDIT') || row.currency !== order.currency || Number(row.amount_minor) !== document.amountMinor) {
    fail(409, isRefund ? 'O lançamento precisa ser um débito com a moeda e o valor exatos do reembolso.'
      : 'O lançamento precisa ser um crédito com a moeda e o valor exatos do recebimento.',
    isRefund ? 'BANK_STATEMENT_REFUND_MISMATCH' : 'BANK_STATEMENT_RECEIPT_MISMATCH');
  }
  const matchedColumn = isRefund ? 'matched_refund_id' : 'matched_receipt_id';
  const documentField = isRefund ? 'refundId' : 'receiptId';
  const { rows: [matched] } = await client.query(
    `UPDATE erp_bank_statement_entry SET matched_sale_id = $4, ${matchedColumn} = $5, sale_matched_by = $6,
       sale_matched_at = clock_timestamp() WHERE company_id = $1 AND branch_id = $2 AND id = $3
     RETURNING id AS "statementEntryId", ${matchedColumn} AS "${documentField}",
       sale_matched_by AS "matchedBy", sale_matched_at AS "matchedAt"`, [...scope, order.id, document.id, actor.id],
  );
  await recordReconciliationEvent(client, actor, statementEntryId, 'MATCHED', isRefund ? 'SALE_REFUND' : 'SALE_RECEIPT', order.id, document.id);
  return { ...matched, matchedAt: matched.matchedAt.toISOString() };
}

export async function unmatchSaleBankStatementEntry(client, actor, { statementEntryId, saleId, receiptId, refundId }) {
  authorize(actor, ['controller']);
  if (typeof statementEntryId !== 'string' || !uuid.test(statementEntryId) || typeof saleId !== 'string' || !uuid.test(saleId)) {
    fail(404, 'Lançamento ou venda não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  const isRefund = refundId !== undefined;
  const matchedColumn = isRefund ? 'matched_refund_id' : 'matched_receipt_id';
  const result = await client.query(
    `UPDATE erp_bank_statement_entry
     SET matched_sale_id = NULL, ${matchedColumn} = NULL, sale_matched_by = NULL, sale_matched_at = NULL
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND matched_sale_id = $4 AND ${matchedColumn} = $5`,
    [actor.companyId, actor.branchId, statementEntryId, saleId, refundId ?? receiptId],
  );
  if (!result.rowCount) {
    fail(409, isRefund ? 'O extrato não confirma o vínculo atual do reembolso.'
      : 'O extrato não confirma o vínculo atual do recebimento.', 'BANK_STATEMENT_MATCH_CHANGED');
  }
  await recordReconciliationEvent(client, actor, statementEntryId, 'UNMATCHED', isRefund ? 'SALE_REFUND' : 'SALE_RECEIPT', saleId, refundId ?? receiptId);
}

export async function unmatchPurchaseBankStatementEntry(client, actor, { statementEntryId, purchaseId, paymentId }) {
  authorize(actor, ['controller']);
  if (typeof statementEntryId !== 'string' || !uuid.test(statementEntryId) || typeof purchaseId !== 'string' || !uuid.test(purchaseId)) {
    fail(404, 'Lançamento ou compra não encontrado na filial.', 'BANK_STATEMENT_ENTRY_NOT_FOUND');
  }
  const result = await client.query(
    `UPDATE erp_bank_statement_entry
     SET matched_purchase_id = NULL, matched_payment_id = NULL, matched_by = NULL, matched_at = NULL
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND matched_purchase_id = $4 AND matched_payment_id = $5`,
    [actor.companyId, actor.branchId, statementEntryId, purchaseId, paymentId],
  );
  if (!result.rowCount) fail(409, 'O extrato não confirma o vínculo atual do pagamento.', 'BANK_STATEMENT_MATCH_CHANGED');
  await recordReconciliationEvent(client, actor, statementEntryId, 'UNMATCHED', 'PURCHASE_PAYMENT', purchaseId, paymentId);
  await client.query(
    `DELETE FROM erp_external_reference
     WHERE company_id = $1 AND kind = 'reconcile' AND issuer = '' AND external_id = $2 AND purchase_id = $3`,
    [actor.companyId, `extrato:${statementEntryId.toLowerCase()}`, purchaseId],
  );
}
