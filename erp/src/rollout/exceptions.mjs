import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const pageSize = 100;
const records = `SELECT proposal.id, proposal.cutover_id AS "cutoverId", proposal.issue_id AS "issueId",
    issue.reference AS "issueReference", proposal.revision, proposal.decision,
    proposal.evidence_reference AS "evidenceReference", proposal.reason, COALESCE(review.status, 'PENDING') AS status,
    proposal.created_by AS "createdBy", proposal.created_at AS "createdAt", review.reviewed_by AS "reviewedBy",
    review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_rollout_exception proposal
  JOIN erp_rollout_support_issue issue ON issue.id = proposal.issue_id
  LEFT JOIN erp_rollout_exception_review review ON review.exception_id = proposal.id
  WHERE proposal.cutover_id = $1`;
const latestIssueStatus = `COALESCE((SELECT event.status FROM erp_rollout_support_issue_event event WHERE event.issue_id = issue.id
  ORDER BY event.sequence DESC LIMIT 1), 'OPEN')`;

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'INVALID_ROLLOUT_EXCEPTION_ID');
  return value;
}

function scope(actor, waveId, role) {
  const roles = role ? [role] : ['rollout_planner', 'rollout_approver'];
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às decisões de exceção da implantação.', 'ROLLOUT_EXCEPTION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId, identifier(waveId)];
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_ROLLOUT_EXCEPTION_INPUT');
  }
  return value.trim();
}

async function findCutover(db, params, lock = false) {
  // The wave lock also serializes support mutations so eligibility is consistent with the approval record.
  const { rows: [wave] } = await db.query(`SELECT cutover.id AS "cutoverId" FROM erp_rollout_wave wave
    LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
    WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3${lock ? ' FOR UPDATE OF wave' : ''}`, params);
  if (!wave) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  if (lock && !wave.cutoverId) fail(409, 'A decisão de exceção exige um corte autorizado.', 'ROLLOUT_EXCEPTION_CUTOVER_REQUIRED');
  return wave.cutoverId;
}

async function getRecord(db, cutoverId, id) {
  const { rows: [record] } = await db.query(`${records} AND proposal.id = $2`, [cutoverId, id]);
  if (!record) fail(404, 'Decisão de exceção não encontrada nesta onda.', 'ROLLOUT_EXCEPTION_NOT_FOUND');
  return record;
}

async function latestConfirmed(db, cutoverId) {
  const { rows: [record] } = await db.query(`${records} AND review.status = 'CONFIRMED' ORDER BY proposal.revision DESC LIMIT 1`, [cutoverId]);
  return record ?? null;
}

async function verifyEligibility(client, cutoverId, issueId, decision) {
  const { rows: [issue] } = await client.query(`SELECT issue.severity, ${latestIssueStatus} AS status
    FROM erp_rollout_support_issue issue WHERE issue.cutover_id = $1 AND issue.id = $2`, [cutoverId, issueId]);
  if (!issue) fail(404, 'Ocorrência não encontrada nesta onda.', 'ROLLOUT_SUPPORT_ISSUE_NOT_FOUND');
  const effective = await latestConfirmed(client, cutoverId);
  if (decision === 'INTERRUPT') {
    if (effective?.decision === 'INTERRUPT') fail(409, 'Já existe uma interrupção confirmada.', 'ROLLOUT_EXCEPTION_ALREADY_INTERRUPTED');
    if (!['HIGH', 'CRITICAL'].includes(issue.severity) || issue.status === 'CLOSED') {
      fail(409, 'A interrupção exige uma ocorrência grave pendente de encerramento.', 'ROLLOUT_EXCEPTION_SEVERE_ISSUE_REQUIRED');
    }
    return;
  }
  if (effective?.decision !== 'INTERRUPT' || effective.issueId !== issueId) {
    fail(409, 'A retomada exige a ocorrência da interrupção confirmada.', 'ROLLOUT_EXCEPTION_INTERRUPT_REQUIRED');
  }
  const { rowCount } = await client.query(`SELECT 1 FROM erp_rollout_support_issue issue
    WHERE issue.cutover_id = $1 AND issue.severity IN ('HIGH', 'CRITICAL') AND ${latestIssueStatus} <> 'CLOSED' LIMIT 1`, [cutoverId]);
  if (rowCount) fail(409, 'Encerre as ocorrências graves desta onda antes de confirmar a retomada.', 'ROLLOUT_EXCEPTION_UNRESOLVED_ISSUES');
}

export async function listRolloutExceptions(db, actor, waveId) {
  const cutoverId = await findCutover(db, scope(actor, waveId));
  if (!cutoverId) return { exceptions: [], effectiveDecision: null, truncated: false };
  const { rows } = await db.query(`${records} ORDER BY proposal.revision DESC LIMIT $2`, [cutoverId, pageSize + 1]);
  return { exceptions: rows.slice(0, pageSize), effectiveDecision: await latestConfirmed(db, cutoverId), truncated: rows.length > pageSize };
}

export async function exportRolloutExceptions(db, actor, waveId) {
  const report = await listRolloutExceptions(db, actor, waveId);
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), ...report };
}

export async function createRolloutException(client, actor, waveId, payload) {
  const params = scope(actor, waveId, 'rollout_planner');
  const { decision, issueId, evidenceReference, reason } = payload ?? {};
  if (!['INTERRUPT', 'CONTINUE'].includes(decision)) fail(400, 'Informe interrupção ou retomada.', 'INVALID_ROLLOUT_EXCEPTION_INPUT');
  const issue = identifier(issueId).toLowerCase();
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const cutoverId = await findCutover(client, params, true);
  const { rows: [latest] } = await client.query(`SELECT proposal.revision, review.status FROM erp_rollout_exception proposal
    LEFT JOIN erp_rollout_exception_review review ON review.exception_id = proposal.id
    WHERE proposal.cutover_id = $1 ORDER BY proposal.revision DESC LIMIT 1`, [cutoverId]);
  if (latest && !latest.status) fail(409, 'Revise a decisão pendente antes de registrar outra.', 'ROLLOUT_EXCEPTION_REVIEW_PENDING');
  await verifyEligibility(client, cutoverId, issue, decision);
  const id = randomUUID();
  await client.query(`INSERT INTO erp_rollout_exception (id, cutover_id, issue_id, revision, decision, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, cutoverId, issue, (latest?.revision ?? 0) + 1, decision, evidence, explanation, actor.id]);
  return getRecord(client, cutoverId, id);
}

export async function reviewRolloutException(client, actor, waveId, exceptionId, payload) {
  const params = scope(actor, waveId, 'rollout_approver');
  const id = identifier(exceptionId);
  const { decision, reason } = payload ?? {};
  if (!['confirm', 'return'].includes(decision)) fail(400, 'Informe confirmação ou devolução.', 'INVALID_ROLLOUT_EXCEPTION_REVIEW');
  const explanation = requiredText(reason, 'a justificativa da revisão', 400);
  const cutoverId = await findCutover(client, params, true);
  const record = await getRecord(client, cutoverId, id);
  if (record.createdBy === actor.id) fail(403, 'A decisão exige revisão independente.', 'ROLLOUT_EXCEPTION_SEGREGATION_REQUIRED');
  if (record.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'ROLLOUT_EXCEPTION_ALREADY_REVIEWED');
  if (decision === 'confirm') await verifyEligibility(client, cutoverId, record.issueId, record.decision);
  await client.query(`INSERT INTO erp_rollout_exception_review (exception_id, created_by, status, reviewed_by, reason)
    VALUES ($1,$2,$3,$4,$5)`, [id, record.createdBy, decision === 'confirm' ? 'CONFIRMED' : 'RETURNED', actor.id, explanation]);
  return getRecord(client, cutoverId, id);
}
