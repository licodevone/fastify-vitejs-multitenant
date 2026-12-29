import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const pageSize = 100;
const recoveryCause = `CASE
  WHEN evidence.baseline_count <> evidence.restored_count AND evidence.elapsed_minutes > evidence.target_minutes THEN 'BOTH'
  WHEN evidence.baseline_count <> evidence.restored_count THEN 'COUNT_MISMATCH'
  WHEN evidence.elapsed_minutes > evidence.target_minutes THEN 'TIME_EXCEEDED'
END`;
const fields = `evidence.id, evidence.cutover_id AS "cutoverId", evidence.reference,
  evidence.backup_reference AS "backupReference", evidence.restoration_reference AS "restorationReference",
  evidence.baseline_count::text AS "baselineCount", evidence.restored_count::text AS "restoredCount",
  evidence.target_minutes AS "targetMinutes", evidence.elapsed_minutes AS "elapsedMinutes",
  (evidence.baseline_count = evidence.restored_count AND evidence.elapsed_minutes <= evidence.target_minutes) AS "restoredWithinTarget",
  coalesce(review.status, 'PENDING') AS status, evidence.created_by AS "createdBy",
  evidence.created_at AS "createdAt", evidence.reason, review.reviewed_by AS "reviewedBy",
  review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"`;

function scope(actor, waveId, role) {
  const roles = role ? [role] : ['rollout_planner', 'rollout_approver'];
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'O perfil não tem autorização para os ensaios de implantação.', 'ROLLOUT_REHEARSAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId, identifier(waveId)];
}

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) {
    fail(400, 'Informe um identificador válido para os ensaios de implantação.', 'INVALID_ROLLOUT_REHEARSAL_IDENTIFIER');
  }
  return value;
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_ROLLOUT_REHEARSAL_INPUT');
  }
  return value.trim();
}

function exactCount(value) {
  const count = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof count !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(count) || BigInt(count) > 9223372036854775807n) {
    fail(400, 'Informe contagens inteiras não negativas para a mesma população de registros.', 'INVALID_ROLLOUT_REHEARSAL_COUNT');
  }
  return count;
}

function minutes(value, minimum) {
  if (!Number.isInteger(value) || value < minimum || value > 2147483647) {
    fail(400, 'Informe durações válidas em minutos inteiros para o ensaio.', 'INVALID_ROLLOUT_REHEARSAL_MINUTES');
  }
  return value;
}

function waveNotFound() {
  fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
}

function validateRehearsalCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_ROLLOUT_REHEARSAL_CUTOFF');
  }
}

const activeWave = status => ['IN_PROGRESS', 'PAUSED'].includes(status);

function rehearsalReviewBlocker(actor, wave, rehearsal, decision) {
  if (actor.role !== 'rollout_approver') return 'ROLLOUT_REHEARSAL_ACCESS_DENIED';
  if (!activeWave(wave.status)) return 'ROLLOUT_REHEARSAL_WAVE_STATE';
  if (rehearsal.createdBy === actor.id || wave.createdBy === actor.id) return 'ROLLOUT_REHEARSAL_SEGREGATION_REQUIRED';
  if (rehearsal.status !== 'PENDING') return 'ROLLOUT_REHEARSAL_ALREADY_REVIEWED';
  if (decision === 'confirm' && !rehearsal.restoredWithinTarget) return 'ROLLOUT_REHEARSAL_TARGET_NOT_MET';
  return null;
}

async function lockCutover(client, params) {
  const { rows: [wave] } = await client.query(`SELECT id, status, created_by AS "createdBy" FROM erp_rollout_wave
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, params);
  if (!wave) waveNotFound();
  if (!activeWave(wave.status)) {
    fail(409, 'A onda deve estar em andamento ou pausada para registrar ou revisar um ensaio.', 'ROLLOUT_REHEARSAL_WAVE_STATE');
  }
  const { rows: [cutover] } = await client.query('SELECT id FROM erp_rollout_parallel_cutover WHERE wave_id = $1', [wave.id]);
  if (!cutover) {
    fail(409, 'A autorização de virada da operação paralela deve estar registrada para esta onda.', 'ROLLOUT_REHEARSAL_CUTOVER_REQUIRED');
  }
  return { ...wave, cutoverId: cutover.id };
}

async function getRehearsal(client, cutoverId, id) {
  const { rows: [rehearsal] } = await client.query(`SELECT ${fields} FROM erp_rollout_cutover_rehearsal evidence
    LEFT JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = evidence.id
    WHERE evidence.cutover_id = $1 AND evidence.id = $2`, [cutoverId, id]);
  return rehearsal;
}

export async function listCutoverRehearsals(db, actor, waveId, {
  status, outcome, reference, failureCause, diagnosis, reviewActions, asOf, createdFrom, createdTo, limit, cursor,
} = {}) {
  const params = scope(actor, waveId);
  validateRehearsalCutoff(asOf);
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom))
      || (createdTo !== undefined && !isBusinessDate(createdTo))
      || (createdFrom && createdTo && createdFrom > createdTo)) {
    fail(400, 'Informe um intervalo válido para a data de registro do ensaio em UTC.', 'INVALID_ROLLOUT_REHEARSAL_CREATED_RANGE');
  }
  if (reviewActions !== undefined && reviewActions !== '1') {
    fail(400, 'Use reviewActions=1 para detalhar as opções de revisão dos ensaios.', 'INVALID_ROLLOUT_REHEARSAL_REVIEW_ACTIONS');
  }
  if ((status !== undefined && !['PENDING', 'CONFIRMED', 'RETURNED'].includes(status))
      || (outcome !== undefined && !['WITHIN_TARGET', 'OUTSIDE_TARGET'].includes(outcome))
      || (failureCause !== undefined && !['BOTH', 'COUNT_MISMATCH', 'TIME_EXCEEDED'].includes(failureCause))
      || (diagnosis !== undefined && diagnosis !== '1')) {
    fail(400, 'Informe situação, resultado e causa válidos. Use diagnosis=1 para mostrar o diagnóstico.', 'INVALID_ROLLOUT_REHEARSAL_FILTERS');
  }
  const exactReference = reference === undefined ? undefined : requiredText(reference, 'a referência do ensaio', 160);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 ensaios.', 'INVALID_ROLLOUT_REHEARSAL_PAGE');
  }
  const after = cursor === undefined ? undefined : identifier(cursor).toLowerCase();
  const paged = limit !== undefined || after !== undefined;
  const { rows } = await db.query(`WITH cutoff AS (
      SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), scoped AS (
      SELECT cutover.id, ends_at, wave.status AS "waveStatus", wave.created_by AS "waveCreatedBy" FROM erp_rollout_wave wave CROSS JOIN cutoff
      LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
        AND (ends_at IS NULL OR cutover.authorized_at < ends_at)
      WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3
    ), anchor AS (
      SELECT evidence.created_at, evidence.id FROM scoped
      JOIN erp_rollout_cutover_rehearsal evidence ON evidence.cutover_id = scoped.id AND evidence.id = $8::uuid
        AND (ends_at IS NULL OR evidence.created_at < ends_at)
    ), filtered AS NOT MATERIALIZED (
      SELECT ${fields}, ${recoveryCause} AS "recoveryCause" FROM scoped
      JOIN erp_rollout_cutover_rehearsal evidence ON evidence.cutover_id = scoped.id
        AND (ends_at IS NULL OR evidence.created_at < ends_at)
      LEFT JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = evidence.id
        AND (ends_at IS NULL OR review.reviewed_at < ends_at)
      WHERE ($5::text IS NULL OR coalesce(review.status, 'PENDING') = $5)
        AND ($6::boolean IS NULL OR (evidence.baseline_count = evidence.restored_count
          AND evidence.elapsed_minutes <= evidence.target_minutes) = $6)
        AND ($7::text IS NULL OR lower(evidence.reference) = lower($7))
        AND ($10::text IS NULL OR (${recoveryCause}) = $10)
        AND ($12::date IS NULL OR evidence.created_at >= ($12::date::timestamp AT TIME ZONE 'UTC'))
        AND ($13::date IS NULL OR evidence.created_at < (($13::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), page AS (
      SELECT * FROM filtered WHERE $8::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $4
    ) SELECT page.*, scoped."waveStatus", scoped."waveCreatedBy", ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $9::boolean THEN (SELECT count(*)::int FROM filtered) END AS "filteredCount"
    FROM scoped LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`, [
    ...params, size + 1, status ?? null, outcome === undefined ? null : outcome === 'WITHIN_TARGET', exactReference ?? null,
    after ?? null, paged, failureCause ?? null, asOf ?? null, createdFrom ?? null, createdTo ?? null,
  ]);
  if (!rows.length) waveNotFound();
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de ensaio desta onda.', 'INVALID_ROLLOUT_REHEARSAL_PAGE');
  const rehearsals = rows[0].id ? rows.slice(0, size).map(({ cursorFound, filteredCount, recoveryCause, waveStatus, waveCreatedBy, ...row }) => {
    const report = { ...row };
    if (diagnosis === '1' || failureCause !== undefined) report.diagnosis = {
      failureCause: recoveryCause, countDelta: String(BigInt(row.restoredCount) - BigInt(row.baselineCount)),
      minutesDelta: row.elapsedMinutes - row.targetMinutes,
    };
    if (reviewActions === '1') report.reviewActions = Object.fromEntries(['confirm', 'return'].map(decision => {
      const blocker = asOf ? 'ROLLOUT_REHEARSAL_HISTORICAL_READ_ONLY'
        : rehearsalReviewBlocker(actor, { status: waveStatus, createdBy: waveCreatedBy }, row, decision);
      return [decision, { allowed: blocker === null, blocker }];
    }));
    return report;
  }) : [];
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status, outcome, reference: exactReference, failureCause, diagnosis, reviewActions, asOf,
    createdFrom, createdTo, cursor: after,
    limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined));
  return { ...(Object.keys(filters).length ? { filters } : {}),
    rehearsals, truncated, ...(paged ? { filteredCount: rows[0].filteredCount, nextCursor: truncated ? rehearsals.at(-1).id : null } : {}) };
}

export async function exportCutoverRehearsals(db, actor, waveId, filters) {
  const registry = await listCutoverRehearsals(db, actor, waveId, filters);
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), ...registry };
}

export async function compareCutoverRehearsal(db, actor, waveId, rehearsalId, { asOf } = {}) {
  const params = [...scope(actor, waveId), identifier(rehearsalId), asOf ?? null];
  validateRehearsalCutoff(asOf);
  const { rows } = await db.query(`WITH cutoff AS (
      SELECT (($5::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ) SELECT ${fields}
    FROM erp_rollout_wave wave CROSS JOIN cutoff
    LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
      AND (ends_at IS NULL OR cutover.authorized_at < ends_at)
    LEFT JOIN erp_rollout_cutover_rehearsal selected ON selected.cutover_id = cutover.id AND selected.id = $4
      AND (ends_at IS NULL OR selected.created_at < ends_at)
    LEFT JOIN LATERAL (
      SELECT candidate.* FROM erp_rollout_cutover_rehearsal candidate
      WHERE candidate.cutover_id = cutover.id
        AND (candidate.created_at, candidate.id) <= (selected.created_at, selected.id)
      ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 2
    ) evidence ON true
    LEFT JOIN erp_rollout_cutover_rehearsal_review review ON review.rehearsal_id = evidence.id
      AND (ends_at IS NULL OR review.reviewed_at < ends_at)
    WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3
    ORDER BY evidence.created_at DESC, evidence.id DESC`, params);
  if (!rows.length) waveNotFound();
  const [current, previous = null] = rows;
  if (!current.id) fail(404, 'Ensaio de implantação não encontrado nesta onda.', 'ROLLOUT_REHEARSAL_NOT_FOUND');
  const references = previous ? ['backupReference', 'restorationReference'].filter(field => previous[field] !== current[field])
    .map(field => ({ field, before: previous[field], after: current[field] })) : [];
  const variation = previous ? Object.fromEntries(['baselineCount', 'restoredCount', 'targetMinutes', 'elapsedMinutes']
    .map(field => [field, String(BigInt(current[field]) - BigInt(previous[field]))])) : null;
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), ...(asOf === undefined ? {} : { asOf }), current, previous, variation, references };
}

export async function createCutoverRehearsal(client, actor, waveId, payload) {
  const params = scope(actor, waveId, 'rollout_planner');
  const { reference, backupReference, restorationReference, baselineCount, restoredCount, targetMinutes, elapsedMinutes, reason } = payload ?? {};
  const values = [requiredText(reference, 'a referência do ensaio', 160), requiredText(backupReference, 'a referência do backup', 160),
    requiredText(restorationReference, 'a referência da restauração', 160), exactCount(baselineCount), exactCount(restoredCount),
    minutes(targetMinutes, 1), minutes(elapsedMinutes, 0), requiredText(reason, 'a descrição da evidência', 400)];
  const { cutoverId } = await lockCutover(client, params);
  const pending = await client.query(`SELECT 1 FROM erp_rollout_cutover_rehearsal evidence
    WHERE evidence.cutover_id = $1 AND NOT EXISTS (
      SELECT 1 FROM erp_rollout_cutover_rehearsal_review WHERE rehearsal_id = evidence.id
    ) LIMIT 1`, [cutoverId]);
  if (pending.rowCount) fail(409, 'Revise o ensaio pendente antes de registrar outro.', 'ROLLOUT_REHEARSAL_REVIEW_PENDING');
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_rollout_cutover_rehearsal
    (id, cutover_id, reference, backup_reference, restoration_reference, baseline_count, restored_count,
      target_minutes, elapsed_minutes, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (cutover_id, lower(reference)) DO NOTHING`,
  [id, cutoverId, ...values, actor.id]);
  if (!rowCount) fail(409, 'Esta referência de ensaio já foi registrada para a onda.', 'ROLLOUT_REHEARSAL_DUPLICATE_REFERENCE');
  return getRehearsal(client, cutoverId, id);
}

export async function reviewCutoverRehearsal(client, actor, waveId, rehearsalId, payload) {
  const params = scope(actor, waveId, 'rollout_approver');
  const id = identifier(rehearsalId);
  const { decision, reason } = payload ?? {};
  if (!['confirm', 'return'].includes(decision)) {
    fail(400, 'Informe a confirmação ou a devolução do ensaio.', 'INVALID_ROLLOUT_REHEARSAL_DECISION');
  }
  const reviewReason = requiredText(reason, 'a justificativa da revisão', 400);
  const wave = await lockCutover(client, params);
  const rehearsal = await getRehearsal(client, wave.cutoverId, id);
  if (!rehearsal) fail(404, 'Ensaio de implantação não encontrado nesta onda.', 'ROLLOUT_REHEARSAL_NOT_FOUND');
  const blocker = rehearsalReviewBlocker(actor, wave, rehearsal, decision);
  if (blocker === 'ROLLOUT_REHEARSAL_SEGREGATION_REQUIRED') {
    fail(403, 'O ensaio exige revisão independente.', 'ROLLOUT_REHEARSAL_SEGREGATION_REQUIRED');
  }
  if (blocker === 'ROLLOUT_REHEARSAL_ALREADY_REVIEWED') fail(409, 'O ensaio já foi revisado.', blocker);
  if (blocker === 'ROLLOUT_REHEARSAL_TARGET_NOT_MET') {
    fail(409, 'A confirmação exige a restauração da contagem de referência dentro do prazo de recuperação.', 'ROLLOUT_REHEARSAL_TARGET_NOT_MET');
  }
  await client.query(`INSERT INTO erp_rollout_cutover_rehearsal_review (rehearsal_id, status, reason, reviewed_by)
    VALUES ($1,$2,$3,$4)`, [id, decision === 'confirm' ? 'CONFIRMED' : 'RETURNED', reviewReason, actor.id]);
  return getRehearsal(client, wave.cutoverId, id);
}
