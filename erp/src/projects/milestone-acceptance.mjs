import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const readers = ['project_manager', 'controller'];
const pageSize = 100;
const columns = `request.id, request.milestone_id AS "milestoneId", request.measurement_id AS "measurementId",
    measurement.reference AS "measurementReference", request.evidence_reference AS "evidenceReference", request.reason,
    request.created_by AS "createdBy", request.created_at AS "createdAt", request.status,
    request.reviewed_by AS "reviewedBy", request.reviewed_at AS "reviewedAt", request.review_reason AS "reviewReason"`;
const requestLookup = `SELECT ${columns} FROM erp_project_milestone_acceptance request
  LEFT JOIN erp_project_measurement measurement ON measurement.id = request.measurement_id
  WHERE request.company_id = $1 AND request.branch_id = $2 AND request.project_id = $3 AND request.milestone_id = $4`;
const measurementLookup = `SELECT id, reference, evidence_reference AS "evidenceReference", measured_on
  FROM erp_project_measurement WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND milestone_id = $4
  AND status = 'APPROVED'`;

function scope(actor, projectId, milestoneId, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso ao aceite de marcos.', 'PROJECT_MILESTONE_ACCEPTANCE_DENIED');
  }
  if (typeof projectId !== 'string' || !uuid.test(projectId) || typeof milestoneId !== 'string' || !uuid.test(milestoneId)) {
    fail(404, 'Marco não encontrado neste projeto.', 'PROJECT_MILESTONE_NOT_FOUND');
  }
  return [actor.companyId, actor.branchId, projectId, milestoneId];
}

function requiredText(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${limit} caracteres.`, 'PROJECT_MILESTONE_ACCEPTANCE_INVALID_INPUT');
  }
  return value.trim();
}

function includeReviewAction(selection) {
  if (selection !== undefined && selection !== '1') {
    fail(400, 'Use reviewAction=1 para consultar a disponibilidade de revisão.', 'PROJECT_MILESTONE_ACCEPTANCE_INVALID_REVIEW_ACTION');
  }
  return selection === '1';
}

function reviewBlocker(actor, request) {
  if (actor.role !== 'controller') return 'PROJECT_MILESTONE_ACCEPTANCE_DENIED';
  if (request.createdBy === actor.id) return 'PROJECT_MILESTONE_ACCEPTANCE_SEGREGATION';
  return request.status === 'PENDING' ? null : 'PROJECT_MILESTONE_ACCEPTANCE_ALREADY_REVIEWED';
}

function withReviewAction(actor, request, include) {
  if (!include) return request;
  const blocker = reviewBlocker(actor, request);
  return { ...request, reviewAction: { allowed: blocker === null, blocker } };
}

async function findRequest(db, keys, id, lock = false) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Solicitação de aceite não encontrada.', 'PROJECT_MILESTONE_ACCEPTANCE_NOT_FOUND');
  const { rows: [request] } = await db.query(`${requestLookup} AND request.id = $5${lock ? ' FOR UPDATE OF request' : ''}`, [...keys, id]);
  if (!request) fail(404, 'Solicitação de aceite não encontrada.', 'PROJECT_MILESTONE_ACCEPTANCE_NOT_FOUND');
  return request;
}

export async function exportMilestoneAcceptanceDossier(db, actor, projectId, milestoneId, acceptanceId, { reviewAction } = {}) {
  const keys = scope(actor, projectId, milestoneId);
  const diagnose = includeReviewAction(reviewAction);
  const acceptance = await findRequest(db, keys, acceptanceId);
  const { rows: [report] } = await db.query(`SELECT
      jsonb_build_object('id', mark.id, 'name', mark.name, 'dueDate', to_char(mark.due_date, 'YYYY-MM-DD')) AS milestone,
      CASE WHEN measurement.id IS NOT NULL THEN jsonb_build_object('id', measurement.id, 'reference', measurement.reference,
        'measuredOn', to_char(measurement.measured_on, 'YYYY-MM-DD'), 'amountMinor', measurement.amount_minor::text,
        'evidenceReference', measurement.evidence_reference, 'reason', measurement.reason, 'status', measurement.status,
        'createdBy', measurement.created_by, 'createdAt', measurement.created_at, 'reviewedBy', measurement.reviewed_by,
        'reviewedAt', measurement.reviewed_at, 'reviewReason', measurement.review_reason) END AS measurement,
      CASE WHEN contract.id IS NOT NULL THEN jsonb_build_object('id', contract.id, 'reference', contract.reference,
        'currency', contract.currency, 'agreedMinor', contract.agreed_minor::text) END AS contract
    FROM erp_project_milestone mark
    LEFT JOIN erp_project_measurement measurement ON measurement.company_id = mark.company_id AND measurement.branch_id = mark.branch_id
      AND measurement.project_id = mark.project_id AND measurement.milestone_id = mark.id AND measurement.id = $5
    LEFT JOIN erp_project_contract contract ON contract.company_id = measurement.company_id AND contract.branch_id = measurement.branch_id
      AND contract.project_id = measurement.project_id AND contract.id = measurement.contract_id
    WHERE mark.company_id = $1 AND mark.branch_id = $2 AND mark.project_id = $3 AND mark.id = $4`, [...keys, acceptance.measurementId]);
  return { schemaVersion: 1, projectId: projectId.toLowerCase(), acceptance: withReviewAction(actor, acceptance, diagnose), ...report };
}

export async function listMilestoneAcceptances(db, actor, projectId, milestoneId, { reviewAction } = {}) {
  const keys = scope(actor, projectId, milestoneId);
  const diagnose = includeReviewAction(reviewAction);
  const { rows: [result] } = await db.query(`WITH requests AS (
      ${requestLookup} ORDER BY request.created_at DESC, request.id DESC LIMIT $5
    ), measurements AS (
      ${measurementLookup} ORDER BY measured_on DESC, id DESC LIMIT $5
    )
    SELECT coalesce((SELECT status FROM erp_project_milestone_acceptance
             WHERE milestone_id = mark.id AND status <> 'REJECTED'), 'OPEN') AS status,
           coalesce((SELECT jsonb_agg(to_jsonb(row) ORDER BY "createdAt" DESC, id DESC) FROM requests row), '[]') AS requests,
           coalesce((SELECT jsonb_agg(to_jsonb(row) - 'measured_on' ORDER BY measured_on DESC, id DESC)
             FROM measurements row), '[]') AS "eligibleMeasurements"
      FROM erp_project_milestone mark WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4`, [...keys, pageSize + 1]);
  if (!result) fail(404, 'Marco não encontrado neste projeto.', 'PROJECT_MILESTONE_NOT_FOUND');
  const { status, requests, eligibleMeasurements } = result;
  return { status, requests: requests.slice(0, pageSize).map(request => withReviewAction(actor, request, diagnose)),
    eligibleMeasurements: eligibleMeasurements.slice(0, pageSize),
    truncated: requests.length > pageSize || eligibleMeasurements.length > pageSize };
}

export async function requestMilestoneAcceptance(client, actor, projectId, milestoneId, { measurementId = null, evidenceReference, reason } = {}) {
  const keys = scope(actor, projectId, milestoneId, ['project_manager']);
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const rationale = requiredText(reason, 'a justificativa', 400);
  const found = await client.query(`SELECT 1 FROM erp_project_milestone
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4`, keys);
  if (!found.rowCount) fail(404, 'Marco não encontrado neste projeto.', 'PROJECT_MILESTONE_NOT_FOUND');
  if (measurementId !== null) {
    if (typeof measurementId !== 'string' || !uuid.test(measurementId)) {
      fail(400, 'Informe uma medição aprovada deste marco.', 'PROJECT_MILESTONE_ACCEPTANCE_MEASUREMENT');
    }
    const result = await client.query(`${measurementLookup} AND id = $5`, [...keys, measurementId]);
    if (!result.rowCount) fail(409, 'Escolha uma medição aprovada deste marco.', 'PROJECT_MILESTONE_ACCEPTANCE_MEASUREMENT');
  }
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_project_milestone_acceptance
    (id, company_id, branch_id, project_id, milestone_id, measurement_id, evidence_reference, reason, created_by)
    VALUES ($5,$1,$2,$3,$4,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [...keys, id, measurementId, evidence, rationale, actor.id]);
  if (!rowCount) fail(409, 'O marco já tem um aceite pendente ou aprovado.', 'PROJECT_MILESTONE_ACCEPTANCE_CONFLICT');
  return findRequest(client, keys, id);
}

export async function reviewMilestoneAcceptance(client, actor, projectId, milestoneId, acceptanceId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, milestoneId, ['controller']);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'PROJECT_MILESTONE_ACCEPTANCE_INVALID_DECISION');
  const rationale = requiredText(reason, 'a justificativa da revisão', 400);
  const request = await findRequest(client, keys, acceptanceId, true);
  const blocker = reviewBlocker(actor, request);
  if (blocker === 'PROJECT_MILESTONE_ACCEPTANCE_SEGREGATION') fail(403, 'A revisão exige pessoa distinta de quem solicitou o aceite.', blocker);
  if (blocker === 'PROJECT_MILESTONE_ACCEPTANCE_ALREADY_REVIEWED') fail(409, 'A solicitação de aceite já foi revisada.', blocker);
  await client.query(`UPDATE erp_project_milestone_acceptance SET status = $6, reviewed_by = $7,
    reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $8
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND milestone_id = $4 AND id = $5`,
  [...keys, acceptanceId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, rationale]);
  return findRequest(client, keys, acceptanceId);
}
