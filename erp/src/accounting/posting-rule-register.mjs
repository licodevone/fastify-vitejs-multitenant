import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

export async function readPostingRuleRegister(db, keys, { currency, status, asOf }, table, accounts) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_POSTING_RULE_CUTOFF');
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
  ) SELECT id, currency, ${accounts}, visible_status AS status, reason,
    created_by AS "createdBy", created_at AS "createdAt",
    CASE WHEN review_visible THEN reviewed_by END AS "reviewedBy",
    CASE WHEN review_visible THEN reviewed_at END AS "reviewedAt",
    CASE WHEN review_visible THEN review_reason END AS "reviewReason",
    coalesce(sequence = approved_sequence, false) AS current
    FROM ranked WHERE $4::text IS NULL OR visible_status = $4
    ORDER BY sequence DESC LIMIT 101`, [...keys, currency ?? null, status ?? null, asOf ?? null]);
  return { rules: rows.slice(0, 100), truncated: rows.length > 100 };
}
