import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { postJournalDelta } from './index.mjs';

const pageSize = 100;
const months = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const idFormat = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const source = `
  FROM erp_ledger_entry entry
  JOIN erp_accounting_opening opening ON opening.id = entry.document_id
    AND opening.company_id = entry.company_id AND opening.branch_id = entry.branch_id
    AND opening.status = 'APPLIED' AND opening.id::text = entry.source_entry_id
    AND opening.currency = entry.currency AND opening.period = entry.period
    AND opening.reference = entry.source_reference AND opening.effective_at = entry.occurred_at
  WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.module = 'opening_balance'
    AND entry.source_type = 'opening_balance' AND entry.reversal_of IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM erp_accounting_correction correction
      WHERE correction.entry_id = entry.id AND correction.status <> 'REJECTED'
    )
    AND opening.lines = (
      SELECT jsonb_agg(jsonb_build_object('account', line.account,
        'debitMinor', line.debit_minor, 'creditMinor', line.credit_minor) ORDER BY line.line_number)
      FROM erp_ledger_line line WHERE line.entry_id = entry.id
    )`;
const sourceColumns = `entry.id::text AS "entryId", opening.reference, to_char(opening.period, 'YYYY-MM') AS period,
  opening.currency, opening.lines`;
const columns = `id, entry_id::text AS "entryId", source_reference AS "sourceReference",
  to_char(source_period, 'YYYY-MM') AS "sourcePeriod", to_char(period, 'YYYY-MM') AS period, currency,
  lines, status, reason, created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason", posted_entry_id::text AS "postedEntryId"`;

function scope(actor, roles = ['controller', 'accounting_manager']) {
  if (!roles.includes(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à retificação contábil.', 'ACCOUNTING_CORRECTION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function justification(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400 || value.includes('\0')) {
    fail(400, 'Informe a justificativa com até 400 caracteres.', 'INVALID_ACCOUNTING_CORRECTION_REASON');
  }
  return value.trim();
}

function exactView(row) {
  return { ...row, lines: row.lines.map(line => ({
    account: line.account, debitMinor: String(line.debitMinor), creditMinor: String(line.creditMinor),
  })) };
}

export async function listCorrectionSources(db, actor, { entryId, period, reference } = {}) {
  const params = scope(actor);
  const sourceReference = typeof reference === 'string' ? reference.trim() : '';
  if ((entryId !== undefined && (typeof entryId !== 'string' || entryId !== entryId.trim() || !/^[1-9][0-9]{0,18}$/.test(entryId)
    || BigInt(entryId) > 9223372036854775807n))
    || (period !== undefined && (typeof period !== 'string' || period.length !== 7 || !months.test(period)))
    || (reference !== undefined && (!sourceReference || sourceReference.length > 100 || sourceReference.includes('\0')))) {
    fail(400, 'Informe o lançamento, a competência original ou a referência completa da abertura.', 'INVALID_ACCOUNTING_CORRECTION_SOURCE_FILTER');
  }
  const { rows } = await db.query(`SELECT ${sourceColumns} ${source}
    AND ($3::bigint IS NULL OR entry.id = $3)
    AND ($4::date IS NULL OR entry.period = $4)
    AND ($5::text IS NULL OR lower(opening.reference) = lower($5))
    ORDER BY entry.period DESC, entry.id DESC LIMIT $6`,
  [...params, entryId ?? null, period ? `${period}-01` : null, sourceReference || null, pageSize + 1]);
  return { sources: rows.slice(0, pageSize).map(exactView), truncated: rows.length > pageSize };
}

async function readAccountingCorrections(db, actor, { status, period, entryId, limit, cursor } = {}) {
  const params = scope(actor);
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as retificações contábeis.', 'INVALID_ACCOUNTING_CORRECTION_STATUS');
  }
  if ((period !== undefined && (typeof period !== 'string' || period.length !== 7 || !months.test(period)))
      || (entryId !== undefined && (typeof entryId !== 'string' || entryId.trim() !== entryId
        || !/^[1-9][0-9]{0,18}$/.test(entryId) || BigInt(entryId) > 9223372036854775807n))) {
    fail(400, 'Informe uma competência ou um identificador de lançamento original válido.', 'INVALID_ACCOUNTING_CORRECTION_FILTER');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 retificações.', 'INVALID_ACCOUNTING_CORRECTION_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !idFormat.test(cursor))) {
    fail(400, 'Informe um cursor válido da fila de retificações.', 'INVALID_ACCOUNTING_CORRECTION_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(`WITH filtered AS NOT MATERIALIZED (
    SELECT * FROM erp_accounting_correction WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR status = $3)
      AND ($5::date IS NULL OR period = $5) AND ($6::bigint IS NULL OR entry_id = $6)
  ), anchor AS (
    SELECT created_at, id FROM filtered WHERE id = $7::uuid
  ), page AS (
    SELECT ${columns} FROM filtered WHERE $7::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
    ORDER BY created_at DESC, id DESC LIMIT $4
  ) SELECT page.*, counts.total, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
  FROM (SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) counts
  LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`,
  [...params, status ?? null, size + 1, period ? `${period}-01` : null, entryId ?? null, cursor ?? null, paged]);
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor do recorte de retificações consultado.', 'INVALID_ACCOUNTING_CORRECTION_CURSOR');
  const corrections = rows[0].id ? rows.slice(0, size).map(({ total, cursorFound, ...row }) => exactView(row)) : [];
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status, period, entryId, limit: limit === undefined ? undefined : size,
    cursor: cursor?.toLowerCase() }).filter(([, value]) => value !== undefined));
  return { filters, report: { corrections, truncated,
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? corrections.at(-1).id : null } : {}) } };
}

export async function listAccountingCorrections(db, actor, selection) {
  return (await readAccountingCorrections(db, actor, selection)).report;
}

export async function exportAccountingCorrections(db, actor, selection) {
  const { filters, report } = await readAccountingCorrections(db, actor, selection);
  return { schemaVersion: 1, ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function exportAccountingCorrectionDossier(db, actor, id) {
  const params = scope(actor);
  if (typeof id !== 'string' || id.length !== 36 || !idFormat.test(id)) {
    fail(404, 'Retificação contábil não encontrada nesta filial.', 'ACCOUNTING_CORRECTION_NOT_FOUND');
  }
  const { rows: [row] } = await db.query(`SELECT ${columns}, ARRAY(
      SELECT jsonb_build_object('id', opening.id, 'reference', opening.reference,
        'period', to_char(opening.period, 'YYYY-MM'), 'status', opening.status)
      FROM erp_accounting_opening opening WHERE opening.company_id = correction.company_id
        AND opening.branch_id = correction.branch_id AND opening.correction_id = correction.id
      ORDER BY opening.created_at DESC, opening.id DESC LIMIT $4
    ) AS replacements
    FROM erp_accounting_correction correction WHERE company_id = $1 AND branch_id = $2 AND id = $3`, [...params, id, pageSize + 1]);
  if (!row) fail(404, 'Retificação contábil não encontrada nesta filial.', 'ACCOUNTING_CORRECTION_NOT_FOUND');
  const { replacements, ...record } = row;
  return { schemaVersion: 1, correction: exactView(record), replacements: replacements.slice(0, pageSize),
    replacementsTruncated: replacements.length > pageSize };
}

export async function createAccountingCorrection(client, actor, { entryId, period, reason } = {}) {
  const params = scope(actor, ['controller']);
  if (typeof entryId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(entryId) || BigInt(entryId) > 9223372036854775807n
    || typeof period !== 'string' || !months.test(period)) {
    fail(400, 'Informe o lançamento de abertura e a competência da retificação.', 'INVALID_ACCOUNTING_CORRECTION');
  }
  const explanation = justification(reason);
  const { rows: [original] } = await client.query(`SELECT ${sourceColumns} ${source} AND entry.id = $3`, [...params, entryId]);
  if (!original) fail(404, 'Lançamento de abertura elegível não encontrado nesta filial.', 'ACCOUNTING_CORRECTION_SOURCE_NOT_FOUND');
  if (period < original.period) {
    fail(409, 'A competência da retificação deve ser igual ou posterior à abertura.', 'ACCOUNTING_CORRECTION_PERIOD_BEFORE_SOURCE');
  }
  const lines = original.lines.map(line => ({ account: line.account, debitMinor: line.creditMinor, creditMinor: line.debitMinor }));
  const { rows: [created] } = await client.query(`
    INSERT INTO erp_accounting_correction (id, company_id, branch_id, entry_id, source_reference, source_period, period, currency, lines, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT (entry_id) WHERE status <> 'REJECTED' DO NOTHING RETURNING ${columns}`,
  [randomUUID(), ...params, entryId, original.reference, `${original.period}-01`, `${period}-01`, original.currency,
    JSON.stringify(lines), explanation, actor.id]);
  if (!created) fail(409, 'Já existe uma retificação ativa para este lançamento.', 'ACCOUNTING_CORRECTION_ALREADY_EXISTS');
  return exactView(created);
}

export async function reviewAccountingCorrection(client, actor, id, { decision, reason } = {}) {
  const params = scope(actor, ['accounting_manager']);
  if (typeof id !== 'string' || !idFormat.test(id) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe a retificação e a decisão de revisão.', 'INVALID_ACCOUNTING_CORRECTION_REVIEW');
  }
  const explanation = justification(reason);
  const { rows: [pending] } = await client.query(`SELECT ${columns} FROM erp_accounting_correction
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...params, id]);
  if (!pending) fail(404, 'Retificação não encontrada nesta filial.', 'ACCOUNTING_CORRECTION_NOT_FOUND');
  if (pending.createdBy === actor.id) fail(403, 'A retificação exige revisão independente.', 'ACCOUNTING_CORRECTION_SEGREGATION');
  if (pending.status !== 'PENDING') fail(409, 'A retificação já recebeu uma decisão.', 'ACCOUNTING_CORRECTION_ALREADY_REVIEWED');

  let effectiveAt = null;
  let postedEntryId = null;
  if (decision === 'approve') {
    const { rows: [policy] } = await client.query(
      `SELECT $2::date::timestamp AT TIME ZONE time_zone AS effective
       FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE`, [actor.companyId, `${pending.period}-01`],
    );
    if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
    effectiveAt = policy.effective.toISOString();
    await postJournalDelta(client, actor, { module: 'correction', documentId: id,
      entries: [{ id, sourceType: 'opening_reversal', sourceId: pending.sourceReference,
        occurredAt: effectiveAt, currency: pending.currency, lines: pending.lines }],
    });
    const { rows: [posted] } = await client.query(`SELECT id FROM erp_ledger_entry
      WHERE company_id = $1 AND branch_id = $2 AND module = 'correction' AND document_id = $3 AND source_entry_id = $3::text`,
    [...params, id]);
    postedEntryId = posted.id;
  }
  const { rows: [reviewed] } = await client.query(`
    UPDATE erp_accounting_correction SET status = $4, reviewed_by = $5, reviewed_at = clock_timestamp(),
      review_reason = $6, effective_at = $7, posted_entry_id = $8 WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
  [...params, id, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, explanation, effectiveAt, postedEntryId]);
  return exactView(reviewed);
}
