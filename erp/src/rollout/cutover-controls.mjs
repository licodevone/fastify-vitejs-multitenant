export async function readCutoverControls(client, waveId, { includeEvidence = false } = {}) {
  const { rows: [controls] } = await client.query(`SELECT
      cutover.id AS "cutoverId",
      issue_counts."openIssues", issue_counts."openSevereIssues",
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
      issue_counts."severeIssues"
    FROM erp_rollout_parallel_cutover cutover
    CROSS JOIN LATERAL (
      WITH active AS (
        SELECT issue.id, issue.reference, issue.severity, issue.created_at, coalesce(latest.status, 'OPEN') AS status
        FROM erp_rollout_support_issue issue LEFT JOIN LATERAL (
          SELECT status FROM erp_rollout_support_issue_event WHERE issue_id = issue.id ORDER BY sequence DESC LIMIT 1
        ) latest ON true WHERE issue.cutover_id = cutover.id AND coalesce(latest.status, 'OPEN') <> 'CLOSED'
      )
      SELECT count(*)::text AS "openIssues",
        count(*) FILTER (WHERE severity IN ('HIGH', 'CRITICAL'))::text AS "openSevereIssues",
        ARRAY(SELECT jsonb_build_object('id', id, 'reference', reference, 'severity', severity, 'status', status)
          FROM active WHERE $2::boolean AND severity IN ('HIGH', 'CRITICAL')
          ORDER BY (severity = 'CRITICAL') DESC, created_at, id LIMIT 25) AS "severeIssues"
      FROM active
    ) issue_counts WHERE cutover.wave_id = $1`, [waveId, includeEvidence]);
  if (!controls) return null;
  const { cutoverId, openIssues, openSevereIssues, rehearsal, window, effectiveDecision, severeIssues } = controls;
  const gaps = [];
  if (!rehearsal) gaps.push('CONFIRMED_REHEARSAL_MISSING');
  if (!window) gaps.push('CONFIRMED_WINDOW_MISSING');
  if (openSevereIssues !== '0') gaps.push('SEVERE_ISSUES_OPEN');
  if (effectiveDecision?.decision === 'INTERRUPT') gaps.push('INTERRUPTION_IN_EFFECT');
  return { summary: { openIssues, openSevereIssues, confirmedRehearsal: Boolean(rehearsal) }, gaps,
    ...(includeEvidence ? { evidence: { cutoverId, rehearsal, window, effectiveDecision, severeIssues,
      severeIssuesTruncated: BigInt(openSevereIssues) > BigInt(severeIssues.length) } } : {}) };
}
