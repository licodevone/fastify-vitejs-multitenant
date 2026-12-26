export async function readCutoverControls(client, waveId) {
  const { rows: [controls] } = await client.query(`SELECT
      issue_counts."openIssues", issue_counts."openSevereIssues",
      EXISTS (SELECT 1 FROM erp_rollout_cutover_rehearsal rehearsal
        JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = rehearsal.id
        WHERE rehearsal.cutover_id = cutover.id AND review.status = 'CONFIRMED') AS "confirmedRehearsal",
      EXISTS (SELECT 1 FROM erp_rollout_cutover_window evidence
        JOIN erp_rollout_cutover_window_review review ON review.window_id = evidence.id
        WHERE evidence.cutover_id = cutover.id AND review.status = 'CONFIRMED') AS "confirmedWindow",
      (SELECT exception.decision FROM erp_rollout_exception exception
        JOIN erp_rollout_exception_review review ON review.exception_id = exception.id
        WHERE exception.cutover_id = cutover.id AND review.status = 'CONFIRMED'
        ORDER BY exception.revision DESC LIMIT 1) AS "effectiveDecision"
    FROM erp_rollout_parallel_cutover cutover
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE coalesce(latest.status, 'OPEN') <> 'CLOSED')::text AS "openIssues",
        count(*) FILTER (WHERE issue.severity IN ('HIGH', 'CRITICAL')
          AND coalesce(latest.status, 'OPEN') <> 'CLOSED')::text AS "openSevereIssues"
      FROM erp_rollout_support_issue issue LEFT JOIN LATERAL (
        SELECT status FROM erp_rollout_support_issue_event WHERE issue_id = issue.id ORDER BY sequence DESC LIMIT 1
      ) latest ON true WHERE issue.cutover_id = cutover.id
    ) issue_counts WHERE cutover.wave_id = $1`, [waveId]);
  if (!controls) return null;
  const { openIssues, openSevereIssues, confirmedRehearsal, confirmedWindow, effectiveDecision } = controls;
  const gaps = [];
  if (!confirmedRehearsal) gaps.push('CONFIRMED_REHEARSAL_MISSING');
  if (!confirmedWindow) gaps.push('CONFIRMED_WINDOW_MISSING');
  if (openSevereIssues !== '0') gaps.push('SEVERE_ISSUES_OPEN');
  if (effectiveDecision === 'INTERRUPT') gaps.push('INTERRUPTION_IN_EFFECT');
  return { summary: { openIssues, openSevereIssues, confirmedRehearsal }, gaps };
}
