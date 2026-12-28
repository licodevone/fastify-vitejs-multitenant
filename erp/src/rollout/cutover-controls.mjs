import { fail } from '../platform/errors.mjs';

const severePageSize = 25;
const evidenceReviewSummary = `WITH history AS (
  SELECT 'REHEARSAL' AS type, evidence.id, evidence.reference, evidence.created_at, review.status, review.reviewed_at,
    0 AS revision
  FROM erp_rollout_cutover_rehearsal evidence
  LEFT JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = evidence.id
  WHERE evidence.cutover_id = cutover.id
  UNION ALL
  SELECT 'WINDOW', evidence.id, evidence.communication_reference, evidence.created_at, review.status, review.reviewed_at,
    evidence.revision
  FROM erp_rollout_cutover_window evidence
  LEFT JOIN erp_rollout_cutover_window_review review ON review.window_id = evidence.id
  WHERE evidence.cutover_id = cutover.id
  UNION ALL
  SELECT 'EXCEPTION', evidence.id, evidence.evidence_reference, evidence.created_at, review.status, review.reviewed_at,
    evidence.revision
  FROM erp_rollout_exception evidence
  LEFT JOIN erp_rollout_exception_review review ON review.exception_id = evidence.id
  WHERE evidence.cutover_id = cutover.id
), latest AS (
  SELECT DISTINCT ON (type) type, jsonb_build_object('id', id, 'reference', reference,
    'status', coalesce(status, 'PENDING'), 'createdAt', created_at, 'reviewedAt', reviewed_at) AS entry
  FROM history ORDER BY type, revision DESC, created_at DESC, id DESC
), totals AS (
  SELECT type, count(*) FILTER (WHERE status IS NULL)::text AS pending,
    count(*) FILTER (WHERE status = 'CONFIRMED')::text AS confirmed,
    count(*) FILTER (WHERE status = 'RETURNED')::text AS returned
  FROM history GROUP BY type
)
SELECT jsonb_agg(jsonb_build_object('type', expected.type, 'latest', latest.entry,
  'pending', coalesce(totals.pending, '0'), 'confirmed', coalesce(totals.confirmed, '0'),
  'returned', coalesce(totals.returned, '0')) ORDER BY expected.position)
FROM (VALUES ('REHEARSAL', 1), ('WINDOW', 2), ('EXCEPTION', 3)) expected(type, position)
LEFT JOIN latest USING (type) LEFT JOIN totals USING (type)`;

export async function readCutoverControls(client, waveId, {
  includeEvidence = false, severeLimit, severeCursor, severeSeverity, severeStatus, severeOpenedFrom, severeOpenedTo,
  includeSupportSummary = false, includeEvidenceReview = false,
} = {}) {
  const size = severeLimit ?? severePageSize;
  const hasSevereFilter = [severeSeverity, severeStatus, severeOpenedFrom, severeOpenedTo].some(value => value !== undefined);
  const { rows: [controls] } = await client.query(`SELECT
      cutover.id AS "cutoverId",
      issue_counts."openIssues", issue_counts."openSevereIssues",
      CASE WHEN $7::boolean THEN (${evidenceReviewSummary}) END AS "evidenceReview",
      (SELECT jsonb_build_object('id', rehearsal.id, 'reference', rehearsal.reference,
          'reviewedAt', review.reviewed_at, 'reviewedBy', review.reviewed_by)
        FROM erp_rollout_cutover_rehearsal rehearsal
        JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = rehearsal.id
        WHERE rehearsal.cutover_id = cutover.id AND review.status = 'CONFIRMED'
        ORDER BY review.reviewed_at DESC, rehearsal.id DESC LIMIT 1) AS rehearsal,
      (SELECT jsonb_build_object('id', evidence.id, 'reference', evidence.communication_reference,
          'startsAt', evidence.starts_at, 'endsAt', evidence.ends_at,
          'reviewedAt', review.reviewed_at, 'reviewedBy', review.reviewed_by)
        FROM erp_rollout_cutover_window evidence
        JOIN erp_rollout_cutover_window_review review ON review.window_id = evidence.id
        WHERE evidence.cutover_id = cutover.id AND review.status = 'CONFIRMED'
        ORDER BY evidence.revision DESC LIMIT 1) AS "window",
      (SELECT jsonb_build_object('id', exception.id, 'issueId', exception.issue_id,
          'decision', exception.decision, 'reference', exception.evidence_reference,
          'reviewedAt', review.reviewed_at, 'reviewedBy', review.reviewed_by)
        FROM erp_rollout_exception exception
        JOIN erp_rollout_exception_review review ON review.exception_id = exception.id
        WHERE exception.cutover_id = cutover.id AND review.status = 'CONFIRMED'
        ORDER BY exception.revision DESC LIMIT 1) AS "effectiveDecision",
      issue_counts."severeIssues", issue_counts."cursorFound", issue_counts."supportSummary", issue_counts."severeFilteredCount"
    FROM erp_rollout_parallel_cutover cutover
    CROSS JOIN LATERAL (
      WITH anchor AS (
        SELECT id, created_at, CASE WHEN severity = 'CRITICAL' THEN 0 ELSE 1 END AS priority
        FROM erp_rollout_support_issue WHERE cutover_id = cutover.id AND id = $3::uuid AND severity IN ('HIGH', 'CRITICAL')
          AND ($6::text IS NULL OR severity = $6)
      ), active AS (
        SELECT issue.id, issue.reference, issue.severity, issue.created_at, coalesce(latest.status, 'OPEN') AS status,
          CASE WHEN issue.severity = 'CRITICAL' THEN 0 ELSE 1 END AS priority
        FROM erp_rollout_support_issue issue LEFT JOIN LATERAL (
          SELECT status FROM erp_rollout_support_issue_event WHERE issue_id = issue.id ORDER BY sequence DESC LIMIT 1
        ) latest ON true WHERE issue.cutover_id = cutover.id AND coalesce(latest.status, 'OPEN') <> 'CLOSED'
      ), selected AS (
        SELECT * FROM active WHERE severity IN ('HIGH', 'CRITICAL')
          AND ($6::text IS NULL OR severity = $6) AND ($8::text IS NULL OR status = $8)
          AND ($9::date IS NULL OR created_at >= $9::date::timestamp AT TIME ZONE 'UTC')
          AND ($10::date IS NULL OR created_at < ($10::date + 1)::timestamp AT TIME ZONE 'UTC')
      )
      SELECT ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
        count(*)::text AS "openIssues",
        count(*) FILTER (WHERE severity IN ('HIGH', 'CRITICAL'))::text AS "openSevereIssues",
        CASE WHEN $11::boolean THEN (SELECT count(*)::text FROM selected) END AS "severeFilteredCount",
        CASE WHEN $5::boolean THEN ARRAY(
          SELECT jsonb_build_object('severity', severity, 'status', status, 'count', count(*)::text, 'oldestOpenedAt', min(created_at))
          FROM active GROUP BY severity, status
          ORDER BY array_position(ARRAY['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'], severity),
            array_position(ARRAY['OPEN', 'IN_PROGRESS', 'RESOLVED'], status)
        ) END AS "supportSummary",
        ARRAY(SELECT jsonb_build_object('id', id, 'reference', reference, 'severity', severity, 'status', status)
            || CASE WHEN $8::text IS NOT NULL OR $9::date IS NOT NULL OR $10::date IS NOT NULL
              THEN jsonb_build_object('openedAt', created_at) ELSE '{}'::jsonb END
          FROM selected WHERE $2::boolean
            AND ($3::uuid IS NULL OR (priority, created_at, id) > (SELECT priority, created_at, id FROM anchor))
          ORDER BY priority, created_at, id LIMIT $4) AS "severeIssues"
      FROM active
    ) issue_counts WHERE cutover.wave_id = $1`, [
    waveId, includeEvidence, severeCursor ?? null, size + 1, includeSupportSummary, severeSeverity ?? null,
    includeEvidenceReview, severeStatus ?? null, severeOpenedFrom ?? null, severeOpenedTo ?? null, hasSevereFilter,
  ]);
  if (severeCursor !== undefined && !controls?.cursorFound) {
    fail(400, 'Use o cursor de uma ocorrência grave desta onda.', 'INVALID_ROLLOUT_CLOSURE_CURSOR');
  }
  if (!controls) return null;
  const { cutoverId, openIssues, openSevereIssues, rehearsal, window, effectiveDecision,
    severeIssues: candidates, supportSummary, severeFilteredCount, evidenceReview } = controls;
  const severeIssues = candidates.slice(0, size);
  const severeIssuesTruncated = candidates.length > size;
  const gaps = [];
  if (!rehearsal) gaps.push('CONFIRMED_REHEARSAL_MISSING');
  if (!window) gaps.push('CONFIRMED_WINDOW_MISSING');
  if (openSevereIssues !== '0') gaps.push('SEVERE_ISSUES_OPEN');
  if (effectiveDecision?.decision === 'INTERRUPT') gaps.push('INTERRUPTION_IN_EFFECT');
  return { summary: { openIssues, openSevereIssues, confirmedRehearsal: Boolean(rehearsal) }, gaps,
    ...(includeEvidence ? { evidence: { cutoverId, rehearsal, window, effectiveDecision, severeIssues, severeIssuesTruncated,
      ...(includeSupportSummary ? { supportSummary } : {}),
      ...(includeEvidenceReview ? { evidenceReview } : {}),
      ...(severeSeverity !== undefined ? { severeSeverity } : {}),
      ...(severeStatus !== undefined ? { severeStatus } : {}),
      ...(severeOpenedFrom !== undefined ? { severeOpenedFrom } : {}),
      ...(severeOpenedTo !== undefined ? { severeOpenedTo } : {}),
      ...(hasSevereFilter ? { severeFilteredCount } : {}),
      ...(severeLimit !== undefined || severeCursor !== undefined || hasSevereFilter
        ? { nextSevereCursor: severeIssuesTruncated ? severeIssues.at(-1).id : null } : {}) } } : {}) };
}
