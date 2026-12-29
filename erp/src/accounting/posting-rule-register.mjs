import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const defaultLimit = 100;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;

export async function readPostingRuleRegister(db, keys, { currency, status, account, asOf, reviewedFrom, reviewedTo, limit, cursor },
  table, accounts, accountColumns) {
  if (account !== undefined && (typeof account !== 'string' || account !== account.trim() || !accountCode.test(account))) {
    fail(400, 'Informe um código de conta contábil válido.', 'INVALID_POSTING_RULE_ACCOUNT_FILTER');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_POSTING_RULE_CUTOFF');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido para a data do parecer em UTC.', 'INVALID_POSTING_RULE_REVIEW_RANGE');
  }
  const size = limit === undefined ? defaultLimit
    : typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > defaultLimit) {
    fail(400, 'Informe um limite de 1 a 100 regras.', 'INVALID_POSTING_RULE_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor de regra válido.', 'INVALID_POSTING_RULE_CURSOR');
  }
  const { rows } = await db.query(`WITH cutoff AS (
    SELECT (($5::date + 1)::timestamp AT TIME ZONE 'UTC') AS end_at
  ), scoped AS (
    SELECT rule.*, end_at IS NULL OR reviewed_at < end_at AS review_visible,
      CASE WHEN end_at IS NOT NULL AND reviewed_at >= end_at THEN 'PENDING' ELSE status END AS visible_status
    FROM ${table} rule CROSS JOIN cutoff
    WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR currency = $3)
      AND (end_at IS NULL OR created_at < end_at)
  ), ranked AS (
    SELECT scoped.*, max(sequence) FILTER (WHERE visible_status = 'APPROVED') OVER (PARTITION BY currency) AS approved_sequence
    FROM scoped
  ), selected AS (
    SELECT * FROM ranked WHERE ($4::text IS NULL OR visible_status = $4)
      AND ($8::date IS NULL OR (review_visible AND reviewed_at >= ($8::date::timestamp AT TIME ZONE 'UTC')))
      AND ($9::date IS NULL OR (review_visible AND reviewed_at < (($9::date + 1)::timestamp AT TIME ZONE 'UTC')))
      AND ($10::text IS NULL OR $10 IN (${accountColumns.join(', ')}))
  ), anchor AS (
    SELECT sequence FROM selected WHERE id = $6::uuid
  ), page AS (
    SELECT id, sequence, currency, ${accounts}, visible_status AS status, reason,
      created_by AS "createdBy", created_at AS "createdAt",
      CASE WHEN review_visible THEN reviewed_by END AS "reviewedBy",
      CASE WHEN review_visible THEN reviewed_at END AS "reviewedAt",
      CASE WHEN review_visible THEN review_reason END AS "reviewReason",
      coalesce(sequence = approved_sequence, false) AS current
    FROM selected WHERE $6::uuid IS NULL OR sequence < (SELECT sequence FROM anchor)
    ORDER BY sequence DESC LIMIT $7
  ), summary AS (
    SELECT count(*)::text AS "filteredCount", ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM selected
  )
  SELECT page.*, summary.* FROM summary LEFT JOIN page ON true ORDER BY page.sequence DESC`,
  [...keys, currency ?? null, status ?? null, asOf ?? null, cursor ?? null, size + 1, reviewedFrom ?? null, reviewedTo ?? null, account ?? null]);
  const { filteredCount, cursorFound } = rows[0];
  if (!cursorFound) fail(400, 'Use um cursor do recorte de regras consultado.', 'INVALID_POSTING_RULE_CURSOR');
  const truncated = rows.length > size;
  const rules = rows.slice(0, size).filter(row => row.id).map(({ sequence, filteredCount, cursorFound, ...rule }) => rule);
  return { rules, truncated, ...(limit !== undefined || cursor !== undefined
    ? { filteredCount, nextCursor: truncated ? rules.at(-1).id : null } : {}) };
}
