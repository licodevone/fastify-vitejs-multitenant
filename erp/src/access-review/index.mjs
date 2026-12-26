import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { personas } from '../platform/organization.mjs';

const requester = 'access_review_requester';
const reviewers = ['access_review_reviewer', 'risk_reviewer'];
const decisions = ['retain', 'remove', 'investigate'];
const followUpReasons = ['REMOVAL_RECOMMENDED', 'INVESTIGATION_RECOMMENDED', 'GRANT_CHANGED',
  'WITHOUT_DECISION', 'REVIEW_AGE', 'PENDING_REVIEW'];
const millisecondsPerDay = 86_400_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pageSize = 100;
const registryColumns = `id, decision, created_at AS "createdAt", decided_at AS "decidedAt"`;
const columns = `${registryColumns}, reference, reason, persona_id AS "personaId", grant_role AS "grantRole",
  approval_limit_minor AS "approvalLimitMinor", created_by AS "createdBy",
  decision_reason AS "decisionReason", decided_by AS "decidedBy"`;

function authorize(actor, roles = [requester, ...reviewers]) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso à revisão de concessões.', 'ACCESS_REVIEW_DENIED');
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_ACCESS_REVIEW_TEXT');
  }
  return value.trim();
}

function scope(actor) {
  return [actor.companyId, actor.branchId];
}

function reviewId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  return id;
}

function snapshot(persona) {
  return { personaId: persona.id, role: persona.role, approvalLimitMinor: persona.approvalLimitMinor ?? null };
}

function findPersona(actor, personaId) {
  return personas.find(persona => persona.id === personaId && persona.companyId === actor.companyId && persona.branchId === actor.branchId);
}

function withStatus(record) {
  return { ...record, status: record.decision === null ? 'PENDING' : 'REVIEWED' };
}

function expose({ personaId, grantRole, approvalLimitMinor, ...record }) {
  return { ...withStatus(record),
    grant: { personaId, role: grantRole, approvalLimitMinor: approvalLimitMinor === null ? null : Number(approvalLimitMinor) } };
}

export function listAccessGrants(_db, actor) {
  authorize(actor);
  return { grants: personas.filter(persona => persona.companyId === actor.companyId && persona.branchId === actor.branchId).map(snapshot) };
}

export async function readAccessReviewCoverage(db, actor) {
  const { grants } = listAccessGrants(db, actor);
  const { rows } = await db.query(
    `SELECT subject.persona_id AS "personaId", completed.id AS "reviewId", completed.decision,
       completed.decided_at AS "decidedAt", completed.grant_role AS "recordedRole",
       completed.approval_limit_minor AS "recordedLimit", pending.id AS "pendingReviewId"
     FROM unnest($3::text[]) AS subject(persona_id)
     LEFT JOIN LATERAL (
       SELECT id, decision, decided_at, grant_role, approval_limit_minor FROM erp_access_review
       WHERE company_id = $1 AND branch_id = $2 AND persona_id = subject.persona_id AND decision IS NOT NULL
       ORDER BY decided_at DESC, id DESC LIMIT 1
     ) completed ON true
     LEFT JOIN erp_access_review pending ON pending.company_id = $1 AND pending.branch_id = $2
       AND pending.persona_id = subject.persona_id AND pending.decision IS NULL`,
    [...scope(actor), grants.map(grant => grant.personaId)]);
  const byPersona = new Map(rows.map(row => [row.personaId, row]));
  const totals = { withoutDecision: 0, matchingDecision: 0, changedGrant: 0, pending: 0 };
  const coverage = grants.map(grant => {
    const { reviewId, decision, decidedAt, recordedRole, recordedLimit, pendingReviewId } = byPersona.get(grant.personaId);
    const recordedGrant = reviewId ? { role: recordedRole, approvalLimitMinor: recordedLimit === null ? null : Number(recordedLimit) } : null;
    const latestDecision = reviewId ? { reviewId, decision, decidedAt } : null;
    const changedFields = recordedGrant ? grantDifferences(recordedGrant, grant) : [];
    if (pendingReviewId) totals.pending += 1;
    if (!latestDecision) totals.withoutDecision += 1;
    else if (changedFields.length) totals.changedGrant += 1;
    else totals.matchingDecision += 1;
    return { grant, latestDecision, pendingReviewId, changedFields };
  });
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, totals, coverage };
}

export async function readAccessReviewFollowUp(db, actor, { minimumAge = '90', reason } = {}) {
  authorize(actor);
  if (typeof minimumAge !== 'string' || minimumAge.trim() !== minimumAge
    || !/^(?:0|[1-9][0-9]{0,3})$/.test(minimumAge) || Number(minimumAge) > 3650) {
    fail(400, 'Informe uma idade entre zero e 3650 dias completos.', 'INVALID_ACCESS_FOLLOW_UP_AGE');
  }
  if (reason !== undefined && !followUpReasons.includes(reason)) {
    fail(400, 'Informe um motivo válido para o acompanhamento.', 'INVALID_ACCESS_FOLLOW_UP_REASON');
  }
  const ageLimit = Number(minimumAge);
  const observedAt = Date.now();
  const { companyId, branchId, coverage } = await readAccessReviewCoverage(db, actor);
  const byReason = Object.fromEntries(followUpReasons.map(code => [code, 0]));
  const pending = [];
  for (const row of coverage) {
    const { latestDecision, changedFields, pendingReviewId } = row;
    const decisionAgeDays = latestDecision
      ? Math.max(0, Math.floor((observedAt - new Date(latestDecision.decidedAt).getTime()) / millisecondsPerDay)) : null;
    const reasons = [];
    if (latestDecision?.decision === 'remove') reasons.push('REMOVAL_RECOMMENDED');
    if (latestDecision?.decision === 'investigate') reasons.push('INVESTIGATION_RECOMMENDED');
    if (changedFields.length) reasons.push('GRANT_CHANGED');
    if (!latestDecision) reasons.push('WITHOUT_DECISION');
    if (decisionAgeDays !== null && decisionAgeDays >= ageLimit) reasons.push('REVIEW_AGE');
    if (pendingReviewId) reasons.push('PENDING_REVIEW');
    if (!reasons.length) continue;
    for (const code of reasons) byReason[code] += 1;
    pending.push({ ...row, decisionAgeDays, reasons });
  }
  const entries = pending.filter(row => !reason || row.reasons.includes(reason)).sort((left, right) =>
    followUpReasons.indexOf(left.reasons[0]) - followUpReasons.indexOf(right.reasons[0])
    || (right.decisionAgeDays ?? -1) - (left.decisionAgeDays ?? -1)
    || left.grant.personaId.localeCompare(right.grant.personaId));
  return { schemaVersion: 1, companyId, branchId, filters: { minimumAge: ageLimit, reason: reason ?? null },
    summary: { grants: coverage.length, followUp: pending.length, matching: entries.length, byReason }, entries };
}

async function readAccessReviewRegistry(db, actor, { status, decision, id, openedFrom, openedTo } = {}, projection, serialize) {
  authorize(actor);
  if (status !== undefined && !['PENDING', 'REVIEWED'].includes(status)) {
    fail(400, 'Informe uma situação válida para a revisão de acesso.', 'INVALID_ACCESS_REVIEW_STATUS');
  }
  if (decision !== undefined && !decisions.includes(decision)) {
    fail(400, 'Informe um parecer válido para filtrar a revisão de acesso.', 'INVALID_ACCESS_REVIEW_DECISION_FILTER');
  }
  if (id !== undefined && (typeof id !== 'string' || id.length !== 36 || !uuid.test(id))) {
    fail(400, 'Informe o UUID completo da revisão de acesso.', 'INVALID_ACCESS_REVIEW_ID_FILTER');
  }
  if ((openedFrom !== undefined && !isBusinessDate(openedFrom)) || (openedTo !== undefined && !isBusinessDate(openedTo))
      || (openedFrom !== undefined && openedTo !== undefined && openedFrom > openedTo)) {
    fail(400, 'Informe um intervalo válido de datas de abertura em UTC.', 'INVALID_ACCESS_REVIEW_OPENED_WINDOW');
  }
  const pending = status === undefined ? null : status === 'PENDING';
  const normalizedId = id?.toLowerCase();
  const { rows } = await db.query(
    `SELECT ${projection} FROM erp_access_review WHERE company_id = $1 AND branch_id = $2
       AND ($3::boolean IS NULL OR (decision IS NULL) = $3)
       AND ($5::text IS NULL OR decision = $5) AND ($6::uuid IS NULL OR id = $6)
       AND ($7::date IS NULL OR created_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
       AND ($8::date IS NULL OR created_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
     ORDER BY (decision IS NULL) DESC, created_at DESC, id DESC LIMIT $4`,
    [...scope(actor), pending, pageSize + 1, decision ?? null, normalizedId ?? null, openedFrom ?? null, openedTo ?? null]);
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ decision, id: normalizedId, openedFrom, openedTo })
    .filter(([, value]) => value !== undefined)) };
  return { filters, reviews: rows.slice(0, pageSize).map(serialize), truncated: rows.length > pageSize };
}

export async function listAccessReviews(db, actor, selection) {
  const { reviews, truncated } = await readAccessReviewRegistry(db, actor, selection, columns, expose);
  return { reviews, truncated };
}

export async function exportAccessReviewRegistry(db, actor, selection) {
  const registry = await readAccessReviewRegistry(db, actor, selection, registryColumns, withStatus);
  return { schemaVersion: 1, ...registry };
}

export async function exportAccessReview(db, actor, id) {
  authorize(actor);
  const { rows: [row] } = await db.query(
    `SELECT ${columns} FROM erp_access_review WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [...scope(actor), reviewId(id)]);
  if (!row) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, review: expose(row) };
}

function grantDifferences(recordedGrant, currentGrant) {
  return ['role', 'approvalLimitMinor'].filter(key => recordedGrant[key] !== currentGrant[key]);
}

export async function compareAccessReview(db, actor, id) {
  const { schemaVersion, companyId, branchId, review } = await exportAccessReview(db, actor, id);
  const recordedGrant = review.grant;
  const persona = findPersona(actor, recordedGrant.personaId);
  const currentGrant = persona ? snapshot(persona) : null;
  const changedFields = currentGrant ? grantDifferences(recordedGrant, currentGrant) : [];
  const comparisonStatus = !currentGrant ? 'UNAVAILABLE' : changedFields.length ? 'CHANGED' : 'MATCHED';
  return { schemaVersion, companyId, branchId, reviewId: review.id, reviewStatus: review.status, comparisonStatus,
    recordedGrant, currentGrant, changedFields };
}

export async function createAccessReview(client, actor, input) {
  authorize(actor, [requester]);
  if (Object.keys(input).some(key => !['personaId', 'reference', 'reason'].includes(key))) {
    fail(400, 'Informe somente concessão, referência e justificativa.', 'INVALID_ACCESS_REVIEW_INPUT');
  }
  const selected = findPersona(actor, input.personaId);
  if (!selected) fail(404, 'Concessão não encontrada na filial atual.', 'ACCESS_GRANT_NOT_FOUND');
  const grant = snapshot(selected);
  const reference = text(input.reference, 'a referência', 120);
  const reason = text(input.reason, 'a justificativa', 400);
  const { rows: [row] } = await client.query(
    `INSERT INTO erp_access_review
       (company_id, branch_id, id, persona_id, grant_role, approval_limit_minor, reference, reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${columns}`,
    [...scope(actor), randomUUID(), grant.personaId, grant.role, grant.approvalLimitMinor, reference, reason, actor.id]);
  if (!row) fail(409, 'A referência já foi registrada ou a concessão já está em revisão.', 'ACCESS_REVIEW_CONFLICT');
  return expose(row);
}

export async function decideAccessReview(client, actor, id, input) {
  authorize(actor, reviewers);
  reviewId(id);
  if (!decisions.includes(input.decision) || Object.keys(input).some(key => !['decision', 'reason'].includes(key))) {
    fail(400, 'Informe uma decisão válida e sua justificativa.', 'INVALID_ACCESS_REVIEW_DECISION');
  }
  const reason = text(input.reason, 'a justificativa da decisão', 400);
  const parameters = [...scope(actor), id];
  const { rows: [row] } = await client.query(
    `SELECT persona_id, created_by, decision FROM erp_access_review
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, parameters);
  if (!row) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  if (row.persona_id === actor.id || row.created_by === actor.id) {
    fail(403, 'A decisão exige uma pessoa distinta do solicitante e do titular da concessão.', 'ACCESS_REVIEW_SEGREGATION');
  }
  if (row.decision !== null) fail(409, 'A revisão já foi decidida.', 'ACCESS_REVIEW_ALREADY_DECIDED');
  const { rows: [decided] } = await client.query(
    `UPDATE erp_access_review SET decision = $4, decision_reason = $5, decided_by = $6, decided_at = clock_timestamp()
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
    [...parameters, input.decision, reason, actor.id]);
  return expose(decided);
}
