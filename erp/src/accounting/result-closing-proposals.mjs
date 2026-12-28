import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { lockBranchLedger, postJournalDelta, previewResultClosing } from './index.mjs';

const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const scopeSql = 'company_id = $1 AND branch_id = $2';
const pageSize = 100;
const proposalStatuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const postingStatuses = new Set(['UNPOSTED', 'POSTED', 'REVERSED']);
const columns = `id, to_char(period, 'YYYY-MM') AS period, equity_account AS "equityAccount",
  snapshot, status, created_by AS "createdBy", created_at AS "createdAt", reason,
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const postingColumns = `id, to_char(period, 'YYYY-MM') AS period, to_char(accounting_date, 'YYYY-MM-DD') AS "accountingDate",
  posted_by AS "postedBy", posted_at AS "postedAt", reason, supersedes_posting_id AS "supersedesPostingId"`;
const reversalColumns = `id, reversed_by AS "reversedBy", reversed_at AS "reversedAt", reason`;
const maxLineAmount = BigInt(Number.MAX_SAFE_INTEGER);
const maxPostingAmount = 9223372036854775807n;

function splitClosingLine({ account, debitMinor, creditMinor }) {
  const debit = BigInt(debitMinor);
  let remaining = debit > 0n ? debit : BigInt(creditMinor);
  if (remaining > maxPostingAmount) fail(409, 'Uma partida excede o limite suportado pelo razão.', 'RESULT_CLOSING_LEDGER_LIMIT');
  const lines = [];
  while (remaining > 0n) {
    const amount = remaining > maxLineAmount ? maxLineAmount : remaining;
    lines.push({ account, debitMinor: debit > 0n ? String(amount) : '0', creditMinor: debit > 0n ? '0' : String(amount) });
    remaining -= amount;
  }
  return lines;
}

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às propostas de encerramento.', 'RESULT_CLOSING_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function dateFor(period) {
  if (typeof period !== 'string' || !periodFormat.test(period)) {
    fail(400, 'Informe o período no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  }
  return `${period}-01`;
}

function requiredReason(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_RESULT_CLOSING_PROPOSAL_REASON');
  }
  return reason.trim();
}

async function requireOpenPeriod(client, companyId, date) {
  const { rows: [period] } = await client.query(`SELECT status FROM erp_accounting_period
    WHERE company_id = $1 AND period = $2 FOR SHARE`, [companyId, date]);
  if (period?.status !== 'OPEN') {
    fail(409, 'A competência deve estar cadastrada e aberta.', 'RESULT_CLOSING_PERIOD_NOT_OPEN');
  }
}

async function readResultClosingProposals(db, actor, { period, status, postingStatus, reviewedFrom, reviewedTo, asOf, limit, cursor } = {}) {
  const keys = scope(actor, ['controller', 'accounting_manager']);
  const date = period === undefined ? null : dateFor(period);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_RESULT_CLOSING_PROPOSAL_CUTOFF');
  }
  if (status !== undefined && !proposalStatuses.has(status)) {
    fail(400, 'Informe uma situação de revisão válida.', 'INVALID_RESULT_CLOSING_PROPOSAL_STATUS');
  }
  if (postingStatus !== undefined && !postingStatuses.has(postingStatus)) {
    fail(400, 'Informe uma situação de contabilização válida.', 'INVALID_RESULT_CLOSING_POSTING_STATUS');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
      || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de datas do parecer em UTC.', 'INVALID_RESULT_CLOSING_PROPOSAL_REVIEW_RANGE');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 propostas.', 'INVALID_RESULT_CLOSING_PROPOSAL_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido de proposta.', 'INVALID_RESULT_CLOSING_PROPOSAL_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(`WITH boundary AS (
    SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
  ), scoped AS NOT MATERIALIZED (
    SELECT proposal.id, period, equity_account, snapshot, created_by, created_at, reason, ends_at,
      CASE WHEN review.visible THEN status ELSE 'PENDING' END AS status,
      CASE WHEN review.visible THEN reviewed_by END AS reviewed_by,
      CASE WHEN review.visible THEN reviewed_at END AS reviewed_at,
      CASE WHEN review.visible THEN review_reason END AS review_reason
    FROM erp_result_closing_proposal proposal CROSS JOIN boundary
    CROSS JOIN LATERAL (SELECT ends_at IS NULL OR reviewed_at < ends_at AS visible) review
    WHERE ${scopeSql} AND ($3::date IS NULL OR period = $3)
      AND (ends_at IS NULL OR created_at < ends_at)
  ), filtered AS NOT MATERIALIZED (
    SELECT proposal.* FROM scoped proposal WHERE ($4::text IS NULL OR status = $4)
      AND ($5::text IS NULL OR $5 = coalesce((
        SELECT CASE WHEN reversal.id IS NULL THEN 'POSTED' ELSE 'REVERSED' END
        FROM erp_result_closing_posting posting
        LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
          AND (ends_at IS NULL OR reversal.reversed_at < ends_at)
        WHERE posting.proposal_id = proposal.id AND (ends_at IS NULL OR posting.posted_at < ends_at)
      ), 'UNPOSTED'))
      AND ($7::date IS NULL OR reviewed_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
      AND ($8::date IS NULL OR reviewed_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ), anchor AS (
    SELECT period, created_at, id FROM filtered WHERE id = $9::uuid
  ), page AS (
    SELECT * FROM filtered WHERE $9::uuid IS NULL OR (period, created_at, id) < (SELECT period, created_at, id FROM anchor)
    ORDER BY period DESC, created_at DESC, id DESC LIMIT $6
  )
  SELECT ${columns}, (SELECT to_jsonb(posted) FROM (
      SELECT ${postingColumns}, (SELECT to_jsonb(reversed) FROM (
        SELECT ${reversalColumns}, to_char(posting.period, 'YYYY-MM') AS period,
          to_char(posting.accounting_date, 'YYYY-MM-DD') AS "accountingDate"
        FROM erp_result_closing_reversal WHERE posting_id = posting.id AND (proposal.ends_at IS NULL OR reversed_at < proposal.ends_at)
      ) reversed) AS reversal FROM erp_result_closing_posting posting WHERE proposal_id = proposal.id
        AND (proposal.ends_at IS NULL OR posting.posted_at < proposal.ends_at)
    ) posted) AS posting, counts.total, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) counts
    LEFT JOIN page proposal ON true ORDER BY proposal.period DESC, proposal.created_at DESC, proposal.id DESC`,
  [...keys, date, status ?? null, postingStatus ?? null, size + 1, reviewedFrom ?? null, reviewedTo ?? null, cursor ?? null, paged, asOf ?? null]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor do recorte de propostas consultado.', 'INVALID_RESULT_CLOSING_PROPOSAL_CURSOR');
  const proposals = rows[0].id ? rows.slice(0, size).map(({ total, cursorFound, ...row }) => row) : [];
  const truncated = rows.length > size;
  const filters = { period: period ?? null, ...Object.fromEntries(Object.entries({
    status, postingStatus, reviewedFrom, reviewedTo, asOf, limit: limit === undefined ? undefined : size, cursor: cursor?.toLowerCase(),
  }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { proposals, truncated,
    ...(asOf === undefined ? {} : { asOf }),
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? proposals.at(-1).id : null } : {}) } };
}

export async function listResultClosingProposals(db, actor, selection) {
  return (await readResultClosingProposals(db, actor, selection)).report;
}

export async function exportResultClosingProposals(db, actor, selection) {
  const { filters, report } = await readResultClosingProposals(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

function previewClosingProposal(db, actor, { period, equityAccount }) {
  return previewResultClosing(db, actor, { period, equityAccount }).catch(error => {
    if (error.code === 'INVALID_RESULT_CLOSING_ACCOUNT') return null;
    throw error;
  });
}

function closingEvidenceRows(snapshot) {
  const rows = new Map();
  const remember = (currency, kind, line) => {
    rows.set(JSON.stringify([currency, kind, line.account]), { currency, kind, ...line });
  };
  for (const { currency, lines, counterpart } of snapshot.currencies) {
    for (const line of lines) remember(currency, 'RESULT', line);
    if (counterpart) remember(currency, 'COUNTERPART', counterpart);
  }
  for (const line of snapshot.unclassifiedAccounts) remember(line.currency, 'UNCLASSIFIED', line);
  return rows;
}

export async function compareResultClosingProposal(db, actor, proposalId) {
  const keys = scope(actor, ['controller', 'accounting_manager']);
  if (typeof proposalId !== 'string' || proposalId.length !== 36 || !uuid.test(proposalId)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  const { rows: [proposal] } = await db.query(`SELECT ${columns}, (
    SELECT CASE WHEN reversal.id IS NOT NULL THEN 'REVERSED' ELSE 'POSTED' END
    FROM erp_result_closing_posting posting
    LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
    WHERE posting.proposal_id = proposal.id
  ) AS "postingStatus" FROM erp_result_closing_proposal proposal WHERE ${scopeSql} AND id = $3`, [...keys, proposalId]);
  if (!proposal) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  const report = { schemaVersion: 1, proposalId: proposal.id, period: proposal.period, equityAccount: proposal.equityAccount };
  if (proposal.postingStatus || proposal.status === 'REJECTED') {
    return { ...report, status: proposal.postingStatus ?? 'REJECTED', differences: [] };
  }
  const current = await previewClosingProposal(db, actor, proposal);
  if (!current) return { ...report, status: 'COUNTERPART_UNAVAILABLE', differences: [] };

  const proposedRows = closingEvidenceRows(proposal.snapshot);
  const currentRows = closingEvidenceRows(current);
  const differences = [];
  for (const key of [...new Set([...proposedRows.keys(), ...currentRows.keys()])].sort()) {
    const proposed = proposedRows.get(key) ?? null;
    const actual = currentRows.get(key) ?? null;
    if (!isDeepStrictEqual(proposed, actual)) differences.push({ proposed, current: actual });
  }
  return { ...report, status: isDeepStrictEqual(proposal.snapshot, current) ? 'CURRENT' : 'CHANGED', differences };
}

export async function reviewResultClosingLaterMovements(db, actor, proposalId, { impact, cursor, limit } = {}) {
  const keys = scope(actor, ['controller', 'accounting_manager']);
  if (typeof proposalId !== 'string' || !uuid.test(proposalId)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  if (impact !== undefined && !['RESULT', 'UNCLASSIFIED', 'OTHER'].includes(impact)) {
    fail(400, 'Informe um impacto contábil válido.', 'INVALID_RESULT_CLOSING_MOVEMENT_IMPACT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor !== cursor.trim()
    || !/^[1-9]\d{0,18}$/.test(cursor) || BigInt(cursor) > maxPostingAmount)) {
    fail(400, 'Informe um cursor válido do razão.', 'INVALID_RESULT_CLOSING_MOVEMENT_CURSOR');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 lançamentos.', 'INVALID_RESULT_CLOSING_MOVEMENT_LIMIT');
  }
  const { rows: [report] } = await db.query(`
    WITH target AS (
      SELECT proposal.id AS proposal_id, posting.id AS posting_id, proposal.period, reversal.id AS reversal_id,
        (SELECT max(entry.id) FROM erp_ledger_entry entry
          WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period = proposal.period
            AND entry.module = 'result_closing' AND entry.document_id = posting.id AND entry.reversal_of IS NULL) AS boundary_id
      FROM erp_result_closing_proposal proposal
      LEFT JOIN erp_result_closing_posting posting ON posting.proposal_id = proposal.id
      LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
      WHERE proposal.company_id = $1 AND proposal.branch_id = $2 AND proposal.id = $3
    ), later AS (
      SELECT entry.id, entry.module, entry.document_id AS "documentId", entry.source_type AS "sourceType",
        entry.source_reference AS "sourceReference", entry.occurred_at AS "occurredAt", entry.currency,
        count(*) FILTER (WHERE chart.type IN ('REVENUE', 'EXPENSE')) AS result_count,
        count(*) FILTER (WHERE chart.code IS NULL) AS unclassified_count
      FROM target JOIN erp_ledger_entry entry ON entry.company_id = $1 AND entry.branch_id = $2
        AND entry.period = target.period AND entry.id > target.boundary_id
        AND NOT (entry.module = 'result_closing' AND entry.document_id = target.posting_id)
      JOIN erp_ledger_line line ON line.entry_id = entry.id
      LEFT JOIN erp_chart_account chart ON chart.company_id = entry.company_id AND chart.code = line.account
      GROUP BY entry.id
    ), filtered AS (
      SELECT * FROM later
      WHERE $5::text IS NULL OR ($5 = 'RESULT' AND result_count > 0)
        OR ($5 = 'UNCLASSIFIED' AND unclassified_count > 0)
        OR ($5 = 'OTHER' AND result_count = 0 AND unclassified_count = 0)
    ), recent AS (
      SELECT id AS sort_id, id::text, module, "documentId", "sourceType", "sourceReference", "occurredAt", currency,
        result_count::text AS "resultLineCount", unclassified_count::text AS "unclassifiedLineCount"
      FROM filtered WHERE ($6::bigint IS NULL OR filtered.id < $6) ORDER BY filtered.id DESC LIMIT $4
    ), result_balances AS (
      SELECT line.account, chart.type, entry.currency, sum(line.debit_minor - line.credit_minor)::text AS "closingMinor"
      FROM target JOIN erp_ledger_entry entry ON entry.company_id = $1 AND entry.branch_id = $2 AND entry.period <= target.period
      JOIN erp_ledger_line line ON line.entry_id = entry.id
      JOIN erp_chart_account chart ON chart.company_id = entry.company_id AND chart.code = line.account
        AND chart.type IN ('REVENUE', 'EXPENSE')
      GROUP BY line.account, chart.type, entry.currency
    ) SELECT proposal_id AS "proposalId", posting_id AS "postingId", to_char(period, 'YYYY-MM') AS period,
      CASE WHEN reversal_id IS NULL THEN 'POSTED' ELSE 'REVERSED' END AS status, boundary_id::text AS "ledgerBoundaryId",
      (SELECT jsonb_build_object('entryCount', count(*)::text, 'resultEntryCount', count(*) FILTER (WHERE result_count > 0)::text,
        'unclassifiedEntryCount', count(*) FILTER (WHERE unclassified_count > 0)::text) FROM filtered) AS summary,
      coalesce((SELECT jsonb_agg(to_jsonb(recent) - 'sort_id' ORDER BY sort_id DESC) FROM recent), '[]') AS entries,
      coalesce((SELECT jsonb_agg(to_jsonb(result_balances) ORDER BY currency, account) FROM result_balances), '[]') AS "resultBalances"
    FROM target`, [...keys, proposalId, size + 1, impact ?? null, cursor ?? null]);
  if (!report) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  if (!report.postingId) fail(409, 'Efetive o encerramento para consultar movimentos posteriores.', 'RESULT_CLOSING_NOT_POSTED');
  if (!report.ledgerBoundaryId) fail(409, 'As partidas originais não identificam a sequência do encerramento.', 'RESULT_CLOSING_BOUNDARY_MISSING');
  const entries = report.entries.slice(0, size);
  const truncated = report.entries.length > size;
  return { ...report, entries, truncated, ...(truncated ? { nextCursor: entries.at(-1).id } : {}) };
}

export async function auditResultClosingPosting(db, actor, proposalId) {
  const keys = scope(actor, ['controller', 'accounting_manager']);
  if (typeof proposalId !== 'string' || proposalId.length !== 36 || !uuid.test(proposalId)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  const { rows: [proposal] } = await db.query(`SELECT to_char(proposal.period, 'YYYY-MM') AS period,
    posting.id AS "postingId", posting.journal AS "postingJournal",
    reversal.id AS "reversalId", reversal.journal AS "reversalJournal"
    FROM erp_result_closing_proposal proposal
    LEFT JOIN erp_result_closing_posting posting ON posting.proposal_id = proposal.id
    LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
    WHERE proposal.company_id = $1 AND proposal.branch_id = $2 AND proposal.id = $3`, [...keys, proposalId]);
  if (!proposal) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  const { period, postingId, reversalId, postingJournal, reversalJournal } = proposal;
  if (!postingId) fail(409, 'Efetive o encerramento para conferir as partidas no razão.', 'RESULT_CLOSING_NOT_POSTED');
  const { rows: actualRows } = await db.query(`SELECT entry.id::text AS "ledgerId", entry.source_entry_id AS id,
    to_char(entry.period, 'YYYY-MM') AS period, entry.currency, entry.source_type AS "sourceType",
    entry.source_reference AS "sourceReference", entry.reversal_of AS "reversalOf", entry.occurred_at AS "occurredAt",
    coalesce((SELECT jsonb_agg(jsonb_build_object('lineNumber', line_number, 'account', account,
      'debitMinor', debit_minor::text, 'creditMinor', credit_minor::text) ORDER BY line_number)
      FROM erp_ledger_line WHERE entry_id = entry.id), '[]') AS lines
    FROM erp_ledger_entry entry WHERE ${scopeSql} AND module = 'result_closing' AND document_id = $3
    ORDER BY entry.id`, [...keys, postingId]);
  const expectedRows = [...postingJournal, ...(reversalJournal ?? [])].map(entry => ({
    id: entry.id, period, currency: entry.currency, sourceType: entry.sourceType, sourceReference: entry.sourceId,
    reversalOf: entry.reversalOf ?? null, occurredAt: entry.occurredAt,
    lines: entry.lines.map(({ account, debitMinor, creditMinor }, index) => ({
      lineNumber: index + 1, account, debitMinor: String(debitMinor), creditMinor: String(creditMinor),
    })),
  }));
  const actualById = new Map(actualRows.map(({ occurredAt, ...row }) => [row.id, { ...row, occurredAt: occurredAt.toISOString() }]));
  const summary = { matched: 0, missing: 0, extra: 0, mismatched: 0 };
  const entries = expectedRows.map(expected => {
    const actual = actualById.get(expected.id) ?? null;
    actualById.delete(expected.id);
    const changedFields = actual ? Object.keys(expected).filter(key => key !== 'id' && !isDeepStrictEqual(expected[key], actual[key])) : [];
    const status = !actual ? 'MISSING' : changedFields.length ? 'MISMATCHED' : 'MATCHED';
    summary[status.toLowerCase()]++;
    return { status, changedFields, expected, actual };
  });
  for (const actual of actualById.values()) {
    summary.extra++;
    entries.push({ status: 'EXTRA', changedFields: [], expected: null, actual });
  }
  return { schemaVersion: 1, proposalId: proposalId.toLowerCase(), period, postingId, reversalId,
    status: summary.missing || summary.extra || summary.mismatched ? 'DIVERGENT' : 'CONSISTENT', summary, entries };
}

export async function createResultClosingProposal(client, actor, { period, equityAccount, reason } = {}) {
  const keys = scope(actor, ['controller']);
  const date = dateFor(period);
  if (typeof equityAccount !== 'string' || !accountCode.test(equityAccount)) {
    fail(400, 'Informe a conta patrimonial da contrapartida.', 'INVALID_RESULT_CLOSING_ACCOUNT');
  }
  const note = requiredReason(reason);
  await requireOpenPeriod(client, actor.companyId, date);
  const snapshot = await previewResultClosing(client, actor, { period, equityAccount });
  if (snapshot.unclassifiedAccounts.some(row => row.closingMinor !== '0')) {
    fail(409, 'Classifique as contas com saldo antes de propor o encerramento.', 'RESULT_CLOSING_UNCLASSIFIED_ACCOUNTS');
  }
  if (!snapshot.currencies.length) {
    fail(409, 'A competência não tem saldos de resultado para encerrar.', 'RESULT_CLOSING_EMPTY');
  }
  const { rows: [proposal] } = await client.query(`INSERT INTO erp_result_closing_proposal
    (company_id, branch_id, period, id, equity_account, snapshot, created_by, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [...keys, date, randomUUID(), equityAccount, snapshot, actor.id, note]);
  if (!proposal) fail(409, 'Já há uma proposta pendente nesta competência e filial.', 'RESULT_CLOSING_PROPOSAL_CONFLICT');
  return proposal;
}

export async function reviewResultClosingProposal(client, actor, id, { decision, reason } = {}) {
  const keys = scope(actor, ['accounting_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe uma decisão válida.', 'INVALID_RESULT_CLOSING_PROPOSAL_DECISION');
  }
  const note = requiredReason(reason);
  const filters = [...keys, id];
  const { rows: [proposal] } = await client.query(`SELECT ${columns} FROM erp_result_closing_proposal
    WHERE ${scopeSql} AND id = $3 FOR UPDATE`, filters);
  if (!proposal) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  if (proposal.createdBy === actor.id) fail(403, 'A proposta exige revisão independente.', 'RESULT_CLOSING_PROPOSAL_SEGREGATION');
  if (proposal.status !== 'PENDING') fail(409, 'A proposta já recebeu revisão.', 'RESULT_CLOSING_PROPOSAL_REVIEWED');
  if (decision === 'approve') {
    await requireOpenPeriod(client, actor.companyId, dateFor(proposal.period));
    const current = await previewClosingProposal(client, actor, proposal);
    if (!isDeepStrictEqual(current, proposal.snapshot)) {
      fail(409, 'Os saldos ou a classificação mudaram desde a proposta. Registre uma nova proposta.', 'RESULT_CLOSING_PROPOSAL_STALE');
    }
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_result_closing_proposal SET status = $4,
    reviewed_by = $5, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $6
    WHERE ${scopeSql} AND id = $3 RETURNING ${columns}`,
  [...filters, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, note]);
  return reviewed;
}

export async function postResultClosingProposal(client, actor, id, { reason } = {}) {
  const keys = scope(actor, ['accounting_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  const note = requiredReason(reason);
  const { rows: [proposal] } = await client.query(`SELECT ${columns} FROM erp_result_closing_proposal
    WHERE ${scopeSql} AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!proposal) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  if (proposal.createdBy === actor.id) fail(403, 'A efetivação exige um responsável distinto do proponente.', 'RESULT_CLOSING_PROPOSAL_SEGREGATION');
  if (proposal.status !== 'APPROVED') fail(409, 'A proposta precisa estar aprovada.', 'RESULT_CLOSING_PROPOSAL_NOT_APPROVED');
  const date = dateFor(proposal.period);

  // All operational journal writers use the shared lock for this branch, including writers to earlier competencies.
  await lockBranchLedger(client, actor, true);
  const { rowCount: alreadyPosted } = await client.query('SELECT 1 FROM erp_result_closing_posting WHERE proposal_id = $1', [id]);
  if (alreadyPosted) fail(409, 'Esta proposta já foi efetivada.', 'RESULT_CLOSING_ALREADY_POSTED');
  const { rows: [previous] } = await client.query(`
    SELECT posting.id, reversal.id IS NOT NULL AS reversed,
      candidate.created_at >= reversal.reversed_at AS "createdAfterReversal"
    FROM erp_result_closing_posting posting
    JOIN erp_result_closing_proposal candidate ON candidate.id = $4
    LEFT JOIN erp_result_closing_reversal reversal ON reversal.posting_id = posting.id
    WHERE posting.company_id = $1 AND posting.branch_id = $2 AND posting.period = $3
      AND NOT EXISTS (
        SELECT 1 FROM erp_result_closing_posting successor WHERE successor.supersedes_posting_id = posting.id
      )`, [...keys, date, id]);
  if (previous && !previous.reversed) {
    fail(409, 'A filial já tem um encerramento vigente nesta competência.', 'RESULT_CLOSING_ALREADY_POSTED');
  }
  if (previous && !previous.createdAfterReversal) {
    fail(409, 'Crie e revise uma nova proposta após o estorno.', 'RESULT_CLOSING_REAPPLICATION_REQUIRES_NEW_PROPOSAL');
  }
  await requireOpenPeriod(client, actor.companyId, date);
  const { rows: [calendar] } = await client.query(`SELECT to_char(c.day, 'YYYY-MM-DD') AS "accountingDate",
      (c.day + time '12:00') AT TIME ZONE policy.time_zone AS "occurredAt"
    FROM erp_accounting_policy policy CROSS JOIN LATERAL (SELECT ($2::date + interval '1 month')::date - 1 AS day) c
    WHERE policy.company_id = $1 FOR SHARE OF policy`, [actor.companyId, date]);
  if (!calendar) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');

  const accounts = [...new Set([proposal.equityAccount, ...proposal.snapshot.currencies.flatMap(group => group.lines.map(line => line.account))])];
  const { rowCount: activeAccounts } = await client.query(`SELECT code FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable ORDER BY code FOR SHARE`, [actor.companyId, accounts]);
  if (activeAccounts !== accounts.length) fail(409, 'As contas precisam estar ativas e lançáveis.', 'RESULT_CLOSING_PROPOSAL_STALE');
  const current = await previewResultClosing(client, actor, { period: proposal.period, equityAccount: proposal.equityAccount });
  if (!isDeepStrictEqual(current, proposal.snapshot)) {
    fail(409, 'Os saldos ou a classificação mudaram desde a proposta. Registre uma nova proposta.', 'RESULT_CLOSING_PROPOSAL_STALE');
  }

  const entries = current.currencies.map(({ currency, lines, counterpart }) => ({
    id: `${id}:${currency}`, currency, occurredAt: calendar.occurredAt.toISOString(), sourceType: 'result_closing', sourceId: id,
    lines: [...lines, ...(counterpart ? [counterpart] : [])].flatMap(splitClosingLine),
  }));
  const { rows: [posting] } = await client.query(`INSERT INTO erp_result_closing_posting
    (company_id, branch_id, period, proposal_id, id, accounting_date, posted_by, reason, journal, supersedes_posting_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING ${postingColumns}`,
  [...keys, date, id, randomUUID(), calendar.accountingDate, actor.id, note, JSON.stringify(entries), previous?.id ?? null]);
  if (!posting) fail(409, 'A filial já tem um encerramento efetivado nesta competência.', 'RESULT_CLOSING_ALREADY_POSTED');
  await postJournalDelta(client, actor, { module: 'result_closing', documentId: posting.id, entries });
  return posting;
}

export async function reverseResultClosingPosting(client, actor, id, { reason } = {}) {
  const keys = scope(actor, ['accounting_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) {
    fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  }
  const note = requiredReason(reason);
  const { rows: [proposal] } = await client.query(`SELECT ${columns} FROM erp_result_closing_proposal
    WHERE ${scopeSql} AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!proposal) fail(404, 'Proposta de encerramento não encontrada.', 'RESULT_CLOSING_PROPOSAL_NOT_FOUND');
  if (proposal.createdBy === actor.id) fail(403, 'O estorno exige um responsável distinto do proponente.', 'RESULT_CLOSING_PROPOSAL_SEGREGATION');

  await lockBranchLedger(client, actor, true);
  const { rows: [posting] } = await client.query(`SELECT ${postingColumns}, journal FROM erp_result_closing_posting
    WHERE ${scopeSql} AND proposal_id = $3`, [...keys, id]);
  if (!posting) fail(409, 'Efetive o encerramento antes de solicitar o estorno.', 'RESULT_CLOSING_NOT_POSTED');
  const { rowCount: alreadyReversed } = await client.query('SELECT 1 FROM erp_result_closing_reversal WHERE posting_id = $1', [posting.id]);
  if (alreadyReversed) fail(409, 'Este encerramento já foi estornado.', 'RESULT_CLOSING_ALREADY_REVERSED');
  await requireOpenPeriod(client, actor.companyId, dateFor(posting.period));

  const { rows: [calendar] } = await client.query(`SELECT ($2::date + time '12:00') AT TIME ZONE time_zone AS "occurredAt"
    FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE`, [actor.companyId, posting.accountingDate]);
  if (!calendar) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');

  const reversalId = randomUUID();
  const journal = posting.journal.map(entry => ({
    id: `${reversalId}:${entry.currency}`, currency: entry.currency, occurredAt: calendar.occurredAt.toISOString(),
    sourceType: 'result_closing_reversal', sourceId: posting.id, reversalOf: entry.id,
    lines: entry.lines.map(({ account, debitMinor, creditMinor }) => ({ account, debitMinor: creditMinor, creditMinor: debitMinor })),
  }));
  const { rows: [reversal] } = await client.query(`INSERT INTO erp_result_closing_reversal
    (id, posting_id, journal, reversed_by, reason) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (posting_id) DO NOTHING RETURNING ${reversalColumns}`,
  [reversalId, posting.id, JSON.stringify(journal), actor.id, note]);
  if (!reversal) fail(409, 'Este encerramento já foi estornado.', 'RESULT_CLOSING_ALREADY_REVERSED');
  // The reversal keeps the ledger document ID so reversal_of references the original entry.
  await postJournalDelta(client, actor, { module: 'result_closing', documentId: posting.id, entries: journal });
  return { ...reversal, period: posting.period, accountingDate: posting.accountingDate };
}
