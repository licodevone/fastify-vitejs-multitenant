import { getRolloutWave, ROLLOUT_CRITERIA } from './index.mjs';
import { getParallelRun } from './parallel-run.mjs';
import { listCutoverRehearsals } from './rehearsals.mjs';
import { listCutoverWindows } from './cutover-windows.mjs';
import { listRolloutSupport } from './support.mjs';
import { listRolloutExceptions } from './exceptions.mjs';
import { readCutoverControls } from './cutover-controls.mjs';

// The caller supplies a repeatable-read client so all sections describe the same snapshot.
export async function getCutoverEvidenceBundle(client, actor, waveId) {
  const wave = await getRolloutWave(client, actor, waveId);
  const parallelRun = await getParallelRun(client, actor, wave.id);
  const rehearsals = await listCutoverRehearsals(client, actor, wave.id);
  const cutoverWindows = await listCutoverWindows(client, actor, wave.id);
  const { issues, truncated } = await listRolloutSupport(client, actor, wave.id);
  const support = { issues, truncated };
  const exceptions = await listRolloutExceptions(client, actor, wave.id);
  const controls = parallelRun.cutover ? await readCutoverControls(client, wave.id) : null;
  const summary = controls?.summary ?? { openIssues: '0', openSevereIssues: '0', confirmedRehearsal: false };
  const missingCriteria = ROLLOUT_CRITERIA.filter(criterion =>
    !wave.checklist.some(item => item.criterion === criterion && item.evidenceReference));
  const gaps = [];
  if (missingCriteria.length) gaps.push('CHECKLIST_INCOMPLETE');
  gaps.push(...(controls?.gaps ?? ['CUTOVER_AUTHORIZATION_MISSING', 'CONFIRMED_REHEARSAL_MISSING', 'CONFIRMED_WINDOW_MISSING']));
  return { schemaVersion: 1, wave, parallelRun, rehearsals, cutoverWindows, support, exceptions, summary, missingCriteria, gaps };
}
