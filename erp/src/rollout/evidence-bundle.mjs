import { getRolloutWave, ROLLOUT_CRITERIA } from './index.mjs';
import { getParallelRun } from './parallel-run.mjs';
import { listCutoverRehearsals } from './rehearsals.mjs';
import { listCutoverWindows } from './cutover-windows.mjs';
import { listRolloutSupport } from './support.mjs';
import { listRolloutExceptions } from './exceptions.mjs';

async function summarizeCutover(client, cutoverId) {
  const { rows: [summary] } = await client.query(`WITH issue_states AS (
      SELECT issue.severity, coalesce(latest.status, 'OPEN') AS status
      FROM erp_rollout_support_issue issue LEFT JOIN LATERAL (
        SELECT status FROM erp_rollout_support_issue_event WHERE issue_id = issue.id ORDER BY sequence DESC LIMIT 1
      ) latest ON true WHERE issue.cutover_id = $1
    ) SELECT count(*) FILTER (WHERE status <> 'CLOSED')::text AS "openIssues",
       count(*) FILTER (WHERE severity IN ('HIGH', 'CRITICAL') AND status <> 'CLOSED')::text AS "openSevereIssues",
       EXISTS (SELECT 1 FROM erp_rollout_cutover_rehearsal rehearsal
         JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = rehearsal.id
         WHERE rehearsal.cutover_id = $1 AND review.status = 'CONFIRMED') AS "confirmedRehearsal"
    FROM issue_states`, [cutoverId]);
  return summary;
}

// The caller supplies a repeatable-read client so all sections describe the same snapshot.
export async function getCutoverEvidenceBundle(client, actor, waveId) {
  const wave = await getRolloutWave(client, actor, waveId);
  const parallelRun = await getParallelRun(client, actor, wave.id);
  const rehearsals = await listCutoverRehearsals(client, actor, wave.id);
  const cutoverWindows = await listCutoverWindows(client, actor, wave.id);
  const { issues, truncated } = await listRolloutSupport(client, actor, wave.id);
  const support = { issues, truncated };
  const exceptions = await listRolloutExceptions(client, actor, wave.id);
  const summary = parallelRun.cutover ? await summarizeCutover(client, parallelRun.cutover.id)
    : { openIssues: '0', openSevereIssues: '0', confirmedRehearsal: false };
  const missingCriteria = ROLLOUT_CRITERIA.filter(criterion =>
    !wave.checklist.some(item => item.criterion === criterion && item.evidenceReference));
  const gaps = [];
  if (missingCriteria.length) gaps.push('CHECKLIST_INCOMPLETE');
  if (!parallelRun.cutover) gaps.push('CUTOVER_AUTHORIZATION_MISSING');
  if (!summary.confirmedRehearsal) gaps.push('CONFIRMED_REHEARSAL_MISSING');
  if (!cutoverWindows.effectiveWindowId) gaps.push('CONFIRMED_WINDOW_MISSING');
  if (summary.openSevereIssues !== '0') gaps.push('SEVERE_ISSUES_OPEN');
  if (exceptions.effectiveDecision?.decision === 'INTERRUPT') gaps.push('INTERRUPTION_IN_EFFECT');
  return { schemaVersion: 1, wave, parallelRun, rehearsals, cutoverWindows, support, exceptions, summary, missingCriteria, gaps };
}
