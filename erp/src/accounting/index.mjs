import { isDeepStrictEqual } from 'node:util';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readRoles = new Set(['controller', 'accounting_manager']);
const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const entryModules = new Set(['purchase', 'sales', 'opening_balance', 'correction', 'depreciation', 'asset_acquisition',
  'asset_disposal', 'result_closing', 'project_indirect_cost', 'inventory_adjustment']);
const ledgerEntryKinds = new Set(['UNREVERSED', 'REVERSED', 'REVERSAL']);
const documentIdFormat = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const maxLedgerAmount = BigInt(Number.MAX_SAFE_INTEGER);

function periodDate(period) {
  if (typeof period !== 'string' || period.length !== 7 || !periodFormat.test(period)) {
    fail(400, 'Informe o período no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
  return `${period}-01`;
}

function monthNumber(period) {
  return Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1;
}

function requireRead(actor) {
  if (!readRoles.has(actor.role)) fail(403, 'Perfil sem acesso à contabilidade.', 'ACCOUNTING_ACCESS_DENIED');
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function exactAmount(value, acceptsText) {
  return (Number.isSafeInteger(value) && value >= 0) || (acceptsText && typeof value === 'string'
    && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= maxLedgerAmount);
}

function normalizeEntry(entry, acceptsText) {
  const { id, currency, occurredAt, lines, reversalOf = null } = entry;
  const sourceType = entry.sourceType ?? entry.kind;
  const sourceReference = entry.sourceId ?? entry.reference;
  if (!nonempty(id) || !nonempty(sourceType) || !nonempty(sourceReference)
    || !/^[A-Z]{3}$/.test(currency) || !nonempty(occurredAt) || !Number.isFinite(Date.parse(occurredAt))
    || !Array.isArray(lines) || lines.length < 2 || (reversalOf !== null && !nonempty(reversalOf))) {
    fail(500, 'Lançamento contábil inválido.', 'INVALID_JOURNAL_ENTRY');
  }

  let debits = 0n;
  let credits = 0n;
  for (const { account, debitMinor, creditMinor } of lines) {
    if (!nonempty(account) || !exactAmount(debitMinor, acceptsText) || !exactAmount(creditMinor, acceptsText)
      || (BigInt(debitMinor) > 0n) === (BigInt(creditMinor) > 0n)) {
      fail(500, 'Linha contábil inválida.', 'INVALID_JOURNAL_LINE');
    }
    debits += BigInt(debitMinor);
    credits += BigInt(creditMinor);
  }
  if (debits !== credits) fail(500, 'Lançamento contábil desbalanceado.', 'UNBALANCED_JOURNAL');
  return { id, currency, occurredAt, lines, reversalOf, sourceType, sourceReference };
}

async function ensurePeriod(client, companyId, date) {
  await client.query(
    'INSERT INTO erp_accounting_period (company_id, period) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [companyId, date],
  );
}

export async function postJournalDelta(client, actor, { module, documentId, previousEntries = [], entries }) {
  if (!entryModules.has(module) || !Array.isArray(entries) || entries.length < previousEntries.length
    || previousEntries.some((entry, index) => !isDeepStrictEqual(entry, entries[index]))) {
    fail(500, 'O histórico contábil deve ser preservado.', 'JOURNAL_HISTORY_CHANGE');
  }

  const acceptsText = module === 'result_closing' || module === 'inventory_adjustment';
  const pending = entries.slice(previousEntries.length).map(entry => normalizeEntry(entry, acceptsText));
  if (pending.length === 0) return;

  await lockBranchLedger(client, actor);
  const periods = await client.query(
    `SELECT to_char(date_trunc('month', entry.timestamp AT TIME ZONE policy.time_zone), 'YYYY-MM-DD') AS period
     FROM erp_accounting_policy policy
     CROSS JOIN unnest($2::timestamptz[]) WITH ORDINALITY AS entry(timestamp, ordinal)
     WHERE policy.company_id = $1 ORDER BY entry.ordinal`,
    [actor.companyId, pending.map(entry => entry.occurredAt)],
  );
  if (periods.rowCount !== pending.length) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');

  for (const period of [...new Set(periods.rows.map(row => row.period))].sort()) {
    await ensurePeriod(client, actor.companyId, period);
    const { rows: [row] } = await client.query(
      'SELECT status FROM erp_accounting_period WHERE company_id = $1 AND period = $2 FOR SHARE',
      [actor.companyId, period],
    );
    if (row.status === 'CLOSED') fail(409, `O período contábil ${period.slice(0, 7)} está fechado.`, 'ACCOUNTING_PERIOD_CLOSED');
  }

  for (const [index, entry] of pending.entries()) {
    const { rows: [posted] } = await client.query(
      `INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
                                    source_type, source_reference, reversal_of, currency, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [actor.companyId, actor.branchId, periods.rows[index].period, module, documentId, entry.id,
        entry.sourceType, entry.sourceReference, entry.reversalOf, entry.currency, entry.occurredAt],
    );
    await client.query(
      `INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
       SELECT $1, line.ordinal, line.account, line.debit, line.credit
       FROM unnest($2::text[], $3::bigint[], $4::bigint[]) WITH ORDINALITY AS line(account, debit, credit, ordinal)`,
      [posted.id, entry.lines.map(line => line.account), entry.lines.map(line => line.debitMinor),
        entry.lines.map(line => line.creditMinor)],
    );
  }
}

export async function lockBranchLedger(client, actor, exclusive = false) {
  const lock = exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared';
  await client.query(`SELECT ${lock}(115181, hashtext($1))`, [JSON.stringify([actor.companyId, actor.branchId])]);
}

export async function changePeriod(client, actor, { period, action, reason }) {
  if (actor.role !== 'accounting_manager') {
    fail(403, 'Somente a gestão contábil pode alterar o período.', 'ACCOUNTING_ACCESS_DENIED');
  }
  const date = periodDate(period);
  if (!['close', 'reopen'].includes(action) || !nonempty(reason) || reason.trim().length > 400) {
    fail(400, 'Informe uma ação válida e uma justificativa de até 400 caracteres.', 'INVALID_ACCOUNTING_PERIOD_ACTION');
  }
  const status = action === 'close' ? 'CLOSED' : 'OPEN';
  await ensurePeriod(client, actor.companyId, date);
  const updated = await client.query(
    `UPDATE erp_accounting_period SET status = $3
     WHERE company_id = $1 AND period = $2 AND status <> $3`,
    [actor.companyId, date, status],
  );
  if (!updated.rowCount) fail(409, 'O período já está no estado solicitado.', 'ACCOUNTING_PERIOD_UNCHANGED');
  await client.query(
    'INSERT INTO erp_accounting_period_action (company_id, period, actor_id, action, reason) VALUES ($1, $2, $3, $4, $5)',
    [actor.companyId, date, actor.id, action, reason.trim()],
  );
  return { period, status };
}

function periodFilters({ status, from, to, action, actionFrom, actionTo } = {}) {
  if (status !== undefined && status !== 'OPEN' && status !== 'CLOSED') {
    fail(400, 'Informe uma situação válida para consultar as competências contábeis.', 'INVALID_ACCOUNTING_PERIOD_STATUS');
  }
  const fromDate = from === undefined ? null : periodDate(from);
  const toDate = to === undefined ? null : periodDate(to);
  if (fromDate && toDate && fromDate > toDate) {
    fail(400, 'Informe as competências inicial e final em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  }
  if (action !== undefined && !['close', 'reopen'].includes(action)) {
    fail(400, 'Informe uma ação válida no histórico da competência.', 'INVALID_ACCOUNTING_PERIOD_HISTORY_ACTION');
  }
  if ((actionFrom !== undefined && !isBusinessDate(actionFrom)) || (actionTo !== undefined && !isBusinessDate(actionTo))
    || (actionFrom && actionTo && actionFrom > actionTo)) {
    fail(400, 'Informe um intervalo válido para a data da ação em UTC.', 'INVALID_ACCOUNTING_PERIOD_HISTORY_RANGE');
  }
  const filters = Object.fromEntries(Object.entries({ status, from, to, action, actionFrom, actionTo })
    .filter(([, value]) => value !== undefined));
  return { filters, parameters: [status ?? null, fromDate, toDate, action ?? null, actionFrom ?? null, actionTo ?? null] };
}

const periodScope = `period.company_id = $1 AND ($2::text IS NULL OR period.status = $2)
  AND ($3::date IS NULL OR period.period >= $3) AND ($4::date IS NULL OR period.period <= $4)
  AND (($5::text IS NULL AND $6::date IS NULL AND $7::date IS NULL) OR EXISTS (
    SELECT 1 FROM erp_accounting_period_action matching
    WHERE matching.company_id = period.company_id AND matching.period = period.period
      AND ($5::text IS NULL OR matching.action = $5)
      AND ($6::date IS NULL OR matching.occurred_at >= ($6::date::timestamp AT TIME ZONE 'UTC'))
      AND ($7::date IS NULL OR matching.occurred_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ))`;

export async function listPeriods(pool, actor, selection) {
  requireRead(actor);
  const { parameters } = periodFilters(selection);
  const { rows } = await pool.query(
    `SELECT to_char(period.period, 'YYYY-MM') AS period, period.status
     FROM erp_accounting_period period WHERE ${periodScope}
     ORDER BY period.period DESC`, [actor.companyId, ...parameters],
  );
  return rows;
}

export async function exportAccountingPeriods(pool, actor, selection) {
  requireRead(actor);
  const { parameters, filters } = periodFilters(selection);
  const { rows } = await pool.query(
    `SELECT to_char(period.period, 'YYYY-MM') AS period, period.status,
       coalesce(jsonb_agg(jsonb_build_object('id', event.id::text, 'action', event.action,
         'actorId', event.actor_id, 'reason', event.reason, 'occurredAt', event.occurred_at) ORDER BY event.id)
         FILTER (WHERE event.id IS NOT NULL), '[]'::jsonb) AS history
     FROM erp_accounting_period period
     LEFT JOIN erp_accounting_period_action event USING (company_id, period)
     WHERE ${periodScope}
     GROUP BY period.period, period.status ORDER BY period.period DESC`, [actor.companyId, ...parameters],
  );
  return { schemaVersion: 1, ...(Object.keys(filters).length ? { filters } : {}), periods: rows };
}

async function readLedger(pool, actor, {
  period, module, sourceReference, sourceEntryId, account, currency, documentId, entryKind, occurredFrom, occurredTo, cursor, limit,
  minPostingMinor, maxPostingMinor, asOf,
} = {}) {
  requireRead(actor);
  const date = periodDate(period);
  if (module !== undefined && !entryModules.has(module)) {
    fail(400, 'Informe um módulo válido para consultar o razão.', 'INVALID_ACCOUNTING_LEDGER_MODULE');
  }
  const reference = typeof sourceReference === 'string' ? sourceReference.trim() : '';
  if (sourceReference !== undefined && (!reference || reference.length > 200 || reference.includes('\0'))) {
    fail(400, 'Informe até 200 caracteres da referência de origem.', 'INVALID_ACCOUNTING_LEDGER_REFERENCE');
  }
  const sourceId = typeof sourceEntryId === 'string' ? sourceEntryId.trim() : '';
  if (sourceEntryId !== undefined && (!sourceId || sourceId.length > 200 || /[\u0000-\u001f\u007f]/.test(sourceId))) {
    fail(400, 'Informe o identificador completo do lançamento de origem.', 'INVALID_ACCOUNTING_LEDGER_SOURCE_ENTRY');
  }
  if ((occurredFrom !== undefined && !isBusinessDate(occurredFrom)) || (occurredTo !== undefined && !isBusinessDate(occurredTo))
      || (occurredFrom && occurredTo && occurredFrom > occurredTo)) {
    fail(400, 'Informe um intervalo válido de datas dos lançamentos em UTC.', 'INVALID_ACCOUNTING_LEDGER_OCCURRENCE_RANGE');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_ACCOUNTING_LEDGER_CUTOFF');
  }
  const accountCode = typeof account === 'string' ? account.trim() : '';
  if (account !== undefined && (!accountCode || accountCode.length > 120 || /[\u0000-\u001f\u007f]/.test(accountCode))) {
    fail(400, 'Informe o código completo da conta contábil.', 'INVALID_ACCOUNTING_LEDGER_ACCOUNT');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe uma moeda com três letras maiúsculas.', 'INVALID_ACCOUNTING_LEDGER_CURRENCY');
  }
  const hasPostingRange = minPostingMinor !== undefined || maxPostingMinor !== undefined;
  const validBound = value => value === undefined || (typeof value === 'string' && value === value.trim() && /^(0|[1-9][0-9]{0,29})$/.test(value));
  if ((hasPostingRange && currency === undefined) || !validBound(minPostingMinor) || !validBound(maxPostingMinor)
    || (minPostingMinor !== undefined && maxPostingMinor !== undefined && BigInt(minPostingMinor) > BigInt(maxPostingMinor))) {
    fail(400, 'Informe a moeda e limites inteiros de até 30 dígitos em ordem crescente.', 'INVALID_ACCOUNTING_LEDGER_POSTING_RANGE');
  }
  if (documentId !== undefined && (typeof documentId !== 'string' || documentId.length !== 36 || !documentIdFormat.test(documentId))) {
    fail(400, 'Informe o UUID completo do documento.', 'INVALID_ACCOUNTING_LEDGER_DOCUMENT');
  }
  if (entryKind !== undefined && !ledgerEntryKinds.has(entryKind)) {
    fail(400, 'Informe uma situação de estorno válida.', 'INVALID_ACCOUNTING_LEDGER_ENTRY_KIND');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor !== cursor.trim()
    || !/^[1-9]\d{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Informe um cursor válido do razão.', 'INVALID_ACCOUNTING_LEDGER_CURSOR');
  }
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit ?? 50;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite entre 1 e 100 lançamentos.', 'INVALID_ACCOUNTING_LEDGER_LIMIT');
  }
  const paged = cursor !== undefined || limit !== undefined;
  const { rows: [result] } = await pool.query(
    `WITH boundary AS (SELECT (($17::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at), scoped AS (
       SELECT entry.* FROM erp_ledger_entry entry
       CROSS JOIN boundary
       WHERE company_id = $1 AND branch_id = $2 AND period = $3
         AND (ends_at IS NULL OR entry.occurred_at < ends_at)
         AND ($4::text IS NULL OR entry.module = $4)
         AND ($5::text IS NULL OR strpos(entry.source_reference COLLATE "C", $5) > 0)
         AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM erp_ledger_line candidate
           WHERE candidate.entry_id = entry.id AND candidate.account COLLATE "C" = $6))
         AND ($7::text IS NULL OR entry.currency = $7)
         AND ($10::uuid IS NULL OR entry.document_id = $10)
         AND ($12::text IS NULL OR entry.source_entry_id COLLATE "C" = $12)
         AND ($13::date IS NULL OR entry.occurred_at >= ($13::date::timestamp AT TIME ZONE 'UTC'))
         AND ($14::date IS NULL OR entry.occurred_at < (($14::date + 1)::timestamp AT TIME ZONE 'UTC'))
         AND (($15::numeric IS NULL AND $16::numeric IS NULL) OR EXISTS (
           SELECT 1 FROM erp_ledger_line posting WHERE posting.entry_id = entry.id
           HAVING ($15::numeric IS NULL OR sum(posting.debit_minor) >= $15)
              AND ($16::numeric IS NULL OR sum(posting.debit_minor) <= $16)
         ))
         AND CASE WHEN $11::text IS NULL THEN true WHEN $11 = 'REVERSAL' THEN entry.reversal_of IS NOT NULL
           ELSE entry.reversal_of IS NULL AND (($11 = 'REVERSED') = EXISTS (
             SELECT 1 FROM erp_ledger_entry reversal
             WHERE (reversal.company_id, reversal.branch_id, reversal.module, reversal.document_id, reversal.reversal_of) =
               (entry.company_id, entry.branch_id, entry.module, entry.document_id, entry.source_entry_id)
               AND reversal.period <= entry.period
               AND (ends_at IS NULL OR reversal.occurred_at < ends_at)
           )) END
     ), anchor AS (
       SELECT id, occurred_at FROM erp_ledger_entry CROSS JOIN boundary
       WHERE company_id = $1 AND branch_id = $2 AND period = $3 AND id = $8::bigint
         AND (ends_at IS NULL OR occurred_at < ends_at)
     ), page AS (
       SELECT entry.* FROM scoped entry
       WHERE ($8::bigint IS NULL OR (entry.occurred_at, entry.id) > (SELECT occurred_at, id FROM anchor))
         AND EXISTS (SELECT 1 FROM erp_ledger_line line WHERE line.entry_id = entry.id)
       ORDER BY occurred_at, id LIMIT $9
     ), details AS (
       SELECT entry.id, entry.occurred_at, jsonb_build_object(
         'id', entry.id::text, 'module', entry.module, 'documentId', entry.document_id, 'sourceEntryId', entry.source_entry_id,
         'sourceType', entry.source_type, 'sourceReference', entry.source_reference, 'reversalOf', entry.reversal_of,
         'currency', entry.currency, 'occurredAt', to_char(entry.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'lines', jsonb_agg(jsonb_build_object('account', line.account, 'debitMinor', line.debit_minor::text,
                   'creditMinor', line.credit_minor::text) ORDER BY line.line_number)
       ) AS data
       FROM page entry JOIN erp_ledger_line line ON line.entry_id = entry.id
       GROUP BY entry.id, entry.occurred_at, entry.module, entry.document_id, entry.source_entry_id, entry.source_type,
                entry.source_reference, entry.reversal_of, entry.currency
     ), totals AS (
       SELECT entry.currency, line.account, sum(line.debit_minor)::text AS "debitMinor",
              sum(line.credit_minor)::text AS "creditMinor", (sum(line.debit_minor) - sum(line.credit_minor))::text AS "netMinor"
       FROM scoped entry JOIN erp_ledger_line line ON line.entry_id = entry.id
       GROUP BY entry.currency, line.account
     )
     SELECT coalesce((SELECT jsonb_agg(data ORDER BY occurred_at, id) FROM details), '[]') AS entries,
            coalesce((SELECT jsonb_agg(to_jsonb(totals) ORDER BY currency, account) FROM totals), '[]') AS balances,
            ($8::bigint IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
            CASE WHEN $9::integer IS NOT NULL THEN (SELECT count(*)::text FROM scoped entry
              WHERE EXISTS (SELECT 1 FROM erp_ledger_line line WHERE line.entry_id = entry.id)) END AS total`,
    [actor.companyId, actor.branchId, date, module ?? null, reference || null, accountCode || null, currency ?? null,
      cursor ?? null, paged ? size + 1 : null, documentId ?? null, entryKind ?? null,
      sourceId || null, occurredFrom ?? null, occurredTo ?? null, minPostingMinor ?? null, maxPostingMinor ?? null, asOf ?? null],
  );
  if (!result.cursorFound) fail(400, 'Informe um cursor da filial e competência consultadas.', 'INVALID_ACCOUNTING_LEDGER_CURSOR');
  const entries = paged ? result.entries.slice(0, size) : result.entries;
  const pagination = paged ? { total: result.total, nextCursor: result.entries.length > size ? entries.at(-1).id : null } : {};
  const filters = { period, module: module ?? null, sourceReference: reference || null,
    ...(sourceEntryId === undefined ? {} : { sourceEntryId: sourceId }),
    ...(occurredFrom === undefined ? {} : { occurredFrom }), ...(occurredTo === undefined ? {} : { occurredTo }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(account === undefined ? {} : { account: accountCode }), ...(currency === undefined ? {} : { currency }),
    ...(documentId === undefined ? {} : { documentId: documentId.toLowerCase() }), ...(entryKind === undefined ? {} : { entryKind }),
    ...(minPostingMinor === undefined ? {} : { minPostingMinor }), ...(maxPostingMinor === undefined ? {} : { maxPostingMinor }),
    ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit: size }) };
  return { result: { entries, balances: result.balances, ...pagination, ...(asOf === undefined ? {} : { asOf }) }, filters };
}

export async function listLedger(db, actor, selection) {
  return (await readLedger(db, actor, selection)).result;
}

export async function exportLedger(db, actor, selection) {
  const { result, filters } = await readLedger(db, actor, selection);
  return { schemaVersion: 1, ...result, filters };
}

function validateTrialBalanceCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_TRIAL_BALANCE_CUTOFF');
  }
}

export async function listPeriodBalances(pool, actor, { period, asOf } = {}) {
  requireRead(actor);
  validateTrialBalanceCutoff(asOf);
  const report = await readPeriodBalances(pool, actor, period, asOf);
  return { ...report, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportPeriodBalances(db, actor, filters) {
  return { schemaVersion: 1, ...await listPeriodBalances(db, actor, filters) };
}

async function readPeriodBalances(pool, actor, period, asOf) {
  const date = periodDate(period);
  const { rows: balances } = await pool.query(
    `WITH totals AS (
       SELECT entry.currency, line.account,
         coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE entry.period < $3), 0) AS previous,
         coalesce(sum(line.debit_minor - line.credit_minor)
           FILTER (WHERE entry.period = $3 AND entry.module = 'opening_balance'), 0) AS adjustment,
         coalesce(sum(line.debit_minor) FILTER (WHERE entry.period = $3 AND entry.module <> 'opening_balance'), 0) AS debit,
         coalesce(sum(line.credit_minor) FILTER (WHERE entry.period = $3 AND entry.module <> 'opening_balance'), 0) AS credit
       FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
       WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= $3
         AND ($4::date IS NULL OR entry.occurred_at < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))
       GROUP BY entry.currency, line.account
     )
     SELECT currency, account, previous::text AS "previousMinor", adjustment::text AS "openingAdjustmentMinor",
            (previous + adjustment)::text AS "openingMinor", debit::text AS "debitMinor", credit::text AS "creditMinor",
            (debit - credit)::text AS "movementMinor", (previous + adjustment + debit - credit)::text AS "closingMinor"
     FROM totals ORDER BY currency, account`,
    [actor.companyId, actor.branchId, date, asOf ?? null],
  );
  return { period, balances };
}

export async function comparePeriodBalances(db, actor, { from, to, asOf } = {}) {
  requireRead(actor);
  if (periodDate(from) > periodDate(to)) {
    fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  }
  const previous = await listPeriodBalances(db, actor, { period: from, asOf });
  const current = from === to ? previous : await listPeriodBalances(db, actor, { period: to, asOf });
  const pairs = new Map();
  for (const { currency, account, closingMinor } of previous.balances) {
    pairs.set(JSON.stringify([currency, account]), { currency, account, fromClosingMinor: closingMinor, toClosingMinor: '0' });
  }
  for (const { currency, account, closingMinor } of current.balances) {
    const key = JSON.stringify([currency, account]);
    const pair = pairs.get(key) ?? { currency, account, fromClosingMinor: '0' };
    pairs.set(key, { ...pair, toClosingMinor: closingMinor });
  }
  const balances = [...pairs.values()].sort((left, right) =>
    left.currency.localeCompare(right.currency) || left.account.localeCompare(right.account))
    .map(pair => ({ ...pair, changeMinor: String(BigInt(pair.toClosingMinor) - BigInt(pair.fromClosingMinor)) }));
  return { from, to, balances, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportPeriodBalanceComparison(db, actor, filters) {
  const comparison = await comparePeriodBalances(db, actor, filters);
  return { schemaVersion: 1, ...comparison };
}

const balanceFields = ['previousMinor', 'openingAdjustmentMinor', 'openingMinor', 'debitMinor', 'creditMinor', 'movementMinor', 'closingMinor'];

async function chartForBalances(db, actor, balances, extraAccount) {
  const accounts = [...new Set(balances.map(row => row.account))];
  if (extraAccount && !accounts.includes(extraAccount)) accounts.push(extraAccount);
  if (!accounts.length) return new Map();
  const { rows } = await db.query(`SELECT code, type, postable, active FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[])`, [actor.companyId, accounts]);
  return new Map(rows.map(row => [row.code, row]));
}

export async function summarizePeriodBalancesByType(db, actor, { period, asOf } = {}) {
  const { balances } = await listPeriodBalances(db, actor, { period, asOf });
  const chart = await chartForBalances(db, actor, balances);
  const totals = new Map();
  const unclassifiedAccounts = [];
  for (const balance of balances) {
    const { account, currency } = balance;
    const type = chart.get(account)?.type ?? 'UNCLASSIFIED';
    if (type === 'UNCLASSIFIED') unclassifiedAccounts.push({ account, currency });
    const key = `${currency}:${type}`;
    let group = totals.get(key);
    if (!group) {
      group = { type, currency, accountCount: 0, amounts: Object.fromEntries(balanceFields.map(field => [field, 0n])) };
      totals.set(key, group);
    }
    group.accountCount += 1;
    for (const field of balanceFields) group.amounts[field] += BigInt(balance[field]);
  }
  const groups = [...totals.values()]
    .sort((left, right) => left.currency.localeCompare(right.currency) || left.type.localeCompare(right.type))
    .map(({ amounts, ...group }) => ({ ...group, ...Object.fromEntries(balanceFields.map(field => [field, String(amounts[field])])) }));
  return { period, groups, unclassifiedAccounts, ...(asOf === undefined ? {} : { asOf, accountBasis: 'CURRENT_CHART' }) };
}

export async function exportPeriodBalancesByType(db, actor, filters) {
  const summary = await summarizePeriodBalancesByType(db, actor, filters);
  return { schemaVersion: 1, ...summary };
}

function incomeStatementFilters(currency, account, asOf) {
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_INCOME_STATEMENT_CURRENCY');
  }
  const selectedAccount = typeof account === 'string' ? account.trim().toUpperCase() : '';
  if (account !== undefined && !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(selectedAccount)) {
    fail(400, 'Informe o código completo da conta contábil.', 'INVALID_INCOME_STATEMENT_ACCOUNT');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_INCOME_STATEMENT_CUTOFF');
  }
  return { currency: currency ?? null, ...(selectedAccount ? { account: selectedAccount } : {}),
    ...(asOf === undefined ? {} : { asOf }) };
}

async function incomeStatementMovements(db, actor, { from, to, currency, account, breakdown, asOf }) {
  const dimensions = {
    period: { column: ", to_char(entry.period, 'YYYY-MM') AS period", grouping: ', ROLLUP(entry.period)' },
    module: { column: ', entry.module', grouping: ', ROLLUP(entry.module)' },
    periodAndModule: { column: ", to_char(entry.period, 'YYYY-MM') AS period, entry.module",
      grouping: ', GROUPING SETS ((), (entry.period), (entry.module))' },
  };
  const { column = '', grouping = '' } = dimensions[breakdown] ?? {};
  const { rows: movements } = await db.query(`SELECT entry.currency, line.account, chart.type,
      sum(line.debit_minor)::text AS "debitMinor", sum(line.credit_minor)::text AS "creditMinor"${column}
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    LEFT JOIN erp_chart_account chart ON chart.company_id = entry.company_id AND chart.code = line.account
    WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period BETWEEN $3 AND $4
      AND entry.module NOT IN ('opening_balance', 'result_closing')
      AND ($5::text IS NULL OR entry.currency = $5)
      AND ($6::text IS NULL OR (line.account = $6 AND (chart.type IS NULL OR chart.type IN ('REVENUE', 'EXPENSE'))))
      AND ($7::date IS NULL OR entry.occurred_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
    GROUP BY entry.currency, line.account, chart.type${grouping} ORDER BY entry.currency, line.account`,
  [actor.companyId, actor.branchId, from, to, currency, account ?? null, asOf ?? null]);
  return movements;
}

function summarizeIncomeStatement(movements) {
  const groups = new Map();
  for (const movement of movements) {
    const { currency: code, type } = movement;
    if (!groups.has(code)) groups.set(code, { currency: code, revenue: 0n, expense: 0n, accounts: [], unclassifiedAccounts: [] });
    const group = groups.get(code);
    if (!type) {
      const { account, debitMinor, creditMinor } = movement;
      group.unclassifiedAccounts.push({ account, debitMinor, creditMinor });
    } else if (type === 'REVENUE' || type === 'EXPENSE') {
      const { account, debitMinor, creditMinor } = movement;
      const netDebit = BigInt(debitMinor) - BigInt(creditMinor);
      const amount = type === 'REVENUE' ? -netDebit : netDebit;
      if (type === 'REVENUE') group.revenue += amount;
      else group.expense += amount;
      group.accounts.push({ account, type, debitMinor, creditMinor, amountMinor: String(amount) });
    }
  }
  return [...groups.values()].map(({ revenue, expense, unclassifiedAccounts, ...group }) => ({
    ...group, status: unclassifiedAccounts.length ? 'INCOMPLETE' : 'CLASSIFIED', unclassifiedAccounts,
    revenueMinor: String(revenue), expenseMinor: String(expense), resultMinor: String(revenue - expense),
  }));
}

function validateIncomeOriginBreakdown(originBreakdown) {
  if (originBreakdown !== undefined && originBreakdown !== '1') {
    fail(400, 'Use originBreakdown=1 para detalhar o resultado por origem.', 'INVALID_INCOME_STATEMENT_ORIGIN_BREAKDOWN');
  }
}

function summarizeIncomeStatementOrigins(totals, origins) {
  const byModule = new Map();
  for (const movement of origins) {
    if (!byModule.has(movement.module)) byModule.set(movement.module, []);
    byModule.get(movement.module).push(movement);
  }
  const currencies = new Map(summarizeIncomeStatement(totals).map(group => [group.currency, { ...group, origins: [] }]));
  for (const module of [...byModule.keys()].sort()) {
    for (const { currency: code, ...summary } of summarizeIncomeStatement(byModule.get(module))) {
      if (summary.accounts.length || summary.unclassifiedAccounts.length) currencies.get(code).origins.push({ module, ...summary });
    }
  }
  return [...currencies.values()];
}

export async function readMonthlyIncomeStatement(db, actor, { period, currency, account, originBreakdown, asOf } = {}) {
  requireRead(actor);
  const date = periodDate(period);
  const filters = incomeStatementFilters(currency, account, asOf);
  validateIncomeOriginBreakdown(originBreakdown);
  const movements = await incomeStatementMovements(db, actor, {
    from: date, to: date, ...filters, breakdown: originBreakdown ? 'module' : undefined,
  });
  if (!originBreakdown) return { schemaVersion: 1, period, ...filters, currencies: summarizeIncomeStatement(movements) };
  const currencies = summarizeIncomeStatementOrigins(
    movements.filter(row => row.module === null), movements.filter(row => row.module !== null),
  );
  return { schemaVersion: 1, period, ...filters, originBreakdown, currencies };
}

export async function readAccumulatedIncomeStatement(db, actor, { from, to, currency, account, originBreakdown, asOf } = {}) {
  requireRead(actor);
  const start = periodDate(from);
  const end = periodDate(to);
  if (start > end) fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  const firstMonth = monthNumber(from);
  const lastMonth = monthNumber(to);
  if (lastMonth - firstMonth >= 120) {
    fail(400, 'Selecione um intervalo de até 120 competências.', 'INVALID_INCOME_STATEMENT_RANGE');
  }
  const filters = incomeStatementFilters(currency, account, asOf);
  validateIncomeOriginBreakdown(originBreakdown);
  const movements = await incomeStatementMovements(db, actor, {
    from: start, to: end, ...filters, breakdown: originBreakdown ? 'periodAndModule' : 'period',
  });
  const totals = [];
  const origins = [];
  const monthly = new Map();
  for (let month = firstMonth; month <= lastMonth; month += 1) {
    const year = String(Math.floor(month / 12)).padStart(4, '0');
    const period = `${year}-${String(month % 12 + 1).padStart(2, '0')}`;
    monthly.set(period, []);
  }
  for (const movement of movements) {
    if (movement.period !== null) monthly.get(movement.period).push(movement);
    else if (movement.module != null) origins.push(movement);
    else totals.push(movement);
  }
  return { schemaVersion: 1, from, to, ...filters, ...(originBreakdown ? { originBreakdown } : {}),
    currencies: originBreakdown ? summarizeIncomeStatementOrigins(totals, origins) : summarizeIncomeStatement(totals),
    months: [...monthly].map(([period, rows]) => ({ period, currencies: summarizeIncomeStatement(rows) })) };
}

function compareIncomeStatementTotals(earlier, later) {
  const basis = group => ({
    status: group?.status ?? 'NO_MOVEMENTS', revenueMinor: group?.revenueMinor ?? '0',
    expenseMinor: group?.expenseMinor ?? '0', resultMinor: group?.resultMinor ?? '0',
    unclassifiedAccounts: group?.unclassifiedAccounts ?? [],
  });
  const from = basis(earlier);
  const to = basis(later);
  return { from, to,
    revenueChangeMinor: String(BigInt(to.revenueMinor) - BigInt(from.revenueMinor)),
    expenseChangeMinor: String(BigInt(to.expenseMinor) - BigInt(from.expenseMinor)),
    resultChangeMinor: String(BigInt(to.resultMinor) - BigInt(from.resultMinor)) };
}

function compareIncomeStatementOrigins(earlier, later) {
  const from = new Map((earlier?.origins ?? []).map(origin => [origin.module, origin]));
  const to = new Map((later?.origins ?? []).map(origin => [origin.module, origin]));
  return [...new Set([...from.keys(), ...to.keys()])].sort().map(module => ({
    module, ...compareIncomeStatementTotals(from.get(module), to.get(module)),
  }));
}

export async function compareMonthlyIncomeStatements(db, actor, { from, to, currency, account, originBreakdown, asOf } = {}) {
  requireRead(actor);
  if (periodDate(from) > periodDate(to)) {
    fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  }
  const selection = { currency, account, originBreakdown, asOf };
  const baseline = await readMonthlyIncomeStatement(db, actor, { period: from, ...selection });
  const current = from === to ? baseline : await readMonthlyIncomeStatement(db, actor, { period: to, ...selection });
  const fromGroups = new Map(baseline.currencies.map(group => [group.currency, group]));
  const toGroups = new Map(current.currencies.map(group => [group.currency, group]));
  const currencies = [...new Set([...fromGroups.keys(), ...toGroups.keys()])].sort().map(code => {
    const earlier = fromGroups.get(code);
    const later = toGroups.get(code);
    const accountChanges = new Map();
    for (const { account, type, amountMinor } of earlier?.accounts ?? []) {
      accountChanges.set(account, { account, type, fromMinor: amountMinor, toMinor: '0' });
    }
    for (const { account, type, amountMinor } of later?.accounts ?? []) {
      const row = accountChanges.get(account) ?? { account, type, fromMinor: '0' };
      accountChanges.set(account, { ...row, toMinor: amountMinor });
    }
    return { currency: code, ...compareIncomeStatementTotals(earlier, later),
      ...(originBreakdown ? { origins: compareIncomeStatementOrigins(earlier, later) } : {}),
      accounts: [...accountChanges.values()].sort((left, right) => left.account.localeCompare(right.account))
        .map(row => ({ ...row, changeMinor: String(BigInt(row.toMinor) - BigInt(row.fromMinor)) })) };
  });
  return { schemaVersion: 1, from, to, currency: currency ?? null, ...(baseline.account ? { account: baseline.account } : {}),
    ...(asOf === undefined ? {} : { asOf }),
    ...(originBreakdown ? { originBreakdown } : {}), currencies };
}

function validateFinancialPositionFilters(currency, asOf) {
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_FINANCIAL_POSITION_CURRENCY');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_FINANCIAL_POSITION_CUTOFF');
  }
}

function summarizeFinancialPosition(balances, chart) {
  const debitNature = new Set(['ASSET', 'EXPENSE']);
  const groups = new Map();
  for (const row of balances) {
    const { account, currency: code, closingMinor } = row;
    if (closingMinor === '0') continue;
    if (!groups.has(code)) groups.set(code, { currency: code, accounts: [], unclassifiedAccounts: [],
      totals: { ASSET: 0n, LIABILITY: 0n, EQUITY: 0n, REVENUE: 0n, EXPENSE: 0n } });
    const group = groups.get(code);
    const classification = chart.get(account);
    if (!classification) {
      group.unclassifiedAccounts.push({ account, closingMinor });
      continue;
    }
    const { type, active } = classification;
    const balance = debitNature.has(type) ? BigInt(closingMinor) : -BigInt(closingMinor);
    group.totals[type] += balance;
    group.accounts.push({ account, type, active, balanceMinor: String(balance) });
  }
  return [...groups.values()].map(({ totals, ...group }) => {
    const unclosedResult = totals.REVENUE - totals.EXPENSE;
    const equityWithResult = totals.EQUITY + unclosedResult;
    const difference = totals.ASSET - totals.LIABILITY - equityWithResult;
    return { ...group, status: group.unclassifiedAccounts.length ? 'INCOMPLETE' : difference === 0n ? 'BALANCED' : 'UNBALANCED',
      assetsMinor: String(totals.ASSET), liabilitiesMinor: String(totals.LIABILITY), equityMinor: String(totals.EQUITY),
      unclosedResultMinor: String(unclosedResult), equityWithResultMinor: String(equityWithResult), differenceMinor: String(difference) };
  });
}

export async function readPeriodFinancialPosition(db, actor, { period, currency, asOf } = {}) {
  requireRead(actor);
  validateFinancialPositionFilters(currency, asOf);
  const { balances } = await readPeriodBalances(db, actor, period, asOf);
  const selected = currency === undefined ? balances : balances.filter(row => row.currency === currency);
  const chart = await chartForBalances(db, actor, selected);
  return { schemaVersion: 1, period, currency: currency ?? null, ...(asOf === undefined ? {} : { asOf }),
    currencies: summarizeFinancialPosition(selected, chart) };
}

export async function readFinancialPositionSeries(db, actor, { from, to, currency, account, originBreakdown, openingBreakdown, asOf } = {}) {
  requireRead(actor);
  validateFinancialPositionFilters(currency, asOf);
  const selectedAccount = typeof account === 'string' ? account.trim().toUpperCase() : '';
  if (account !== undefined && !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(selectedAccount)) {
    fail(400, 'Informe o código completo da conta contábil.', 'INVALID_FINANCIAL_POSITION_ACCOUNT');
  }
  if (originBreakdown !== undefined && (originBreakdown !== '1' || !selectedAccount)) {
    fail(400, 'Use originBreakdown=1 com uma conta para detalhar os movimentos por origem.', 'INVALID_FINANCIAL_POSITION_ORIGIN_BREAKDOWN');
  }
  if (openingBreakdown !== undefined && (openingBreakdown !== '1' || !selectedAccount)) {
    fail(400, 'Use openingBreakdown=1 com uma conta para detalhar a composição da abertura.', 'INVALID_FINANCIAL_POSITION_OPENING_BREAKDOWN');
  }
  const start = periodDate(from);
  const end = periodDate(to);
  const firstMonth = monthNumber(from);
  const lastMonth = monthNumber(to);
  if (start > end) fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  if (lastMonth - firstMonth >= 120) {
    fail(400, 'Selecione um intervalo de até 120 competências.', 'INVALID_FINANCIAL_POSITION_SERIES_RANGE');
  }
  const { rows } = await db.query(`SELECT to_char(greatest(entry.period, $3::date), 'YYYY-MM') AS period,
    entry.currency, line.account, sum(line.debit_minor - line.credit_minor)::text AS "accumulatedMovementMinor",
    coalesce(sum(line.debit_minor - line.credit_minor) FILTER (
      WHERE line.account = $6 AND entry.period >= $3 AND entry.module <> 'opening_balance'
    ), 0)::text AS "accountMovementMinor",
    coalesce(sum(line.debit_minor - line.credit_minor) FILTER (
      WHERE $7::boolean AND line.account = $6 AND entry.period >= $3 AND entry.module = 'opening_balance'
    ), 0)::text AS "accountOpeningAdjustmentMinor"
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= $4::date
      AND ($5::text IS NULL OR entry.currency = $5)
      AND ($8::date IS NULL OR entry.occurred_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
    GROUP BY 1, entry.currency, line.account
    ORDER BY period, entry.currency, line.account`,
  [actor.companyId, actor.branchId, start, end, currency ?? null, selectedAccount || null, openingBreakdown === '1', asOf ?? null]);
  const chart = await chartForBalances(db, actor, rows, selectedAccount);
  const accountCurrencies = [...new Set(rows.filter(row => row.account === selectedAccount).map(row => row.currency))].sort();
  const accountOrigins = new Map();
  if (originBreakdown && accountCurrencies.length) {
    const { rows: origins } = await db.query(`SELECT to_char(entry.period, 'YYYY-MM') AS period, entry.currency, entry.module,
      sum(line.debit_minor)::text AS "debitMinor", sum(line.credit_minor)::text AS "creditMinor",
      sum(line.debit_minor - line.credit_minor)::text AS "netMinor"
      FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
      WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period BETWEEN $3::date AND $4::date
        AND ($5::text IS NULL OR entry.currency = $5) AND line.account = $6 AND entry.module <> 'opening_balance'
        AND ($7::date IS NULL OR entry.occurred_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
      GROUP BY entry.period, entry.currency, entry.module ORDER BY entry.period, entry.currency, entry.module`,
    [actor.companyId, actor.branchId, start, end, currency ?? null, selectedAccount, asOf ?? null]);
    for (const { period, currency: code, ...origin } of origins) {
      const key = JSON.stringify([period, code]);
      if (!accountOrigins.has(key)) accountOrigins.set(key, []);
      accountOrigins.get(key).push(origin);
    }
  }
  const classification = chart.get(selectedAccount);
  const balances = new Map();
  const months = [];
  let index = 0;
  for (let month = firstMonth; month <= lastMonth; month += 1) {
    const year = String(Math.floor(month / 12)).padStart(4, '0');
    const period = `${year}-${String(month % 12 + 1).padStart(2, '0')}`;
    const accountMovements = new Map();
    while (rows[index]?.period === period) {
      const { currency, account, accumulatedMovementMinor, accountMovementMinor, accountOpeningAdjustmentMinor } = rows[index++];
      const key = JSON.stringify([currency, account]);
      const previous = balances.get(key)?.closingMinor ?? '0';
      const closingMinor = String(BigInt(previous) + BigInt(accumulatedMovementMinor));
      if (closingMinor === '0') balances.delete(key);
      else balances.set(key, { currency, account, closingMinor });
      if (account === selectedAccount) {
        accountMovements.set(currency, { movementMinor: accountMovementMinor, openingAdjustmentMinor: accountOpeningAdjustmentMinor });
      }
    }
    const accumulated = [...balances.values()].sort((left, right) =>
      left.currency.localeCompare(right.currency) || left.account.localeCompare(right.account));
    const currencies = summarizeFinancialPosition(accumulated, chart).map(({ accounts, ...totals }) => totals);
    const summary = { period, currencies };
    if (selectedAccount) {
      summary.accountBalances = accountCurrencies.map(code => {
        const closingMinor = balances.get(JSON.stringify([code, selectedAccount]))?.closingMinor ?? '0';
        const { movementMinor = '0', openingAdjustmentMinor = '0' } = accountMovements.get(code) ?? {};
        const opening = BigInt(closingMinor) - BigInt(movementMinor);
        return { currency: code, openingMinor: String(opening), movementMinor, closingMinor,
          ...(openingBreakdown ? { previousMinor: String(opening - BigInt(openingAdjustmentMinor)), openingAdjustmentMinor } : {}),
          ...(originBreakdown ? { origins: accountOrigins.get(JSON.stringify([period, code])) ?? [] } : {}) };
      });
    }
    months.push(summary);
  }
  return { schemaVersion: 1, from, to, currency: currency ?? null, months, ...(originBreakdown ? { originBreakdown } : {}),
    ...(asOf === undefined ? {} : { asOf }),
    ...(openingBreakdown ? { openingBreakdown } : {}),
    ...(selectedAccount ? { account: selectedAccount, accountType: classification?.type ?? null, accountActive: classification?.active ?? null } : {}) };
}

function comparePositionAccounts(before, after) {
  const bases = [before, after].map(group => new Map((group?.accounts ?? []).map(row => [row.account, row])));
  return [...new Set(bases.flatMap(base => [...base.keys()]))].sort().map(account => {
    const [earlier, later] = bases.map(base => base.get(account));
    const { type, active } = later ?? earlier;
    const fromMinor = earlier?.balanceMinor ?? '0';
    const toMinor = later?.balanceMinor ?? '0';
    return { account, type, active, fromMinor, toMinor, changeMinor: String(BigInt(toMinor) - BigInt(fromMinor)) };
  });
}

function compareUnclassifiedPositionAccounts(before, after) {
  const balances = [before, after].map(group =>
    new Map((group?.unclassifiedAccounts ?? []).map(row => [row.account, row.closingMinor])));
  return [...new Set(balances.flatMap(balance => [...balance.keys()]))].sort().map(account => {
    const [fromMinor, toMinor] = balances.map(balance => balance.get(account) ?? '0');
    return { account, fromMinor, toMinor, changeMinor: String(BigInt(toMinor) - BigInt(fromMinor)) };
  });
}

export async function compareFinancialPositions(db, actor, { from, to, currency, detail, account, changesOnly, asOf } = {}) {
  requireRead(actor);
  if (periodDate(from) > periodDate(to)) {
    fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  }
  if (detail !== undefined && detail !== '1') fail(400, 'Use detail=1 para incluir as contas da posição patrimonial.', 'INVALID_FINANCIAL_POSITION_DETAIL');
  const selectedAccount = typeof account === 'string' ? account.trim().toUpperCase() : '';
  if (account !== undefined && (detail !== '1' || !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(selectedAccount))) {
    fail(400, 'Informe o código completo da conta com detail=1.', 'INVALID_FINANCIAL_POSITION_COMPARISON_ACCOUNT');
  }
  if (changesOnly !== undefined && (detail !== '1' || changesOnly !== '1')) {
    fail(400, 'Use changesOnly=1 com detail=1 para consultar contas com variação.', 'INVALID_FINANCIAL_POSITION_COMPARISON_CHANGES');
  }
  const matchesDetail = row => (!selectedAccount || row.account === selectedAccount)
    && (changesOnly === undefined || row.changeMinor !== '0');
  const baseline = await readPeriodFinancialPosition(db, actor, { period: from, currency, asOf });
  const current = from === to ? baseline : await readPeriodFinancialPosition(db, actor, { period: to, currency, asOf });
  const indexes = [baseline, current].map(report => new Map(report.currencies.map(group => [group.currency, group])));
  const amounts = ['assetsMinor', 'liabilitiesMinor', 'equityMinor', 'unclosedResultMinor', 'equityWithResultMinor', 'differenceMinor'];
  const position = group => ({
    status: group?.status ?? 'NO_BALANCE', unclassifiedAccounts: group?.unclassifiedAccounts ?? [],
    ...Object.fromEntries(amounts.map(key => [key, group?.[key] ?? '0'])),
  });
  const currencies = [...new Set(indexes.flatMap(index => [...index.keys()]))].sort().map(code => {
    const bases = indexes.map(index => index.get(code));
    const [before, after] = bases.map(position);
    const variation = Object.fromEntries(amounts.map(key => [key, String(BigInt(after[key]) - BigInt(before[key]))]));
    return { currency: code, from: before, to: after, variation,
      ...(detail === '1' ? {
        accounts: comparePositionAccounts(...bases).filter(matchesDetail),
        unclassifiedAccountChanges: compareUnclassifiedPositionAccounts(...bases).filter(matchesDetail),
      } : {}) };
  });
  return { schemaVersion: 1, from, to, currency: currency ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(account === undefined ? {} : { account: selectedAccount }),
    ...(changesOnly === undefined ? {} : { changesOnly }), currencies };
}

export async function readEquityMovements(db, actor, { period, currency, account, asOf, originBreakdown } = {}) {
  requireRead(actor);
  const date = periodDate(period);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_EQUITY_MOVEMENT_CUTOFF');
  }
  if (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || currency.length !== 3)) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_EQUITY_MOVEMENT_CURRENCY');
  }
  const selectedAccount = typeof account === 'string' ? account.trim().toUpperCase() : '';
  if (account !== undefined && !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(selectedAccount)) {
    fail(400, 'Informe o código completo da conta de patrimônio líquido.', 'INVALID_EQUITY_MOVEMENT_ACCOUNT');
  }
  if (originBreakdown !== undefined && originBreakdown !== '1') {
    fail(400, 'Use originBreakdown=1 para detalhar os outros movimentos por origem.', 'INVALID_EQUITY_MOVEMENT_ORIGIN_BREAKDOWN');
  }
  const { rows } = await db.query(`WITH equity AS NOT MATERIALIZED (
    SELECT entry.currency, line.account, chart.active, entry.period, entry.module, entry.reversal_of, line.debit_minor, line.credit_minor,
      line.credit_minor - line.debit_minor AS amount
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    JOIN erp_chart_account chart ON chart.company_id = entry.company_id AND chart.code = line.account
    WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= $3
      AND chart.type = 'EQUITY' AND ($4::text IS NULL OR entry.currency = $4)
      AND ($5::text IS NULL OR line.account = $5)
      AND ($6::date IS NULL OR entry.occurred_at < (($6::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ), balances AS (
    SELECT currency, account, active, grouping(account) = 1 AS "isTotal",
      coalesce(sum(amount) FILTER (WHERE period < $3), 0)::text AS "previousMinor",
      coalesce(sum(amount) FILTER (WHERE period = $3 AND module = 'opening_balance'), 0)::text AS "openingAdjustmentMinor",
      coalesce(sum(amount) FILTER (WHERE period = $3 AND module = 'result_closing' AND reversal_of IS NULL), 0)::text AS "resultTransferMinor",
      coalesce(sum(amount) FILTER (WHERE period = $3 AND module = 'result_closing' AND reversal_of IS NOT NULL), 0)::text AS "resultReversalMinor",
      coalesce(sum(amount) FILTER (WHERE period = $3 AND module NOT IN ('opening_balance', 'result_closing')), 0)::text AS "otherMovementsMinor",
      sum(amount)::text AS "closingMinor"
    FROM equity GROUP BY GROUPING SETS ((currency), (currency, account, active))
  ), origin_amounts AS (
    SELECT currency, module, sum(debit_minor)::text AS "debitMinor", sum(credit_minor)::text AS "creditMinor",
      sum(amount)::text AS "netMinor"
    FROM equity WHERE $7::boolean AND period = $3 AND module NOT IN ('opening_balance', 'result_closing')
    GROUP BY currency, module
  ), origins AS (
    SELECT currency, jsonb_agg(to_jsonb(origin_amounts) - 'currency' ORDER BY module) AS amounts
    FROM origin_amounts GROUP BY currency
  )
  SELECT balances.*, origins.amounts AS origins FROM balances
  LEFT JOIN origins ON balances."isTotal" AND origins.currency = balances.currency
  ORDER BY balances.currency, balances."isTotal" DESC, balances.account`,
  [actor.companyId, actor.branchId, date, currency ?? null, selectedAccount || null, asOf ?? null, originBreakdown === '1']);
  const groups = new Map();
  for (const { currency: code, account, active, isTotal, origins, ...amounts } of rows) {
    if (isTotal) groups.set(code, { currency: code, totals: amounts, accounts: [],
      ...(originBreakdown === '1' ? { origins: origins ?? [] } : {}) });
    else groups.get(code).accounts.push({ account, active, ...amounts });
  }
  return { schemaVersion: 1, period, currency: currency ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(originBreakdown === undefined ? {} : { originBreakdown }),
    ...(account === undefined ? {} : { account: selectedAccount }), currencies: [...groups.values()] };
}

async function selectMovementAccounts(db, actor, accounts, currency, type) {
  const liability = type === 'LIABILITY';
  const nature = liability ? 'passivo' : 'ativo';
  const accountsError = liability ? 'INVALID_LIABILITY_MOVEMENT_ACCOUNTS' : 'INVALID_ASSET_MOVEMENT_ACCOUNTS';
  const codes = typeof accounts === 'string' && accounts.length <= 819
    ? accounts.split(',').map(code => code.trim().toUpperCase()) : [];
  if (!codes.length || codes.length > 20 || codes.some(code => !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(code))
      || new Set(codes).size !== codes.length) {
    fail(400, `Informe de 1 a 20 códigos distintos de contas do ${nature}.`, accountsError);
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', liability ? 'INVALID_LIABILITY_MOVEMENT_CURRENCY' : 'INVALID_ASSET_MOVEMENT_CURRENCY');
  }
  const chart = await chartForBalances(db, actor, codes.map(account => ({ account })));
  if (codes.some(code => chart.get(code)?.type !== type || !chart.get(code).postable)) {
    fail(400, `As contas selecionadas devem ser contas lançáveis do ${nature} no plano da empresa.`, accountsError);
  }
  return { codes, chart };
}

async function readBalanceAccountMovements(db, actor, { period, accounts, currency, asOf }, type) {
  requireRead(actor);
  const date = periodDate(period);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_BALANCE_ACCOUNT_MOVEMENT_CUTOFF');
  }
  const { codes, chart } = await selectMovementAccounts(db, actor, accounts, currency, type);
  const liability = type === 'LIABILITY';
  const sign = liability ? -1 : 1;
  const { rows: [{ balances, origins }] } = await db.query(`WITH selected AS (
    SELECT entry.currency, entry.module, entry.period, line.account, line.debit_minor AS debit, line.credit_minor AS credit
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= $3 AND line.account = ANY($4::text[])
      AND ($5::text IS NULL OR entry.currency = $5)
      AND ($7::date IS NULL OR entry.occurred_at < (($7::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ), balances AS (
    SELECT currency, account,
      ($6::int * coalesce(sum(debit - credit) FILTER (WHERE period < $3), 0))::text AS "previousMinor",
      ($6::int * coalesce(sum(debit - credit) FILTER (WHERE period = $3 AND module = 'opening_balance'), 0))::text AS "openingAdjustmentMinor",
      coalesce(sum(debit) FILTER (WHERE period = $3 AND module <> 'opening_balance'), 0)::text AS "debitMinor",
      coalesce(sum(credit) FILTER (WHERE period = $3 AND module <> 'opening_balance'), 0)::text AS "creditMinor"
    FROM selected GROUP BY currency, account
  ), origins AS (
    SELECT currency, module, sum(debit)::text AS "debitMinor", sum(credit)::text AS "creditMinor",
      ($6::int * sum(debit - credit))::text AS "netMinor"
    FROM selected WHERE period = $3 AND module <> 'opening_balance' GROUP BY currency, module
  )
  SELECT ARRAY(SELECT to_jsonb(balances) FROM balances ORDER BY currency, account) AS balances,
    ARRAY(SELECT to_jsonb(origins) FROM origins ORDER BY currency, module) AS origins`,
  [actor.companyId, actor.branchId, date, codes, currency ?? null, sign, asOf ?? null]);
  const groups = new Map();
  const columns = ['previousMinor', 'openingAdjustmentMinor', 'debitMinor', 'creditMinor'];
  const withEndingBalance = row => {
    const opening = BigInt(row.previousMinor) + BigInt(row.openingAdjustmentMinor);
    const net = BigInt(sign) * (BigInt(row.debitMinor) - BigInt(row.creditMinor));
    return { ...row, openingMinor: String(opening), netMinor: String(net), closingMinor: String(opening + net) };
  };
  for (const { currency: code, ...row } of balances) {
    if (!groups.has(code)) groups.set(code, { currency: code, accounts: [], origins: [] });
    groups.get(code).accounts.push(withEndingBalance({ ...row, active: chart.get(row.account).active }));
  }
  for (const { currency: code, ...row } of origins) groups.get(code).origins.push(row);
  return { schemaVersion: 1, period, accounts: codes, currency: currency ?? null, ...(asOf === undefined ? {} : { asOf }),
    currencies: [...groups.values()].map(group => ({ ...group, totals: withEndingBalance(Object.fromEntries(columns.map(key =>
      [key, String(group.accounts.reduce((sum, row) => sum + BigInt(row[key]), 0n))]))) })) };
}

export function readAssetAccountMovements(db, actor, selection = {}) {
  return readBalanceAccountMovements(db, actor, selection, 'ASSET');
}

export function readLiabilityAccountMovements(db, actor, selection = {}) {
  return readBalanceAccountMovements(db, actor, selection, 'LIABILITY');
}

function validateCashMovementCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_CASH_MOVEMENT_CUTOFF');
  }
}

const cashOccurrenceCutoff = parameter =>
  `(${parameter}::date IS NULL OR entry.occurred_at < ((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC'))`;

function cashMovementEntries(includePreviousPeriods, cutoffParameter) {
  return `SELECT entry.id, entry.currency, entry.period, entry.module, entry.document_id, entry.source_entry_id,
      entry.source_reference, entry.reversal_of, entry.occurred_at, sum(line.debit_minor - line.credit_minor) AS net,
      sum(line.debit_minor) AS debit, sum(line.credit_minor) AS credit
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period ${includePreviousPeriods ? '<=' : '='} $3
      AND line.account = ANY($4::text[]) AND ($5::text IS NULL OR entry.currency = $5)
      AND ${cashOccurrenceCutoff(cutoffParameter)}
    GROUP BY entry.id`;
}

export async function readCashMovements(db, actor, { period, accounts, currency, accountBreakdown, asOf } = {}) {
  requireRead(actor);
  const date = periodDate(period);
  validateCashMovementCutoff(asOf);
  if (accountBreakdown !== undefined && accountBreakdown !== '1') {
    fail(400, 'Use accountBreakdown=1 para detalhar os saldos por conta de caixa.', 'INVALID_CASH_ACCOUNT_BREAKDOWN');
  }
  const { codes } = await selectMovementAccounts(db, actor, accounts, currency, 'ASSET');
  const parameters = [actor.companyId, actor.branchId, date, codes, currency ?? null, asOf ?? null];
  const { rows } = await db.query(`WITH entry_movements AS (${cashMovementEntries(true, '$6')})
  SELECT currency, CASE WHEN period = $3 AND module <> 'opening_balance' THEN module END AS module,
    coalesce(sum(net) FILTER (WHERE period < $3), 0)::text AS "previousMinor",
    coalesce(sum(net) FILTER (WHERE period = $3 AND module = 'opening_balance'), 0)::text AS "openingAdjustmentMinor",
    coalesce(sum(net) FILTER (WHERE period = $3 AND module <> 'opening_balance' AND net > 0), 0)::text AS "inflowMinor",
    coalesce(sum(-net) FILTER (WHERE period = $3 AND module <> 'opening_balance' AND net < 0), 0)::text AS "outflowMinor",
    (count(*) FILTER (WHERE period = $3 AND module <> 'opening_balance' AND net = 0))::text AS "zeroNetEntryCount"
  FROM entry_movements
  GROUP BY currency, CASE WHEN period = $3 AND module <> 'opening_balance' THEN module END
  ORDER BY currency, module NULLS FIRST`, parameters);
  const groups = new Map();
  const amountKeys = ['previousMinor', 'openingAdjustmentMinor', 'inflowMinor', 'outflowMinor', 'zeroNetEntryCount'];
  for (const { currency: code, module, ...amounts } of rows) {
    if (!groups.has(code)) {
      groups.set(code, { currency: code, totals: Object.fromEntries(amountKeys.map(key => [key, 0n])), origins: [] });
    }
    const group = groups.get(code);
    for (const key of amountKeys) group.totals[key] += BigInt(amounts[key]);
    if (module !== null) {
      const { inflowMinor, outflowMinor, zeroNetEntryCount } = amounts;
      group.origins.push({ module, inflowMinor, outflowMinor, zeroNetEntryCount,
        netMinor: String(BigInt(inflowMinor) - BigInt(outflowMinor)) });
    }
  }
  const currencies = [...groups.values()].map(({ totals, ...group }) => {
    const opening = totals.previousMinor + totals.openingAdjustmentMinor;
    const net = totals.inflowMinor - totals.outflowMinor;
    return { ...group, totals: {
      ...Object.fromEntries(amountKeys.map(key => [key, String(totals[key])])),
      openingMinor: String(opening), netMinor: String(net), closingMinor: String(opening + net),
    } };
  });
  if (accountBreakdown === '1') {
    const { rows: balances } = await db.query(`WITH balances AS (
      SELECT entry.currency, line.account,
        coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE entry.period < $3), 0) AS previous,
        coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE entry.period = $3 AND entry.module = 'opening_balance'), 0) AS adjustment,
        coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE entry.period = $3 AND entry.module <> 'opening_balance'), 0) AS net
      FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
      WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= $3
        AND line.account = ANY($4::text[]) AND ($5::text IS NULL OR entry.currency = $5)
        AND ${cashOccurrenceCutoff('$6')}
      GROUP BY entry.currency, line.account
    ) SELECT currency, account, previous::text AS "previousMinor", adjustment::text AS "openingAdjustmentMinor",
      (previous + adjustment)::text AS "openingMinor", net::text AS "netMinor",
      (previous + adjustment + net)::text AS "closingMinor"
    FROM balances ORDER BY currency, account`, parameters);
    const balancesByCurrency = new Map(currencies.map(group => [group.currency, []]));
    for (const { currency: code, ...balance } of balances) balancesByCurrency.get(code)?.push(balance);
    for (const group of currencies) group.accountBalances = balancesByCurrency.get(group.currency);
  }
  return { schemaVersion: 1, period, accounts: codes, currency: currency ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(accountBreakdown === '1' ? { accountBreakdown } : {}), currencies };
}

export async function readCashMovementSeries(db, actor, { from, to, accounts, currency, accountBreakdown, asOf } = {}) {
  requireRead(actor);
  validateCashMovementCutoff(asOf);
  const start = periodDate(from);
  const end = periodDate(to);
  if (start > end) fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  if (monthNumber(to) - monthNumber(from) >= 120) {
    fail(400, 'Selecione um intervalo de até 120 competências.', 'INVALID_CASH_MOVEMENT_SERIES_RANGE');
  }
  if (accountBreakdown !== undefined && accountBreakdown !== '1') {
    fail(400, 'Use accountBreakdown=1 para detalhar os saldos por conta de caixa.', 'INVALID_CASH_ACCOUNT_BREAKDOWN');
  }
  const { codes } = await selectMovementAccounts(db, actor, accounts, currency, 'ASSET');
  const parameters = [actor.companyId, actor.branchId, end, codes, currency ?? null, start, asOf ?? null];
  const { rows } = await db.query(`WITH entry_movements AS (${cashMovementEntries(true, '$7')}), monthly AS (
    SELECT currency, CASE WHEN period >= $6 THEN period END AS period, sum(net) AS change,
      coalesce(sum(net) FILTER (WHERE module = 'opening_balance'), 0) AS adjustment,
      coalesce(sum(net) FILTER (WHERE module <> 'opening_balance' AND net > 0), 0) AS inflow,
      coalesce(sum(-net) FILTER (WHERE module <> 'opening_balance' AND net < 0), 0) AS outflow,
      count(*) FILTER (WHERE module <> 'opening_balance' AND net = 0) AS zero_net_entries
    FROM entry_movements GROUP BY currency, CASE WHEN period >= $6 THEN period END
  ), filled AS (
    SELECT currencies.currency, months.period,
      coalesce(older.change, 0) + coalesce(sum(current_month.change) OVER (
        PARTITION BY currencies.currency ORDER BY months.period
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ), 0) AS previous,
      coalesce(current_month.adjustment, 0) AS adjustment, coalesce(current_month.inflow, 0) AS inflow,
      coalesce(current_month.outflow, 0) AS outflow, coalesce(current_month.zero_net_entries, 0) AS zero_net_entries
    FROM (SELECT DISTINCT currency FROM monthly) currencies
    CROSS JOIN generate_series($6::timestamp, $3::timestamp, interval '1 month') AS months(period)
    LEFT JOIN monthly older ON older.currency = currencies.currency AND older.period IS NULL
    LEFT JOIN monthly current_month ON current_month.currency = currencies.currency AND current_month.period = months.period::date
  )
  SELECT currency, to_char(period, 'YYYY-MM') AS period,
    previous::text AS "previousMinor", adjustment::text AS "openingAdjustmentMinor",
    (previous + adjustment)::text AS "openingMinor",
    inflow::text AS "inflowMinor", outflow::text AS "outflowMinor", (inflow - outflow)::text AS "netMinor",
    (previous + adjustment + inflow - outflow)::text AS "closingMinor",
    zero_net_entries::text AS "zeroNetEntryCount"
  FROM filled ORDER BY currency, period`, parameters);
  const currencies = new Map();
  for (const { currency: code, ...period } of rows) {
    if (!currencies.has(code)) currencies.set(code, { currency: code, periods: [] });
    currencies.get(code).periods.push(period);
  }
  if (accountBreakdown === '1' && currencies.size) {
    const { rows: balances } = await db.query(`WITH monthly AS (
      SELECT entry.currency, line.account, CASE WHEN entry.period >= $6 THEN entry.period END AS period,
        sum(line.debit_minor - line.credit_minor) AS change,
        coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE entry.module = 'opening_balance'), 0) AS adjustment,
        coalesce(sum(line.debit_minor - line.credit_minor) FILTER (WHERE entry.module <> 'opening_balance'), 0) AS net
      FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
      WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= $3
        AND line.account = ANY($4::text[]) AND ($5::text IS NULL OR entry.currency = $5)
        AND ${cashOccurrenceCutoff('$7')}
      GROUP BY entry.currency, line.account, CASE WHEN entry.period >= $6 THEN entry.period END
    ), filled AS (
      SELECT accounts.currency, accounts.account, months.period,
        coalesce(older.change, 0) + coalesce(sum(current_month.change) OVER (
          PARTITION BY accounts.currency, accounts.account ORDER BY months.period
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ), 0) AS previous,
        coalesce(current_month.adjustment, 0) AS adjustment, coalesce(current_month.net, 0) AS net
      FROM (SELECT DISTINCT currency, account FROM monthly) accounts
      CROSS JOIN generate_series($6::timestamp, $3::timestamp, interval '1 month') AS months(period)
      LEFT JOIN monthly older ON older.currency = accounts.currency AND older.account = accounts.account AND older.period IS NULL
      LEFT JOIN monthly current_month ON current_month.currency = accounts.currency AND current_month.account = accounts.account
        AND current_month.period = months.period::date
    )
    SELECT currency, to_char(period, 'YYYY-MM') AS period, account, previous::text AS "previousMinor",
      adjustment::text AS "openingAdjustmentMinor", (previous + adjustment)::text AS "openingMinor", net::text AS "netMinor",
      (previous + adjustment + net)::text AS "closingMinor"
    FROM filled ORDER BY currency, period, account`, parameters);
    const byPeriod = new Map();
    for (const { currency: code, period, ...balance } of balances) {
      const key = `${code}|${period}`;
      if (!byPeriod.has(key)) byPeriod.set(key, []);
      byPeriod.get(key).push(balance);
    }
    for (const [code, group] of currencies) {
      for (const row of group.periods) row.accountBalances = byPeriod.get(`${code}|${row.period}`) ?? [];
    }
  }
  return { schemaVersion: 1, from, to, accounts: codes, currency: currency ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(accountBreakdown === '1' ? { accountBreakdown } : {}), currencies: [...currencies.values()] };
}

const cashEntryEffects = new Set(['OPENING', 'INFLOW', 'OUTFLOW', 'ZERO_NET']);

export async function listCashMovementEntries(db, actor, {
  period, accounts, currency, module, effect, cursor, limit, minAbsoluteNetMinor, maxAbsoluteNetMinor,
  occurredFrom, occurredTo, asOf, accountBreakdown,
} = {}) {
  requireRead(actor);
  const date = periodDate(period);
  validateCashMovementCutoff(asOf);
  if ((occurredFrom !== undefined && !isBusinessDate(occurredFrom)) || (occurredTo !== undefined && !isBusinessDate(occurredTo))
      || (occurredFrom && occurredTo && occurredFrom > occurredTo)) {
    fail(400, 'Informe um intervalo válido de datas das partidas de caixa em UTC.', 'INVALID_CASH_MOVEMENT_OCCURRENCE_RANGE');
  }
  if (accountBreakdown !== undefined && accountBreakdown !== '1') {
    fail(400, 'Use accountBreakdown=1 para detalhar as partidas por conta de caixa.', 'INVALID_CASH_ACCOUNT_BREAKDOWN');
  }
  if (module !== undefined && !entryModules.has(module)) {
    fail(400, 'Informe um módulo válido para consultar partidas de caixa.', 'INVALID_CASH_MOVEMENT_MODULE');
  }
  if (effect !== undefined && !cashEntryEffects.has(effect)) {
    fail(400, 'Informe um efeito válido para consultar partidas de caixa.', 'INVALID_CASH_MOVEMENT_EFFECT');
  }
  for (const bound of [minAbsoluteNetMinor, maxAbsoluteNetMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound !== bound.trim() || !/^(0|[1-9][0-9]{0,29})$/.test(bound))) {
      fail(400, 'Informe limites inteiros de até 30 dígitos em unidades monetárias mínimas.', 'INVALID_CASH_MOVEMENT_AMOUNT_RANGE');
    }
  }
  if (minAbsoluteNetMinor !== undefined && maxAbsoluteNetMinor !== undefined && BigInt(minAbsoluteNetMinor) > BigInt(maxAbsoluteNetMinor)) {
    fail(400, 'O valor mínimo deve ser menor ou igual ao valor máximo.', 'INVALID_CASH_MOVEMENT_AMOUNT_RANGE');
  }
  const includeTotals = [minAbsoluteNetMinor, maxAbsoluteNetMinor, occurredFrom, occurredTo].some(bound => bound !== undefined);
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor)
    || cursor !== cursor.trim() || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Informe um cursor válido para partidas de caixa.', 'INVALID_CASH_MOVEMENT_CURSOR');
  }
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit ?? 50;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite entre 1 e 100 lançamentos.', 'INVALID_ACCOUNTING_LEDGER_LIMIT');
  }
  const { codes } = await selectMovementAccounts(db, actor, accounts, currency, 'ASSET');
  const { rows: [{ entries, total, cursorFound, currencyTotals }] } = await db.query(`
    WITH entry_movements AS (${cashMovementEntries(false, '$12')}), classified AS (
      SELECT *, CASE WHEN module = 'opening_balance' THEN 'OPENING' WHEN net > 0 THEN 'INFLOW'
        WHEN net < 0 THEN 'OUTFLOW' ELSE 'ZERO_NET' END AS effect
      FROM entry_movements WHERE ($6::text IS NULL OR module = $6)
    ), scoped AS (
      SELECT * FROM classified WHERE ($7::text IS NULL OR effect = $7)
        AND ($10::numeric IS NULL OR abs(net) >= $10) AND ($11::numeric IS NULL OR abs(net) <= $11)
        AND ($14::date IS NULL OR occurred_at >= ($14::date::timestamp AT TIME ZONE 'UTC'))
        AND ($15::date IS NULL OR occurred_at < (($15::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), anchor AS (
      SELECT occurred_at, id FROM scoped WHERE id = $8::bigint
    ), page AS (
      SELECT * FROM scoped WHERE ($8::bigint IS NULL OR (occurred_at, id) > (SELECT occurred_at, id FROM anchor))
      ORDER BY occurred_at, id LIMIT $9
    )
    SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('id', id::text, 'currency', currency, 'module', module,
        'documentId', document_id, 'sourceEntryId', source_entry_id, 'sourceReference', source_reference,
        'reversalOf', reversal_of, 'effect', effect,
        'occurredAt', to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'debitMinor', debit::text, 'creditMinor', credit::text, 'netMinor', net::text) || CASE WHEN $13::boolean THEN
          jsonb_build_object('accountMovements', (
            SELECT jsonb_agg(to_jsonb(balance) ORDER BY balance.account) FROM (
              SELECT line.account, sum(line.debit_minor)::text AS "debitMinor", sum(line.credit_minor)::text AS "creditMinor",
                sum(line.debit_minor - line.credit_minor)::text AS "netMinor"
              FROM erp_ledger_line line WHERE line.entry_id = page.id AND line.account = ANY($4::text[])
              GROUP BY line.account
            ) balance
          )) ELSE '{}'::jsonb END ORDER BY occurred_at, id) FROM page), '[]') AS entries,
      (SELECT count(*)::text FROM scoped) AS total,
      ($8::bigint IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $16::boolean THEN coalesce((
        SELECT jsonb_agg(to_jsonb(totals) ORDER BY currency) FROM (
          SELECT currency, count(*)::text AS count, sum(debit)::text AS "debitMinor",
            sum(credit)::text AS "creditMinor", sum(net)::text AS "netMinor"
          FROM scoped GROUP BY currency
        ) totals
      ), '[]'::jsonb) END AS "currencyTotals"`,
  [actor.companyId, actor.branchId, date, codes, currency ?? null, module ?? null, effect ?? null, cursor ?? null, size + 1,
    minAbsoluteNetMinor ?? null, maxAbsoluteNetMinor ?? null, asOf ?? null, accountBreakdown === '1',
    occurredFrom ?? null, occurredTo ?? null, includeTotals]);
  if (!cursorFound) fail(400, 'Informe um cursor do recorte consultado.', 'INVALID_CASH_MOVEMENT_CURSOR');
  const rows = entries.slice(0, size);
  return { schemaVersion: 1, period, accounts: codes, currency: currency ?? null, module: module ?? null, effect: effect ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(accountBreakdown === '1' ? { accountBreakdown } : {}),
    ...(minAbsoluteNetMinor === undefined ? {} : { minAbsoluteNetMinor }), ...(maxAbsoluteNetMinor === undefined ? {} : { maxAbsoluteNetMinor }),
    ...(occurredFrom === undefined ? {} : { occurredFrom }), ...(occurredTo === undefined ? {} : { occurredTo }),
    ...(includeTotals ? { currencyTotals } : {}),
    total, entries: rows, nextCursor: entries.length > size ? rows.at(-1).id : null };
}

function compareCashAmounts(earlier, later, fields) {
  const amounts = row => Object.fromEntries(fields.map(key => [key, row?.[key] ?? '0']));
  const from = amounts(earlier);
  const to = amounts(later);
  const variation = Object.fromEntries(fields.map(key => [key, String(BigInt(to[key]) - BigInt(from[key]))]));
  return { from, to, variation };
}

export async function compareCashMovements(db, actor, { from, to, accounts, currency, accountBreakdown, asOf } = {}) {
  requireRead(actor);
  if (periodDate(from) > periodDate(to)) {
    fail(400, 'Informe as competências em ordem cronológica.', 'INVALID_ACCOUNTING_PERIOD_RANGE');
  }
  const selection = { accounts, currency, accountBreakdown, asOf };
  const baseline = await readCashMovements(db, actor, { ...selection, period: from });
  const current = from === to ? baseline : await readCashMovements(db, actor, { ...selection, period: to });
  const indexes = [baseline, current].map(report => new Map(report.currencies.map(group => [group.currency, group])));
  const flow = ['inflowMinor', 'outflowMinor', 'netMinor', 'zeroNetEntryCount'];
  const totals = ['previousMinor', 'openingAdjustmentMinor', 'openingMinor', ...flow, 'closingMinor'];
  const balanceFields = ['previousMinor', 'openingAdjustmentMinor', 'openingMinor', 'netMinor', 'closingMinor'];
  const currencies = [...new Set(indexes.flatMap(index => [...index.keys()]))].sort().map(code => {
    const [earlier, later] = indexes.map(index => index.get(code));
    const sources = [earlier, later].map(group => new Map((group?.origins ?? []).map(row => [row.module, row])));
    const modules = [...new Set(sources.flatMap(index => [...index.keys()]))].sort();
    const group = { currency: code,
      totals: compareCashAmounts(earlier?.totals, later?.totals, totals),
      origins: modules.map(module => ({ module, ...compareCashAmounts(sources[0].get(module), sources[1].get(module), flow) })),
    };
    if (accountBreakdown === '1') {
      const balances = [earlier, later].map(group => new Map((group?.accountBalances ?? []).map(row => [row.account, row])));
      const codes = [...new Set(balances.flatMap(index => [...index.keys()]))].sort();
      group.accountBalances = codes.map(account => ({ account,
        ...compareCashAmounts(balances[0].get(account), balances[1].get(account), balanceFields),
      }));
    }
    return group;
  });
  return { schemaVersion: 1, from, to, accounts: baseline.accounts, currency: baseline.currency,
    ...(asOf === undefined ? {} : { asOf }),
    ...(accountBreakdown === '1' ? { accountBreakdown } : {}), currencies };
}

function closingAmounts(netDebit) {
  return { debitMinor: netDebit > 0n ? String(netDebit) : '0', creditMinor: netDebit < 0n ? String(-netDebit) : '0' };
}

export async function previewResultClosing(db, actor, { period, equityAccount } = {}) {
  requireRead(actor);
  if (equityAccount !== undefined && (typeof equityAccount !== 'string' || !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(equityAccount))) {
    fail(400, 'Informe um código de conta de patrimônio líquido válido.', 'INVALID_RESULT_CLOSING_ACCOUNT');
  }
  const { balances } = await listPeriodBalances(db, actor, { period });
  const chart = await chartForBalances(db, actor, balances, equityAccount);
  if (equityAccount !== undefined) {
    const equity = chart.get(equityAccount);
    if (equity?.type !== 'EQUITY' || !equity.active || !equity.postable) {
      fail(400, 'Selecione uma conta ativa e lançável de patrimônio líquido.', 'INVALID_RESULT_CLOSING_ACCOUNT');
    }
  }

  const byCurrency = new Map();
  const unclassifiedAccounts = [];
  for (const { account, currency, closingMinor } of balances) {
    const type = chart.get(account)?.type;
    if (!type) unclassifiedAccounts.push({ account, currency, closingMinor });
    if (!['REVENUE', 'EXPENSE'].includes(type) || closingMinor === '0') continue;
    const group = byCurrency.get(currency) ?? { currency, result: 0n, lines: [] };
    const reversal = -BigInt(closingMinor);
    group.result += reversal;
    group.lines.push({ account, type, closingMinor, ...closingAmounts(reversal) });
    byCurrency.set(currency, group);
  }

  const currencies = [...byCurrency.values()].map(({ currency, result, lines }) => ({
    currency, resultMinor: String(result), lines,
    counterpart: equityAccount && result !== 0n ? { account: equityAccount, ...closingAmounts(-result) } : null,
  }));
  return { period, equityAccount: equityAccount ?? null, currencies, unclassifiedAccounts };
}
