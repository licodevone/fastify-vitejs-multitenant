import { randomUUID } from 'node:crypto';
import { validatePostingAccounts } from '../accounting/chart.mjs';
import { postJournalDelta } from '../accounting/index.mjs';
import { fail } from '../platform/errors.mjs';

const columns = `id, reference, to_char(period, 'YYYY-MM') AS period, currency, lines, status, correction_id AS "correctionId",
  created_by AS "createdBy", created_at AS "createdAt", decided_by AS "decidedBy", decided_at AS "decidedAt", reason`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const pageSize = 100;
const issueSampleSize = 25;
const openingLedgerJoin = `LEFT JOIN erp_ledger_entry entry ON batch.status = 'APPLIED' AND entry.company_id = batch.company_id
  AND entry.branch_id = batch.branch_id AND entry.module = 'opening_balance'
  AND entry.document_id = batch.id AND entry.source_entry_id = batch.id::text`;

function requireRole(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta operação de abertura contábil.', 'ACCOUNTING_OPENING_ACCESS_DENIED');
}

function boundedText(value, max, label) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max || normalized.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_ACCOUNTING_OPENING_TEXT');
  }
  return normalized;
}

function parseBatch({ reference, period, currency, lines }) {
  if (typeof period !== 'string' || !periodFormat.test(period)
    || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
    || !Array.isArray(lines) || lines.length < 2 || lines.length > 100) {
    fail(400, 'Informe período, moeda de três letras e entre 2 e 100 linhas.', 'INVALID_ACCOUNTING_OPENING_BATCH');
  }
  const accounts = new Set();
  let debit = 0n;
  let credit = 0n;
  const normalized = lines.map(line => {
    const { account, debitMinor, creditMinor } = line ?? {};
    if (typeof account !== 'string' || !accountCode.test(account) || accounts.has(account)
      || !Number.isSafeInteger(debitMinor) || debitMinor < 0 || !Number.isSafeInteger(creditMinor) || creditMinor < 0
      || (debitMinor > 0) === (creditMinor > 0)) {
      fail(400, 'Use cada conta uma vez, com valor inteiro positivo em apenas um dos lados.', 'INVALID_ACCOUNTING_OPENING_LINE');
    }
    accounts.add(account);
    debit += BigInt(debitMinor);
    credit += BigInt(creditMinor);
    return { account, debitMinor, creditMinor };
  });
  if (debit !== credit) fail(422, 'Os débitos e créditos do lote devem ser iguais.', 'UNBALANCED_ACCOUNTING_OPENING');
  return { reference: boundedText(reference, 100, 'a referência do legado'), period, currency, lines: normalized };
}

function openingPeriodFilters(periodFrom, periodTo, currency) {
  const invalidPeriod = value => value !== undefined && (typeof value !== 'string' || value.length !== 7 || !periodFormat.test(value));
  if (invalidPeriod(periodFrom) || invalidPeriod(periodTo) || (periodFrom && periodTo && periodFrom > periodTo)) {
    fail(400, 'Informe um intervalo válido de competências no formato AAAA-MM.', 'INVALID_ACCOUNTING_OPENING_PERIOD_WINDOW');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_ACCOUNTING_OPENING_CURRENCY');
  }
  return [periodFrom ? `${periodFrom}-01` : null, periodTo ? `${periodTo}-01` : null, currency ?? null];
}

async function readOpeningBalances(db, actor, { status, q = '', periodFrom, periodTo, currency, account, origin, limit, cursor } = {}) {
  requireRole(actor, ['controller', 'accounting_manager']);
  if (status !== undefined && !['DRAFT', 'APPLIED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para os saldos de abertura.', 'INVALID_ACCOUNTING_OPENING_STATUS');
  }
  const term = typeof q === 'string' ? q.trim().normalize('NFC') : null;
  if (term === null || term.length > 120 || term.includes('\0')) {
    fail(400, 'Informe até 120 caracteres para buscar a referência.', 'INVALID_ACCOUNTING_OPENING_SEARCH');
  }
  const periodFilters = openingPeriodFilters(periodFrom, periodTo, currency);
  const selectedAccount = typeof account === 'string' ? account.trim().toUpperCase() : '';
  if (account !== undefined && !accountCode.test(selectedAccount)) {
    fail(400, 'Informe o código completo da conta do lote.', 'INVALID_ACCOUNTING_OPENING_ACCOUNT');
  }
  if (origin !== undefined && !['INITIAL', 'CORRECTED'].includes(origin)) {
    fail(400, 'Selecione abertura inicial ou reaplicação após estorno.', 'INVALID_ACCOUNTING_OPENING_ORIGIN');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 lotes.', 'INVALID_ACCOUNTING_OPENING_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor de lote desta filial.', 'INVALID_ACCOUNTING_OPENING_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(
    `WITH filtered AS NOT MATERIALIZED (
      SELECT * FROM erp_accounting_opening WHERE company_id = $1 AND branch_id = $2
        AND ($3::text IS NULL OR status = $3) AND ($4 = '' OR strpos(lower(reference), lower($4)) > 0)
        AND ($5::date IS NULL OR period >= $5) AND ($6::date IS NULL OR period <= $6)
        AND ($7::text IS NULL OR currency = $7)
        AND ($11::text IS NULL OR lines @> jsonb_build_array(jsonb_build_object('account', $11)))
        AND ($12::boolean IS NULL OR (correction_id IS NOT NULL) = $12)
    ), anchor AS (
      SELECT created_at, id FROM erp_accounting_opening WHERE company_id = $1 AND branch_id = $2 AND id = $8::uuid
    ), page AS (
      SELECT ${columns} FROM filtered WHERE $8::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY created_at DESC, id DESC LIMIT $9
    ) SELECT page.*, counts.total, ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) counts
    LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`,
    [actor.companyId, actor.branchId, status ?? null, term, ...periodFilters, cursor ?? null, paged ? size + 1 : size, paged, selectedAccount || null,
      origin === undefined ? null : origin === 'CORRECTED'],
  );
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor de lote desta filial.', 'INVALID_ACCOUNTING_OPENING_CURSOR');
  const batches = rows[0].id ? rows.slice(0, size).map(({ total, cursorFound, ...batch }) => batch) : [];
  const nextCursor = rows.length > size ? batches.at(-1).id : null;
  const filters = { q: term, status: status ?? null,
    ...Object.fromEntries(Object.entries({ periodFrom, periodTo, currency, account: selectedAccount || undefined, origin, limit: limit === undefined ? undefined : size,
      cursor: cursor?.toLowerCase() }).filter(([, value]) => value !== undefined)) };
  return { report: { batches, ...(paged ? { total: rows[0].total, nextCursor } : {}) }, filters };
}

export async function listOpeningBalances(db, actor, selection) {
  return (await readOpeningBalances(db, actor, selection)).report.batches;
}

export async function listOpeningBalancePage(db, actor, selection) {
  return (await readOpeningBalances(db, actor, selection)).report;
}

export async function exportOpeningBalances(db, actor, selection) {
  const { report, filters } = await readOpeningBalances(db, actor, selection);
  return { schemaVersion: 1, ...(filters.q || Object.keys(filters).length > 2 ? { filters } : {}), ...report };
}

async function readOpeningBalanceDossier(db, actor, id, includeReconciliation) {
  requireRole(actor, ['controller', 'accounting_manager']);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(404, 'Lote de abertura não encontrado.', 'ACCOUNTING_OPENING_NOT_FOUND');
  const { rows: [result] } = await db.query(
    `SELECT batch.id, batch.reference, to_char(batch.period, 'YYYY-MM') AS period,
       batch.currency, batch.lines, batch.status, batch.reason,
       batch.correction_id AS "correctionId", batch.created_by AS "createdBy", batch.created_at AS "createdAt",
       batch.decided_by AS "decidedBy", batch.decided_at AS "decidedAt", batch.effective_at AS "effectiveAt",
       CASE WHEN entry.id IS NOT NULL THEN jsonb_build_object('id', entry.id::text, 'sourceEntryId', entry.source_entry_id,
         'sourceReference', entry.source_reference, 'period', to_char(entry.period, 'YYYY-MM'),
         'occurredAt', entry.occurred_at, 'currency', entry.currency) END AS "ledgerEntry",
       CASE WHEN $4 THEN (
         SELECT coalesce(jsonb_agg(jsonb_build_object('account', line.account,
           'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
           ORDER BY line.line_number), '[]'::jsonb)
         FROM erp_ledger_line line WHERE line.entry_id = entry.id
       ) END AS "postedLines",
       CASE WHEN $4 THEN (
         SELECT jsonb_build_object('id', correction.id, 'ledgerEntryId', correction.posted_entry_id::text,
           'period', to_char(correction.period, 'YYYY-MM'), 'currency', correction.currency,
           'sourceReference', correction.source_reference, 'effectiveAt', correction.effective_at,
           'approvedLines', correction.lines,
           'entry', CASE WHEN posted.id IS NOT NULL THEN jsonb_build_object(
             'module', posted.module, 'documentId', posted.document_id, 'sourceEntryId', posted.source_entry_id,
             'sourceType', posted.source_type, 'sourceReference', posted.source_reference, 'currency', posted.currency,
             'period', to_char(posted.period, 'YYYY-MM'), 'occurredAt', posted.occurred_at
           ) END,
           'postedLines', (SELECT coalesce(jsonb_agg(jsonb_build_object('account', line.account,
             'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
             ORDER BY line.line_number), '[]'::jsonb) FROM erp_ledger_line line WHERE line.entry_id = posted.id)
         )
         FROM erp_accounting_correction correction
         LEFT JOIN erp_ledger_entry posted ON posted.id = correction.posted_entry_id
           AND posted.company_id = correction.company_id AND posted.branch_id = correction.branch_id
         WHERE correction.entry_id = entry.id AND correction.status = 'APPROVED'
           AND correction.company_id = batch.company_id AND correction.branch_id = batch.branch_id
       ) END AS "reversalEvidence"
     FROM erp_accounting_opening batch
     ${openingLedgerJoin}
     WHERE batch.company_id = $1 AND batch.branch_id = $2 AND batch.id = $3`,
    [actor.companyId, actor.branchId, id, includeReconciliation],
  );
  if (!result) fail(404, 'Lote de abertura não encontrado.', 'ACCOUNTING_OPENING_NOT_FOUND');
  const { ledgerEntry, postedLines, reversalEvidence, id: batchId, reference, period, currency, lines, status,
    correctionId, createdBy, createdAt, decidedBy, decidedAt, reason, effectiveAt } = result;
  const batch = { id: batchId, reference, period, currency, lines, status, correctionId, createdBy, createdAt,
    decidedBy, decidedAt, reason, effectiveAt };
  const totals = batch.lines.reduce(({ debit, credit }, line) => ({
    debit: debit + BigInt(line.debitMinor), credit: credit + BigInt(line.creditMinor),
  }), { debit: 0n, credit: 0n });
  return { schemaVersion: 1, batch, totals: { debitMinor: totals.debit.toString(), creditMinor: totals.credit.toString() },
    ledgerEntry: ledgerEntry ? { ...ledgerEntry, occurredAt: new Date(ledgerEntry.occurredAt).toISOString() } : null,
    ...(includeReconciliation ? { postedLines, reversalEvidence } : {}) };
}

export async function exportOpeningBalanceDossier(db, actor, id) {
  return readOpeningBalanceDossier(db, actor, id, false);
}

function compareOpeningLines(expectedLines, postedLines) {
  const expected = new Map(expectedLines.map(line => [line.account, line]));
  const posted = new Map();
  for (const line of postedLines) {
    const account = posted.get(line.account) ?? { debit: 0n, credit: 0n, count: 0 };
    account.debit += BigInt(line.debitMinor);
    account.credit += BigInt(line.creditMinor);
    account.count += 1;
    posted.set(line.account, account);
  }
  const accounts = [...new Set([...expected.keys(), ...posted.keys()])].sort();
  return accounts.map(account => {
    const target = expected.get(account);
    const actual = posted.get(account);
    const debitDelta = (actual?.debit ?? 0n) - BigInt(target?.debitMinor ?? 0);
    const creditDelta = (actual?.credit ?? 0n) - BigInt(target?.creditMinor ?? 0);
    const status = !target ? 'UNEXPECTED' : !actual ? 'MISSING'
      : debitDelta === 0n && creditDelta === 0n && actual.count === 1 ? 'MATCHED' : 'DIVERGENT';
    return { account, status, expectedDebitMinor: String(target?.debitMinor ?? 0), expectedCreditMinor: String(target?.creditMinor ?? 0),
      postedDebitMinor: String(actual?.debit ?? 0n), postedCreditMinor: String(actual?.credit ?? 0n), postedLineCount: actual?.count ?? 0,
      debitDeltaMinor: String(debitDelta), creditDeltaMinor: String(creditDelta) };
  });
}

function compareOpeningMetadata(entry, fields) {
  return Object.entries(fields).filter(([field, value]) => entry[field] !== value)
    .map(([field, expected]) => ({ field, expected, posted: entry[field] }));
}

function reconcileOpeningReversal(evidence, originalEntry, originalLines) {
  const { id, sourceReference, period, currency, effectiveAt, entry, approvedLines, postedLines } = evidence;
  const approved = new Map(approvedLines.map(line => [line.account, line]));
  const approvalMatchesOriginal = currency === originalEntry.currency && sourceReference === originalEntry.sourceReference
    && approved.size === new Set(originalLines.map(line => line.account)).size
    && approved.size === originalLines.length && approved.size === approvedLines.length
    && originalLines.every(line => {
      const reversal = approved.get(line.account);
      return reversal && String(reversal.debitMinor) === line.creditMinor && String(reversal.creditMinor) === line.debitMinor;
    });
  const lines = compareOpeningLines(approvedLines, postedLines);
  const metadataDifferences = !entry ? [] : compareOpeningMetadata({ ...entry, occurredAt: new Date(entry.occurredAt).toISOString() }, {
    module: 'correction', documentId: id, sourceEntryId: id, sourceType: 'opening_reversal',
    sourceReference, period, currency, occurredAt: new Date(effectiveAt).toISOString(),
  });
  const status = !entry ? 'MISSING_ENTRY'
    : !approvalMatchesOriginal || metadataDifferences.length || lines.some(line => line.status !== 'MATCHED') ? 'DIVERGENT' : 'MATCHED';
  return { status, approvalMatchesOriginal, metadataDifferences, lines };
}

export async function reconcileOpeningBalance(db, actor, id) {
  const { postedLines, reversalEvidence, ...dossier } = await readOpeningBalanceDossier(db, actor, id, true);
  const { batch, ledgerEntry } = dossier;
  const lines = batch.status === 'APPLIED' ? compareOpeningLines(batch.lines, postedLines) : [];
  const metadataDifferences = !ledgerEntry ? [] : compareOpeningMetadata(ledgerEntry, {
    sourceReference: batch.reference, period: batch.period, currency: batch.currency, occurredAt: batch.effectiveAt?.toISOString() ?? null,
  });
  const status = batch.status !== 'APPLIED' ? 'NOT_APPLIED' : !ledgerEntry ? 'MISSING_ENTRY'
    : metadataDifferences.length || lines.some(line => line.status !== 'MATCHED') ? 'DIVERGENT' : 'MATCHED';
  const reversal = reversalEvidence ? { id: reversalEvidence.id, ledgerEntryId: reversalEvidence.ledgerEntryId, period: reversalEvidence.period } : null;
  return { ...dossier, reversal, status, metadataDifferences, lines,
    ...(reversalEvidence ? { reversalReconciliation: reconcileOpeningReversal(reversalEvidence, ledgerEntry, postedLines) } : {}) };
}

const openingReversalCoverage = `
    , reversal_checks AS (
      SELECT batch.id, batch.reference, batch.period, batch.currency, correction.id AS "correctionId",
        correction.reviewed_at, to_char(correction.period, 'YYYY-MM') AS "reversalPeriod",
        CASE
          WHEN posted.id IS NULL THEN 'MISSING_ENTRY'
          WHEN ROW(correction.currency, correction.source_reference) IS DISTINCT FROM ROW(entry.currency, entry.source_reference)
            OR ROW(posted.module, posted.document_id, posted.source_entry_id, posted.source_type, posted.source_reference,
              posted.period, posted.currency, date_trunc('milliseconds', posted.occurred_at))
            IS DISTINCT FROM ROW('correction', correction.id, correction.id::text, 'opening_reversal', correction.source_reference,
              correction.period, correction.currency, date_trunc('milliseconds', correction.effective_at))
            OR EXISTS (
              SELECT 1 FROM jsonb_to_recordset(correction.lines) approved(account text, "debitMinor" bigint, "creditMinor" bigint)
              FULL JOIN (
                SELECT account, count(*) AS line_count, sum(debit_minor) AS debit, sum(credit_minor) AS credit
                FROM erp_ledger_line WHERE entry_id = entry.id GROUP BY account
              ) original USING (account)
              WHERE approved.account IS NULL OR original.account IS NULL OR original.line_count <> 1
                OR ROW(approved."debitMinor", approved."creditMinor") IS DISTINCT FROM ROW(original.credit, original.debit)
            )
            OR EXISTS (
              SELECT 1 FROM jsonb_to_recordset(correction.lines) approved(account text, "debitMinor" bigint, "creditMinor" bigint)
              FULL JOIN (
                SELECT account, count(*) AS line_count, sum(debit_minor) AS debit, sum(credit_minor) AS credit
                FROM erp_ledger_line WHERE entry_id = posted.id GROUP BY account
              ) ledger USING (account)
              WHERE approved.account IS NULL OR ledger.account IS NULL OR ledger.line_count <> 1
                OR ROW(approved."debitMinor", approved."creditMinor") IS DISTINCT FROM ROW(ledger.debit, ledger.credit)
            ) OR (
              SELECT count(*) <> count(DISTINCT line->>'account') FROM jsonb_array_elements(correction.lines) line
            ) THEN 'DIVERGENT'
          ELSE 'MATCHED'
        END AS status
      FROM erp_accounting_opening batch ${openingLedgerJoin}
      JOIN erp_accounting_correction correction ON correction.entry_id = entry.id AND correction.status = 'APPROVED'
        AND correction.company_id = batch.company_id AND correction.branch_id = batch.branch_id
      LEFT JOIN erp_ledger_entry posted ON posted.id = correction.posted_entry_id
        AND posted.company_id = correction.company_id AND posted.branch_id = correction.branch_id
      WHERE batch.company_id = $1 AND batch.branch_id = $2
        AND ($3::date IS NULL OR batch.period >= $3) AND ($4::date IS NULL OR batch.period <= $4)
        AND ($5::text IS NULL OR batch.currency = $5)
    ), reversal_groups AS (
      SELECT to_char(period, 'YYYY-MM') AS period, currency, count(*)::text AS total,
        count(*) FILTER (WHERE status = 'MATCHED')::text AS matched,
        count(*) FILTER (WHERE status = 'DIVERGENT')::text AS divergent,
        count(*) FILTER (WHERE status = 'MISSING_ENTRY')::text AS "missingEntry"
      FROM reversal_checks GROUP BY reversal_checks.period, currency
    ), reversal_issues AS (
      SELECT id, reference, to_char(period, 'YYYY-MM') AS period, currency, "correctionId", "reversalPeriod", status, reviewed_at
      FROM reversal_checks WHERE status <> 'MATCHED'
      ORDER BY reviewed_at DESC, id DESC LIMIT $6
    )`;

export async function readOpeningBalanceCoverage(db, actor, { periodFrom, periodTo, currency, amounts, reversals } = {}) {
  requireRole(actor, ['controller', 'accounting_manager']);
  const periodFilters = openingPeriodFilters(periodFrom, periodTo, currency);
  if (amounts !== undefined && amounts !== '1') {
    fail(400, 'Use amounts=1 para conferir os valores de abertura.', 'INVALID_ACCOUNTING_OPENING_COVERAGE_AMOUNTS');
  }
  if (reversals !== undefined && reversals !== '1') {
    fail(400, 'Use reversals=1 para conferir os estornos de abertura.', 'INVALID_ACCOUNTING_OPENING_COVERAGE_REVERSALS');
  }
  const includeReversals = reversals === '1';
  const { rows: [report] } = await db.query(`
    WITH classified AS (
      SELECT batch.id, batch.reference, batch.period, batch.currency, batch.created_at,
        compared.expected_debit, compared.expected_credit, compared.posted_debit, compared.posted_credit,
        CASE
          WHEN batch.status <> 'APPLIED' THEN batch.status
          WHEN entry.id IS NULL THEN 'MISSING_ENTRY'
          WHEN ROW(entry.source_reference, entry.period, entry.currency, date_trunc('milliseconds', entry.occurred_at))
            IS DISTINCT FROM ROW(batch.reference, batch.period, batch.currency, date_trunc('milliseconds', batch.effective_at))
            OR compared.divergent THEN 'DIVERGENT'
          ELSE 'MATCHED'
        END AS status,
        EXISTS (SELECT 1 FROM erp_accounting_correction correction
          WHERE correction.entry_id = entry.id AND correction.status = 'APPROVED'
            AND correction.company_id = batch.company_id AND correction.branch_id = batch.branch_id) AS reversed
      FROM erp_accounting_opening batch ${openingLedgerJoin}
      LEFT JOIN LATERAL (
        SELECT bool_or(expected.account IS NULL OR posted.account IS NULL OR posted.line_count <> 1
                 OR ROW(posted.debit, posted.credit) IS DISTINCT FROM ROW(expected."debitMinor", expected."creditMinor")) AS divergent,
          sum(expected."debitMinor") AS expected_debit, sum(expected."creditMinor") AS expected_credit,
          sum(posted.debit) AS posted_debit, sum(posted.credit) AS posted_credit
        FROM jsonb_to_recordset(batch.lines) expected(account text, "debitMinor" bigint, "creditMinor" bigint)
        FULL JOIN (
          SELECT account, count(*) AS line_count, sum(debit_minor) AS debit, sum(credit_minor) AS credit
          FROM erp_ledger_line WHERE entry_id = entry.id GROUP BY account
        ) posted USING (account)
        WHERE batch.status = 'APPLIED' AND (entry.id IS NOT NULL OR $7::boolean)
      ) compared ON true
      WHERE batch.company_id = $1 AND batch.branch_id = $2
        AND ($3::date IS NULL OR batch.period >= $3) AND ($4::date IS NULL OR batch.period <= $4)
        AND ($5::text IS NULL OR batch.currency = $5)
    ), groups AS (
      SELECT to_char(period, 'YYYY-MM') AS period, currency, count(*)::text AS total,
        count(*) FILTER (WHERE status = 'DRAFT')::text AS pending,
        count(*) FILTER (WHERE status = 'REJECTED')::text AS rejected,
        count(*) FILTER (WHERE status = 'MATCHED')::text AS matched,
        count(*) FILTER (WHERE status = 'DIVERGENT')::text AS divergent,
        count(*) FILTER (WHERE status = 'MISSING_ENTRY')::text AS "missingEntry",
        count(*) FILTER (WHERE reversed)::text AS reversed,
        coalesce(sum(expected_debit), 0)::text AS "expectedDebitMinor",
        coalesce(sum(expected_credit), 0)::text AS "expectedCreditMinor",
        coalesce(sum(posted_debit), 0)::text AS "postedDebitMinor",
        coalesce(sum(posted_credit), 0)::text AS "postedCreditMinor",
        (coalesce(sum(posted_debit), 0) - coalesce(sum(expected_debit), 0))::text AS "debitDeltaMinor",
        (coalesce(sum(posted_credit), 0) - coalesce(sum(expected_credit), 0))::text AS "creditDeltaMinor"
      FROM classified GROUP BY classified.period, currency
    ), issues AS (
      SELECT id, reference, to_char(period, 'YYYY-MM') AS period, currency, status, created_at,
        coalesce(expected_debit, 0)::text AS "expectedDebitMinor",
        coalesce(expected_credit, 0)::text AS "expectedCreditMinor",
        coalesce(posted_debit, 0)::text AS "postedDebitMinor",
        coalesce(posted_credit, 0)::text AS "postedCreditMinor",
        (coalesce(posted_debit, 0) - coalesce(expected_debit, 0))::text AS "debitDeltaMinor",
        (coalesce(posted_credit, 0) - coalesce(expected_credit, 0))::text AS "creditDeltaMinor"
      FROM classified WHERE status IN ('DIVERGENT', 'MISSING_ENTRY') ORDER BY created_at DESC, id DESC LIMIT $6
    ) ${includeReversals ? openingReversalCoverage : ''}
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(groups) ORDER BY period DESC, currency) FROM groups), '[]') AS groups,
      coalesce((SELECT jsonb_agg(to_jsonb(issues) - 'created_at' ORDER BY created_at DESC, id DESC) FROM issues), '[]') AS issues
      ${includeReversals ? `,
        coalesce((SELECT jsonb_agg(to_jsonb(reversal_groups) ORDER BY period DESC, currency) FROM reversal_groups), '[]') AS "reversalGroups",
        coalesce((SELECT jsonb_agg(to_jsonb(reversal_issues) - 'reviewed_at' ORDER BY reviewed_at DESC, id DESC)
          FROM reversal_issues), '[]') AS "reversalIssues"` : ''}`,
  [actor.companyId, actor.branchId, ...periodFilters, issueSampleSize + 1, amounts === '1']);
  const expose = ({ expectedDebitMinor, expectedCreditMinor, postedDebitMinor, postedCreditMinor, debitDeltaMinor, creditDeltaMinor, ...row }) =>
    amounts === '1' ? { ...row, amounts: { expectedDebitMinor, expectedCreditMinor, postedDebitMinor, postedCreditMinor, debitDeltaMinor, creditDeltaMinor } } : row;
  return { schemaVersion: 1, filters: { periodFrom: periodFrom ?? null, periodTo: periodTo ?? null, currency: currency ?? null,
    ...(amounts === '1' ? { amounts: '1' } : {}), ...(includeReversals ? { reversals: '1' } : {}) },
    groups: report.groups.map(expose), issues: report.issues.slice(0, issueSampleSize).map(expose), issuesTruncated: report.issues.length > issueSampleSize,
    ...(includeReversals ? { reversalGroups: report.reversalGroups,
      reversalIssues: report.reversalIssues.slice(0, issueSampleSize), reversalIssuesTruncated: report.reversalIssues.length > issueSampleSize } : {}) };
}

export async function listCorrectedOpeningSources(db, actor) {
  requireRole(actor, ['controller', 'accounting_manager']);
  const limit = 100;
  const { rows } = await db.query(`
    SELECT correction.id, correction.source_reference AS "sourceReference",
      to_char(correction.period, 'YYYY-MM') AS period, correction.currency
    FROM erp_accounting_correction correction
    WHERE correction.company_id = $1 AND correction.branch_id = $2 AND correction.status = 'APPROVED'
      AND NOT EXISTS (SELECT 1 FROM erp_accounting_opening replacement
        WHERE replacement.correction_id = correction.id AND replacement.status <> 'REJECTED')
    ORDER BY correction.reviewed_at DESC, correction.id DESC LIMIT $3`, [actor.companyId, actor.branchId, limit + 1]);
  return { sources: rows.slice(0, limit), truncated: rows.length > limit };
}

export async function createOpeningBalance(client, actor, payload) {
  requireRole(actor, ['controller']);
  const batch = parseBatch(payload);
  const { correctionId = null } = payload;
  if (correctionId !== null && (typeof correctionId !== 'string' || !uuid.test(correctionId))) {
    fail(400, 'Informe um identificador de estorno válido.', 'INVALID_ACCOUNTING_OPENING_CORRECTION');
  }
  await validatePostingAccounts(client, actor, batch.lines);
  const { rows: [created] } = await client.query(
    `INSERT INTO erp_accounting_opening (id, company_id, branch_id, reference, period, currency, lines, created_by, correction_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING RETURNING ${columns}`,
    [randomUUID(), actor.companyId, actor.branchId, batch.reference, `${batch.period}-01`, batch.currency, JSON.stringify(batch.lines), actor.id, correctionId],
  ).catch(error => {
    if (error.constraint === 'erp_accounting_opening_replacement_source') {
      fail(422, 'Selecione um estorno aprovado da filial e informe a mesma moeda em competência igual ou posterior.', 'ACCOUNTING_OPENING_CORRECTION_INELIGIBLE');
    }
    if (error.constraint === 'erp_accounting_opening_live_replacement') {
      fail(409, 'O estorno já tem um saldo corrigido em revisão ou aplicado.', 'ACCOUNTING_OPENING_REPLACEMENT_EXISTS');
    }
    throw error;
  });
  if (!created) fail(409, 'A referência do lote já está cadastrada nesta filial.', 'ACCOUNTING_OPENING_REFERENCE_EXISTS');
  return created;
}

export async function actOnOpeningBalance(client, actor, id, action, { reason }) {
  requireRole(actor, ['accounting_manager']);
  if (!['apply', 'reject'].includes(action)) fail(400, 'Ação de abertura inválida.', 'INVALID_ACCOUNTING_OPENING_ACTION');
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Lote de abertura não encontrado.', 'ACCOUNTING_OPENING_NOT_FOUND');
  const decision = boundedText(reason, 400, 'a justificativa da decisão');
  const scope = [actor.companyId, actor.branchId, id];
  const { rows: [batch] } = await client.query(
    `SELECT ${columns} FROM erp_accounting_opening WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, scope,
  );
  if (!batch) fail(404, 'Lote de abertura não encontrado.', 'ACCOUNTING_OPENING_NOT_FOUND');
  if (batch.createdBy === actor.id) fail(403, 'O responsável pela preparação não pode decidir o próprio lote.', 'ACCOUNTING_OPENING_SEGREGATION');
  if (batch.status !== 'DRAFT') fail(409, 'O lote já recebeu uma decisão.', 'ACCOUNTING_OPENING_INVALID_STATE');

  const apply = action === 'apply';
  let effectiveAt = null;
  if (apply) {
    await validatePostingAccounts(client, actor, batch.lines);
    const { rows: [policy] } = await client.query(
      `SELECT $2::date::timestamp AT TIME ZONE time_zone AS effective
       FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE`, [actor.companyId, `${batch.period}-01`],
    );
    if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
    effectiveAt = policy.effective.toISOString();
    await postJournalDelta(client, actor, {
      module: 'opening_balance', documentId: id,
      entries: [{ id, sourceType: 'opening_balance', sourceId: batch.reference,
        occurredAt: effectiveAt, currency: batch.currency, lines: batch.lines }],
    });
  }
  const { rows: [updated] } = await client.query(
    `UPDATE erp_accounting_opening SET status = $4, decided_by = $5, decided_at = clock_timestamp(),
       reason = $6, effective_at = $7 WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
    [...scope, apply ? 'APPLIED' : 'REJECTED', actor.id, decision, effectiveAt],
  ).catch(error => {
    if (error.code === '23505' && error.constraint === 'erp_accounting_opening_applied_currency') {
      fail(409, 'A filial já tem um lote de abertura aplicado nesta moeda.', 'ACCOUNTING_OPENING_ALREADY_APPLIED');
    }
    throw error;
  });
  return updated;
}
