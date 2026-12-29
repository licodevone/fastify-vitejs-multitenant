import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { readCutoverControls } from './cutover-controls.mjs';

export const ROLLOUT_CRITERIA = Object.freeze(['TRAINING', 'MIGRATION', 'RECONCILIATION', 'ROLLBACK']);
const roles = new Set(['rollout_planner', 'rollout_approver']);
const waveStatuses = new Set(['DRAFT', 'APPROVED', 'IN_PROGRESS', 'PAUSED', 'CONCLUDED']);
const waveLimit = 100;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const evidenceActions = new Set(['record_evidence', 'clear_evidence']);
const transitions = new Map([
  ['approve', { from: 'DRAFT', to: 'APPROVED', needsEvidence: true }],
  ['start', { from: 'APPROVED', to: 'IN_PROGRESS', needsEvidence: true }],
  ['pause', { from: 'IN_PROGRESS', to: 'PAUSED', needsEvidence: false }],
  ['resume', { from: 'PAUSED', to: 'IN_PROGRESS', needsEvidence: true }],
  ['conclude', { from: 'IN_PROGRESS', to: 'CONCLUDED', needsEvidence: true }],
]);
const waveColumns = `w.*, to_char(w.planned_start_date, 'YYYY-MM-DD') AS planned_iso,
  coalesce((SELECT jsonb_agg(jsonb_build_object('criterion', c.criterion, 'evidenceReference', c.evidence_reference,
    'recordedBy', c.recorded_by, 'recordedAt', c.recorded_at)
    ORDER BY array_position(ARRAY['TRAINING','MIGRATION','RECONCILIATION','ROLLBACK'], c.criterion))
    FROM erp_rollout_criterion c WHERE c.wave_id = w.id), '[]'::jsonb) AS checklist`;

function authorize(actor, role) {
  if (!roles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem autorização para esta operação de implantação.', 'ROLLOUT_ACCESS_DENIED');
  }
}

function identifier(id) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400, 'Informe uma onda de implantação válida.', 'INVALID_ROLLOUT_IDENTIFIER');
  return id;
}

function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${name} com até ${max} caracteres.`, 'INVALID_ROLLOUT_INPUT');
  }
  return value.trim();
}

function scope(actor) {
  return [actor.companyId, actor.branchId];
}

function serialize(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, name: row.name, status: row.status,
    plannedStartDate: row.planned_iso, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    checklist: row.checklist,
  };
}

async function event(client, id, actor, action, previous, next, reason = null, evidence = {}) {
  const { criterion = null, current = null, prior = null } = evidence;
  await client.query(
    `INSERT INTO erp_rollout_event (wave_id, actor_id, action, previous_status, next_status, reason,
     criterion, evidence_reference, previous_evidence_reference) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, actor.id, action, previous, next, reason, criterion, current, prior],
  );
}

export function validateRolloutWaveStatus(status) {
  if (status !== undefined && !waveStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para as ondas de implantação.', 'INVALID_ROLLOUT_WAVE_STATUS');
  }
}

async function readRolloutWaveRegistry(db, actor, { status } = {}) {
  authorize(actor);
  validateRolloutWaveStatus(status);
  const { rows } = await db.query(
    `SELECT ${waveColumns} FROM erp_rollout_wave w WHERE company_id = $1 AND branch_id = $2
       AND ($3::text IS NULL OR status = $3)
     ORDER BY updated_at DESC, id DESC LIMIT $4`, [...scope(actor), status ?? null, waveLimit + 1],
  );
  return { filters: { status: status ?? null }, waves: rows.slice(0, waveLimit).map(serialize), truncated: rows.length > waveLimit };
}

export async function listRolloutWaves(db, actor, selection) {
  const { waves } = await readRolloutWaveRegistry(db, actor, selection);
  return waves;
}

export async function exportRolloutWaveRegistry(db, actor, selection) {
  const registry = await readRolloutWaveRegistry(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

export async function getRolloutWave(db, actor, id) {
  authorize(actor);
  const { rows: [row] } = await db.query(
    `SELECT ${waveColumns}, coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
      'previousStatus', e.previous_status, 'nextStatus', e.next_status, 'reason', e.reason, 'criterion', e.criterion,
      'evidenceReference', e.evidence_reference, 'previousEvidenceReference', e.previous_evidence_reference,
      'occurredAt', e.occurred_at) ORDER BY e.id)
      FROM erp_rollout_event e WHERE e.wave_id = w.id), '[]'::jsonb) AS history
     FROM erp_rollout_wave w WHERE w.company_id = $1 AND w.branch_id = $2 AND w.id = $3`,
    [...scope(actor), identifier(id)],
  );
  if (!row) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  return { ...serialize(row), history: row.history };
}

export async function getWaveClosureReadiness(client, actor, id, {
  severeLimit, severeCursor, severeSeverity, severeStatus, severeOpenedFrom, severeOpenedTo, supportSummary, evidenceReview, closureAction,
} = {}) {
  const wave = await getRolloutWave(client, actor, id);
  if (closureAction !== undefined && closureAction !== '1') {
    fail(400, 'Use closureAction=1 para consultar a opção de concluir a onda.', 'INVALID_ROLLOUT_CLOSURE_ACTION');
  }
  const size = typeof severeLimit === 'string' && /^[1-9]\d?$/.test(severeLimit) ? Number(severeLimit) : severeLimit;
  if (size !== undefined && (!Number.isInteger(size) || size < 1 || size > 25)) {
    fail(400, 'Informe um limite de 1 a 25 ocorrências graves.', 'INVALID_ROLLOUT_CLOSURE_LIMIT');
  }
  if (severeCursor !== undefined && (typeof severeCursor !== 'string' || severeCursor.length !== 36 || !uuid.test(severeCursor))) {
    fail(400, 'Informe um cursor válido de ocorrência grave.', 'INVALID_ROLLOUT_CLOSURE_CURSOR');
  }
  if (supportSummary !== undefined && supportSummary !== '1') {
    fail(400, 'Use supportSummary=1 para consultar o resumo de suporte da onda.', 'INVALID_ROLLOUT_CLOSURE_SUPPORT_SUMMARY');
  }
  if (evidenceReview !== undefined && evidenceReview !== '1') {
    fail(400, 'Use evidenceReview=1 para consultar as revisões das evidências.', 'INVALID_ROLLOUT_CLOSURE_EVIDENCE_REVIEW');
  }
  if (severeSeverity !== undefined && !['CRITICAL', 'HIGH'].includes(severeSeverity)) {
    fail(400, 'Selecione gravidade crítica ou alta para as ocorrências graves.', 'INVALID_ROLLOUT_CLOSURE_SEVERITY');
  }
  if (severeStatus !== undefined && !['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(severeStatus)) {
    fail(400, 'Selecione uma etapa pendente das ocorrências graves.', 'INVALID_ROLLOUT_CLOSURE_ISSUE_STATUS');
  }
  if ((severeOpenedFrom !== undefined && !isBusinessDate(severeOpenedFrom))
    || (severeOpenedTo !== undefined && !isBusinessDate(severeOpenedTo))
    || (severeOpenedFrom && severeOpenedTo && severeOpenedFrom > severeOpenedTo)) {
    fail(400, 'Informe um intervalo válido de datas de abertura em UTC.', 'INVALID_ROLLOUT_CLOSURE_ISSUE_DATES');
  }
  const controls = await readCutoverControls(client, wave.id, {
    includeEvidence: true, severeLimit: size, severeCursor, severeSeverity, includeSupportSummary: supportSummary === '1',
    severeStatus, severeOpenedFrom, severeOpenedTo, includeEvidenceReview: evidenceReview === '1',
  });
  const missingCriteria = ROLLOUT_CRITERIA.filter(criterion =>
    !wave.checklist.some(item => item.criterion === criterion && item.evidenceReference));
  const concluded = wave.status === 'CONCLUDED';
  const blockers = concluded ? [] : [
    ...(wave.status === 'IN_PROGRESS' ? [] : ['WAVE_NOT_IN_PROGRESS']),
    ...(missingCriteria.length ? ['CHECKLIST_INCOMPLETE'] : []),
    ...(controls?.gaps ?? []),
  ];
  let actionBlocker;
  if (closureAction === '1') {
    actionBlocker = actor.role !== 'rollout_approver' ? 'ROLLOUT_ACCESS_DENIED'
      : await stateChangeBlocker(client, actor, wave, 'conclude', transitions.get('conclude'), {
        checklistComplete: missingCriteria.length === 0, cutoverBlocked: Boolean(controls?.gaps.length),
      });
  }
  return { schemaVersion: 1, waveId: wave.id, waveStatus: wave.status,
    checklist: wave.checklist, missingCriteria, mode: controls ? 'AUTHORIZED_CUTOVER' : 'CHECKLIST',
    status: concluded ? 'CONCLUDED' : blockers.length ? 'BLOCKED' : 'READY',
    blockers, summary: controls?.summary ?? null, evidence: controls?.evidence ?? null,
    ...(closureAction === '1' ? { closureAction: { allowed: actionBlocker === null, blocker: actionBlocker } } : {}) };
}

export async function createRolloutWave(client, actor, { name, plannedStartDate }) {
  authorize(actor, 'rollout_planner');
  if (plannedStartDate != null && !isBusinessDate(plannedStartDate)) {
    fail(400, 'Informe a data planejada no formato AAAA-MM-DD.', 'INVALID_ROLLOUT_DATE');
  }
  const id = randomUUID();
  await client.query(
    `INSERT INTO erp_rollout_wave (id, company_id, branch_id, name, planned_start_date, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6)`,
    [id, ...scope(actor), text(name, 'o nome da onda', 160), plannedStartDate ?? null, actor.id],
  );
  await client.query('INSERT INTO erp_rollout_criterion (wave_id, criterion) SELECT $1, unnest($2::text[])',
    [id, ROLLOUT_CRITERIA]);
  await event(client, id, actor, 'create', null, 'DRAFT');
  return getRolloutWave(client, actor, id);
}

async function changeEvidence(client, actor, wave, action, { criterion, evidenceReference }, reason) {
  if (!['DRAFT', 'PAUSED'].includes(wave.status)) {
    fail(409, 'O checklist só pode ser alterado em rascunho ou durante uma pausa.', 'ROLLOUT_STATE_CONFLICT');
  }
  if (!ROLLOUT_CRITERIA.includes(criterion)) fail(400, 'Informe um critério de implantação válido.', 'INVALID_ROLLOUT_CRITERION');
  if (action === 'clear_evidence' && evidenceReference !== undefined) {
    fail(400, 'A remoção da evidência não recebe nova referência.', 'INVALID_ROLLOUT_INPUT');
  }
  const current = action === 'record_evidence' ? text(evidenceReference, 'a referência da evidência', 400) : null;
  const { rows: [row] } = await client.query(
    'SELECT evidence_reference FROM erp_rollout_criterion WHERE wave_id = $1 AND criterion = $2', [wave.id, criterion],
  );
  if (!row) fail(409, 'O checklist da onda está incompleto.', 'ROLLOUT_CHECKLIST_INCOMPLETE');
  const prior = row.evidence_reference;
  if (prior === current) fail(409, 'O critério já está no estado informado.', 'ROLLOUT_EVIDENCE_UNCHANGED');
  await client.query(
    `UPDATE erp_rollout_criterion SET evidence_reference = $3,
      recorded_by = CASE WHEN $3::text IS NULL THEN NULL ELSE $4 END,
      recorded_at = CASE WHEN $3::text IS NULL THEN NULL ELSE clock_timestamp() END
     WHERE wave_id = $1 AND criterion = $2`, [wave.id, criterion, current, actor.id],
  );
  await client.query('UPDATE erp_rollout_wave SET updated_at = clock_timestamp() WHERE id = $1', [wave.id]);
  await event(client, wave.id, actor, action, wave.status, wave.status, reason, { criterion, current, prior });
}

const stateChangeErrors = {
  ROLLOUT_STATE_CONFLICT: [409, 'A onda não está no estado exigido para a ação.'],
  ROLLOUT_SEGREGATION_REQUIRED: [403, 'A decisão exige uma identidade independente do planejamento.'],
  ROLLOUT_CHECKLIST_INCOMPLETE: [409, 'Registre evidências para todos os critérios antes de prosseguir.'],
  ROLLOUT_CUTOVER_CLOSE_BLOCKED: [409, 'Resolva as pendências do dossiê de corte antes de concluir a onda.'],
};

async function stateChangeBlocker(client, actor, wave, action, transition, { checklistComplete, cutoverBlocked } = {}) {
  if (wave.status !== transition.from) return 'ROLLOUT_STATE_CONFLICT';
  const contributor = await client.query(
    `SELECT 1 FROM erp_rollout_event WHERE wave_id = $1 AND actor_id = $2
       AND action IN ('create', 'record_evidence', 'clear_evidence') LIMIT 1`, [wave.id, actor.id],
  );
  if (contributor.rowCount) return 'ROLLOUT_SEGREGATION_REQUIRED';
  if (transition.needsEvidence) {
    if (checklistComplete === undefined) {
      const { rows: [{ count }] } = await client.query(
        'SELECT count(*)::int AS count FROM erp_rollout_criterion WHERE wave_id = $1 AND evidence_reference IS NOT NULL', [wave.id],
      );
      checklistComplete = count === ROLLOUT_CRITERIA.length;
    }
    if (!checklistComplete) return 'ROLLOUT_CHECKLIST_INCOMPLETE';
  }
  if (action === 'conclude' && (cutoverBlocked ?? Boolean((await readCutoverControls(client, wave.id))?.gaps.length))) {
    return 'ROLLOUT_CUTOVER_CLOSE_BLOCKED';
  }
  return null;
}

async function changeState(client, actor, wave, action, transition, reason) {
  const blocker = await stateChangeBlocker(client, actor, wave, action, transition);
  if (blocker) {
    const [status, message] = stateChangeErrors[blocker];
    fail(status, message, blocker);
  }
  await client.query('UPDATE erp_rollout_wave SET status = $2, updated_at = clock_timestamp() WHERE id = $1',
    [wave.id, transition.to]);
  await event(client, wave.id, actor, action, wave.status, transition.to, reason);
}

export async function actOnRolloutWave(client, actor, id, action, payload) {
  const changesEvidence = evidenceActions.has(action);
  const transition = transitions.get(action);
  if (!changesEvidence && !transition) fail(400, 'Ação de implantação inválida.', 'INVALID_ROLLOUT_ACTION');
  authorize(actor, changesEvidence ? 'rollout_planner' : 'rollout_approver');
  const reason = text(payload.reason, 'o motivo da ação', 400);
  if (!changesEvidence && (payload.criterion !== undefined || payload.evidenceReference !== undefined)) {
    fail(400, 'Esta ação não recebe dados do checklist.', 'INVALID_ROLLOUT_INPUT');
  }
  const { rows: [wave] } = await client.query(
    'SELECT id, status FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE',
    [...scope(actor), identifier(id)],
  );
  if (!wave) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  if (changesEvidence) await changeEvidence(client, actor, wave, action, payload, reason);
  else await changeState(client, actor, wave, action, transition, reason);
  return getRolloutWave(client, actor, id);
}
