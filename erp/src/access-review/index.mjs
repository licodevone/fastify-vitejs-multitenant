import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { personas } from '../platform/organization.mjs';

const requester = 'access_review_requester';
const reviewers = ['access_review_reviewer', 'risk_reviewer'];
const decisions = ['retain', 'remove', 'investigate'];
const grantRoles = new Set(personas.map(persona => persona.role));
const grantComparisonFields = ['role', 'approvalLimitMinor'];
const followUpReasons = ['REMOVAL_RECOMMENDED', 'INVESTIGATION_RECOMMENDED', 'GRANT_CHANGED',
  'WITHOUT_DECISION', 'REVIEW_AGE', 'PENDING_REVIEW'];
const verificationTimelinessFilters = ['VERIFIED_ON_TIME', 'VERIFIED_LATE'];
const evidenceTimelinessFilters = ['RECORDED_ON_TIME', 'RECORDED_LATE'];
const removalFollowUpFilters = ['ALL', 'PENDING', 'RECORDED', 'OVERDUE', 'AWAITING_VERIFICATION', 'VERIFIED', 'VERIFICATION_OVERDUE',
  ...verificationTimelinessFilters, ...evidenceTimelinessFilters];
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

async function readCoverage(db, actor, includePendingOpenedAt, includeRemovalEvidence = false, cutoff = null) {
  const { grants } = listAccessGrants(db, actor);
  const { rows } = await db.query(
    `SELECT subject.persona_id AS "personaId", completed.id AS "reviewId", completed.decision,
       completed.decided_at AS "decidedAt", completed.grant_role AS "recordedRole",
       completed.approval_limit_minor AS "recordedLimit", pending.id AS "pendingReviewId", pending.created_at AS "pendingOpenedAt"
       ${includeRemovalEvidence ? ', removal.recorded_at AS "removalRecordedAt", verification.verified_at AS "removalVerifiedAt"' : ''}
     FROM unnest($3::text[]) AS subject(persona_id)
     LEFT JOIN LATERAL (
       SELECT id, decision, decided_at, grant_role, approval_limit_minor FROM erp_access_review
       WHERE company_id = $1 AND branch_id = $2 AND persona_id = subject.persona_id AND decision IS NOT NULL
         AND ($4::timestamptz IS NULL OR decided_at < $4)
       ORDER BY decided_at DESC, id DESC LIMIT 1
     ) completed ON true
     LEFT JOIN erp_access_review pending ON pending.company_id = $1 AND pending.branch_id = $2
       AND pending.persona_id = subject.persona_id
       AND ($4::timestamptz IS NULL OR pending.created_at < $4)
       AND (pending.decision IS NULL OR pending.decided_at >= $4)
     ${includeRemovalEvidence ? `LEFT JOIN erp_access_removal_evidence removal ON removal.review_id = completed.id
       AND ($4::timestamptz IS NULL OR removal.recorded_at < $4)
       LEFT JOIN erp_access_removal_verification verification ON verification.review_id = removal.review_id
       AND ($4::timestamptz IS NULL OR verification.verified_at < $4)` : ''}`,
    [...scope(actor), grants.map(grant => grant.personaId), cutoff]);
  const byPersona = new Map(rows.map(row => [row.personaId, row]));
  const totals = { withoutDecision: 0, matchingDecision: 0, changedGrant: 0, pending: 0 };
  const coverage = grants.map(grant => {
    const { reviewId, decision, decidedAt, recordedRole, recordedLimit, pendingReviewId, pendingOpenedAt,
      removalRecordedAt, removalVerifiedAt } = byPersona.get(grant.personaId);
    const recordedGrant = reviewId ? { role: recordedRole, approvalLimitMinor: recordedLimit === null ? null : Number(recordedLimit) } : null;
    const latestDecision = reviewId ? { reviewId, decision, decidedAt } : null;
    const changedFields = recordedGrant ? grantDifferences(recordedGrant, grant) : [];
    if (pendingReviewId) totals.pending += 1;
    if (!latestDecision) totals.withoutDecision += 1;
    else if (changedFields.length) totals.changedGrant += 1;
    else totals.matchingDecision += 1;
    return { grant, latestDecision, pendingReviewId, changedFields, ...(includePendingOpenedAt ? { pendingOpenedAt } : {}),
      ...(includeRemovalEvidence ? { removalRecordedAt, removalVerifiedAt } : {}) };
  });
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, totals, coverage };
}

export async function readAccessReviewCoverage(db, actor) {
  return readCoverage(db, actor, false);
}

function endOfReviewDay(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + millisecondsPerDay);
}

function reviewCutState({ latestDecision, pendingReviewId, pendingOpenedAt, removalRecordedAt, removalVerifiedAt }) {
  return { latestDecision, pendingReviewId, pendingOpenedAt, removalRecordedAt, removalVerifiedAt };
}

const reviewCutStages = {
  decision: row => row.latestDecision?.reviewId ?? null,
  pending: row => row.pendingReviewId,
  evidence: row => row.removalRecordedAt ? row.latestDecision.reviewId : null,
  verification: row => row.removalVerifiedAt ? row.latestDecision.reviewId : null,
};

export async function compareAccessReviewCuts(db, actor, { from, to, stage, personaId } = {}) {
  authorize(actor);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from >= to) {
    fail(400, 'Informe duas datas de corte em ordem crescente, no formato AAAA-MM-DD.', 'INVALID_ACCESS_REVIEW_COMPARISON_DATES');
  }
  if ((stage !== undefined && (typeof stage !== 'string' || !Object.hasOwn(reviewCutStages, stage)))
    || (personaId !== undefined && (typeof personaId !== 'string' || !personaId || personaId.length > 160
      || personaId.trim() !== personaId || /[\u0000-\u001f\u007f]/.test(personaId)))) {
    fail(400, 'Informe uma etapa de transição ou identificador de perfil válido.', 'INVALID_ACCESS_REVIEW_COMPARISON_FILTER');
  }
  const before = await readCoverage(db, actor, true, true, endOfReviewDay(from));
  const after = await readCoverage(db, actor, true, true, endOfReviewDay(to));
  const byStage = Object.fromEntries(Object.keys(reviewCutStages).map(key => [key, 0]));
  const previousByPersona = new Map(before.coverage.map(row => [row.grant.personaId, reviewCutState(row)]));
  const selected = personaId === undefined ? after.coverage : after.coverage.filter(row => row.grant.personaId === personaId);
  const changed = [];
  for (const row of selected) {
    const { grant } = row;
    const previous = previousByPersona.get(grant.personaId);
    const current = reviewCutState(row);
    const changedStages = Object.entries(reviewCutStages).filter(([, getValue]) => getValue(previous) !== getValue(current)).map(([key]) => key);
    if (!changedStages.length) continue;
    for (const key of changedStages) byStage[key] += 1;
    changed.push({ grant, changedStages, before: previous, after: current });
  }
  const entries = stage === undefined ? changed : changed.filter(row => row.changedStages.includes(stage));
  return { schemaVersion: 1, companyId: after.companyId, branchId: after.branchId,
    filters: { from, to, ...(stage === undefined ? {} : { stage }), ...(personaId === undefined ? {} : { personaId }) },
    summary: { grants: selected.length, changed: changed.length, byStage, ...(stage === undefined ? {} : { matching: entries.length }) },
    entries };
}

function ageFilter(value, message, code) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,3})$/.test(value) || value.trim() !== value || Number(value) > 3650) {
    fail(400, message, code);
  }
  return Number(value);
}

export async function readAccessReviewFollowUp(db, actor, {
  minimumAge = '90', minimumPendingAge, reason, grantRole, latestDecision, changedField,
  latestRemovalEvidence, removalDeadlineDays, removalTimeliness, verificationDeadlineDays, removalByRole, asOf, limit, cursor,
} = {}) {
  authorize(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_ACCESS_FOLLOW_UP_CUTOFF');
  }
  const ageLimit = ageFilter(minimumAge, 'Informe uma idade entre zero e 3650 dias completos.', 'INVALID_ACCESS_FOLLOW_UP_AGE');
  const pendingAgeLimit = minimumPendingAge === undefined ? null : ageFilter(minimumPendingAge,
    'Informe uma idade de revisão pendente entre zero e 3650 dias completos.', 'INVALID_ACCESS_FOLLOW_UP_PENDING_AGE');
  const removalDeadline = removalDeadlineDays === undefined ? null : ageFilter(removalDeadlineDays,
    'Informe um prazo para a evidência de retirada entre zero e 3650 dias completos.', 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_DEADLINE');
  const verificationDeadline = verificationDeadlineDays === undefined ? null : ageFilter(verificationDeadlineDays,
    'Informe um prazo de conferência entre zero e 3650 dias completos.', 'INVALID_ACCESS_FOLLOW_UP_VERIFICATION_DEADLINE');
  if (removalByRole !== undefined && removalByRole !== '1') {
    fail(400, 'Use removalByRole=1 para detalhar retiradas recomendadas por papel.', 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_ROLE_BREAKDOWN');
  }
  const removalFilter = latestRemovalEvidence === undefined
    ? (removalDeadline === null && verificationDeadline === null && removalByRole === undefined ? undefined : 'ALL') : latestRemovalEvidence;
  const includeRemovalTimeliness = removalTimeliness === '1' || evidenceTimelinessFilters.includes(removalFilter);
  if ((removalTimeliness !== undefined && removalTimeliness !== '1') || (includeRemovalTimeliness && removalDeadline === null)) {
    fail(400, 'Use removalTimeliness=1 e informe o prazo da evidência para consultar a pontualidade da entrega.',
      'INVALID_ACCESS_FOLLOW_UP_REMOVAL_TIMELINESS');
  }
  if ((removalFilter !== undefined && !removalFollowUpFilters.includes(removalFilter))
    || (removalFilter === 'OVERDUE' && removalDeadline === null)) {
    fail(400, 'Informe um filtro válido de evidência de retirada e defina um prazo para consultar atrasos.', 'INVALID_ACCESS_FOLLOW_UP_REMOVAL_FILTER');
  }
  if (verificationDeadline === null && (removalFilter === 'VERIFICATION_OVERDUE' || verificationTimelinessFilters.includes(removalFilter))) {
    fail(400, 'Defina o prazo da conferência para consultar pontualidade.', 'INVALID_ACCESS_FOLLOW_UP_VERIFICATION_DEADLINE');
  }
  if (reason !== undefined && !followUpReasons.includes(reason)) {
    fail(400, 'Informe um motivo válido para o acompanhamento.', 'INVALID_ACCESS_FOLLOW_UP_REASON');
  }
  if (grantRole !== undefined && !grantRoles.has(grantRole)) {
    fail(400, 'Informe um papel válido para o acompanhamento.', 'INVALID_ACCESS_FOLLOW_UP_GRANT_ROLE');
  }
  if (latestDecision !== undefined && latestDecision !== 'NONE' && !decisions.includes(latestDecision)) {
    fail(400, 'Informe uma decisão válida para o acompanhamento.', 'INVALID_ACCESS_FOLLOW_UP_LATEST_DECISION');
  }
  if (changedField !== undefined && !grantComparisonFields.includes(changedField)) {
    fail(400, 'Selecione papel ou alçada para consultar alterações na concessão.', 'INVALID_ACCESS_FOLLOW_UP_CHANGED_FIELD');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 concessões.', 'INVALID_ACCESS_FOLLOW_UP_LIMIT');
  }
  const cursorError = () => fail(400, 'Use um cursor de concessão do recorte atual.', 'INVALID_ACCESS_FOLLOW_UP_CURSOR');
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 160)) cursorError();
  const cutoff = asOf === undefined ? null : endOfReviewDay(asOf);
  const observedAt = cutoff?.getTime() ?? Date.now();
  const ageDays = value => value === null ? null : Math.max(0, Math.floor((observedAt - new Date(value).getTime()) / millisecondsPerDay));
  const { companyId, branchId, coverage } = await readCoverage(db, actor, true, removalFilter !== undefined, cutoff);
  const byReason = Object.fromEntries(followUpReasons.map(code => [code, 0]));
  const byChangedField = Object.fromEntries(grantComparisonFields.map(field => [field, 0]));
  const pending = [];
  for (const { removalRecordedAt, removalVerifiedAt, ...row } of coverage) {
    const { latestDecision, changedFields, pendingReviewId, pendingOpenedAt } = row;
    const decisionAgeDays = ageDays(latestDecision?.decidedAt ?? null);
    const pendingAgeDays = ageDays(pendingOpenedAt);
    const reasons = [];
    if (latestDecision?.decision === 'remove') reasons.push('REMOVAL_RECOMMENDED');
    if (latestDecision?.decision === 'investigate') reasons.push('INVESTIGATION_RECOMMENDED');
    if (changedFields.length) reasons.push('GRANT_CHANGED');
    if (!latestDecision) reasons.push('WITHOUT_DECISION');
    if (decisionAgeDays !== null && decisionAgeDays >= ageLimit) reasons.push('REVIEW_AGE');
    if (pendingReviewId) reasons.push('PENDING_REVIEW');
    if (!reasons.length) continue;
    for (const code of reasons) byReason[code] += 1;
    for (const field of changedFields) byChangedField[field] += 1;
    const removal = removalFilter !== undefined && latestDecision?.decision === 'remove';
    const verificationElapsedDays = removalRecordedAt && verificationDeadline !== null
      ? (removalVerifiedAt
        ? Math.max(0, Math.floor((removalVerifiedAt.getTime() - removalRecordedAt.getTime()) / millisecondsPerDay))
        : ageDays(removalRecordedAt))
      : null;
    const verificationTimeliness = removalVerifiedAt && verificationElapsedDays !== null
      ? (verificationElapsedDays >= verificationDeadline ? 'VERIFIED_LATE' : 'VERIFIED_ON_TIME')
      : null;
    const elapsedDays = removal && removalRecordedAt
      ? Math.max(0, Math.floor((removalRecordedAt.getTime() - latestDecision.decidedAt.getTime()) / millisecondsPerDay))
      : decisionAgeDays;
    const removalFollowUp = removal ? {
      status: removalRecordedAt ? 'RECORDED' : 'PENDING',
      recordedAt: removalRecordedAt,
      elapsedDays,
      overdue: !removalRecordedAt && removalDeadline !== null && decisionAgeDays >= removalDeadline,
      ...(includeRemovalTimeliness && removalRecordedAt
        ? { removalTimeliness: elapsedDays >= removalDeadline ? 'RECORDED_LATE' : 'RECORDED_ON_TIME' } : {}),
      ...(removalRecordedAt ? {
        verificationStatus: removalVerifiedAt ? 'VERIFIED' : 'AWAITING_VERIFICATION', verifiedAt: removalVerifiedAt,
      } : {}),
      ...(verificationElapsedDays === null ? {} : { verificationElapsedDays,
        verificationOverdue: !removalVerifiedAt && verificationElapsedDays >= verificationDeadline }),
      ...(verificationTimeliness ? { verificationTimeliness } : {}),
    } : null;
    pending.push({ ...row, decisionAgeDays, pendingAgeDays, reasons, ...(removal ? { removalFollowUp } : {}) });
  }
  const baseMatches = pending.filter(row => (!reason || row.reasons.includes(reason))
    && (grantRole === undefined || row.grant.role === grantRole)
    && (latestDecision === undefined || (row.latestDecision?.decision ?? 'NONE') === latestDecision)
    && (changedField === undefined || row.changedFields.includes(changedField))
    && (pendingAgeLimit === null || (row.pendingAgeDays !== null && row.pendingAgeDays >= pendingAgeLimit)));
  const emptyRemovalSummary = { pending: 0, recorded: 0, overdue: 0, awaitingVerification: 0, verified: 0,
    ...(includeRemovalTimeliness ? { recordedOnTime: 0, recordedLate: 0 } : {}),
    ...(verificationDeadline === null ? {} : { verificationOverdue: 0, verifiedOnTime: 0, verifiedLate: 0 }) };
  const removalSummary = { ...emptyRemovalSummary };
  const removalRoles = new Map();
  const countRemoval = (counts, followUp) => {
    counts[followUp.status === 'RECORDED' ? 'recorded' : 'pending'] += 1;
    if (followUp.overdue) counts.overdue += 1;
    if (followUp.removalTimeliness === 'RECORDED_ON_TIME') counts.recordedOnTime += 1;
    if (followUp.removalTimeliness === 'RECORDED_LATE') counts.recordedLate += 1;
    if (followUp.verificationStatus === 'AWAITING_VERIFICATION') counts.awaitingVerification += 1;
    if (followUp.verificationStatus === 'VERIFIED') counts.verified += 1;
    if (followUp.verificationOverdue) counts.verificationOverdue += 1;
    if (followUp.verificationTimeliness === 'VERIFIED_ON_TIME') counts.verifiedOnTime += 1;
    if (followUp.verificationTimeliness === 'VERIFIED_LATE') counts.verifiedLate += 1;
  };
  const matching = removalFilter === undefined ? baseMatches : baseMatches.filter(({ grant, removalFollowUp }) => {
    if (!removalFollowUp) return false;
    countRemoval(removalSummary, removalFollowUp);
    if (removalByRole === '1') {
      if (!removalRoles.has(grant.role)) removalRoles.set(grant.role, { ...emptyRemovalSummary });
      countRemoval(removalRoles.get(grant.role), removalFollowUp);
    }
    return removalFilter === 'ALL' || removalFilter === removalFollowUp.status
      || removalFilter === removalFollowUp.removalTimeliness
      || removalFilter === removalFollowUp.verificationStatus || (removalFilter === 'OVERDUE' && removalFollowUp.overdue)
      || removalFilter === removalFollowUp.verificationTimeliness
      || (removalFilter === 'VERIFICATION_OVERDUE' && removalFollowUp.verificationOverdue);
  });
  matching.sort((left, right) =>
    followUpReasons.indexOf(left.reasons[0]) - followUpReasons.indexOf(right.reasons[0])
    || (right.decisionAgeDays ?? -1) - (left.decisionAgeDays ?? -1)
    || left.grant.personaId.localeCompare(right.grant.personaId));
  const paged = limit !== undefined || cursor !== undefined;
  const anchor = cursor === undefined ? -1 : matching.findIndex(row => row.grant.personaId === cursor);
  if (cursor !== undefined && anchor === -1) cursorError();
  const entries = paged ? matching.slice(anchor + 1, anchor + 1 + size) : matching;
  const nextCursor = paged && matching.length > anchor + 1 + size ? entries.at(-1).grant.personaId : null;
  return { schemaVersion: 1, companyId, branchId, filters: { minimumAge: ageLimit, reason: reason ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(pendingAgeLimit === null ? {} : { minimumPendingAge: pendingAgeLimit }),
    ...(grantRole === undefined ? {} : { grantRole }), ...(latestDecision === undefined ? {} : { latestDecision }),
    ...(changedField === undefined ? {} : { changedField }),
    ...(removalFilter === undefined ? {} : { latestRemovalEvidence: removalFilter, removalDeadlineDays: removalDeadline }),
    ...(removalTimeliness === undefined ? {} : { removalTimeliness }),
    ...(removalByRole === undefined ? {} : { removalByRole }),
    ...(verificationDeadline === null ? {} : { verificationDeadlineDays: verificationDeadline }),
    ...(limit === undefined ? {} : { limit: size }), ...(cursor === undefined ? {} : { cursor }) },
    summary: { grants: coverage.length, followUp: pending.length, matching: matching.length, byReason,
      ...(changedField === undefined ? {} : { byChangedField }),
      ...(removalFilter === undefined ? {} : { removalSummary }),
      ...(removalByRole === undefined ? {} : { removalByRole: [...removalRoles.keys()].sort().map(role => ({ role, ...removalRoles.get(role) })) }) }, entries,
    ...(paged ? { nextCursor } : {}) };
}

function validateAccessReviewRegistryCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_ACCESS_REVIEW_REGISTRY_CUTOFF');
  }
}

async function readAccessReviewRegistry(db, actor, {
  status, decision, id, openedFrom, openedTo, decidedFrom, decidedTo, verifiedFrom, verifiedTo,
  evidenceRecordedFrom, evidenceRecordedTo, removalEvidence, asOf, limit, cursor,
} = {}, projection, serialize) {
  authorize(actor);
  validateAccessReviewRegistryCutoff(asOf);
  if (status !== undefined && !['PENDING', 'REVIEWED'].includes(status)) {
    fail(400, 'Informe uma situação válida para a revisão de acesso.', 'INVALID_ACCESS_REVIEW_STATUS');
  }
  if (decision !== undefined && !decisions.includes(decision)) {
    fail(400, 'Informe um parecer válido para filtrar a revisão de acesso.', 'INVALID_ACCESS_REVIEW_DECISION_FILTER');
  }
  if (removalEvidence !== undefined && !['ALL', 'PENDING', 'RECORDED', 'AWAITING_VERIFICATION', 'VERIFIED'].includes(removalEvidence)) {
    fail(400, 'Informe uma situação válida para a evidência de retirada.', 'INVALID_ACCESS_REMOVAL_EVIDENCE_FILTER');
  }
  if (id !== undefined && (typeof id !== 'string' || id.length !== 36 || !uuid.test(id))) {
    fail(400, 'Informe o UUID completo da revisão de acesso.', 'INVALID_ACCESS_REVIEW_ID_FILTER');
  }
  if ((openedFrom !== undefined && !isBusinessDate(openedFrom)) || (openedTo !== undefined && !isBusinessDate(openedTo))
      || (openedFrom !== undefined && openedTo !== undefined && openedFrom > openedTo)) {
    fail(400, 'Informe um intervalo válido de datas de abertura em UTC.', 'INVALID_ACCESS_REVIEW_OPENED_WINDOW');
  }
  if ((decidedFrom !== undefined && !isBusinessDate(decidedFrom)) || (decidedTo !== undefined && !isBusinessDate(decidedTo))
      || (decidedFrom && decidedTo && decidedFrom > decidedTo)) {
    fail(400, 'Informe um intervalo válido de datas de parecer em UTC.', 'INVALID_ACCESS_REVIEW_DECIDED_WINDOW');
  }
  if ((verifiedFrom !== undefined && !isBusinessDate(verifiedFrom)) || (verifiedTo !== undefined && !isBusinessDate(verifiedTo))
      || (verifiedFrom && verifiedTo && verifiedFrom > verifiedTo)) {
    fail(400, 'Informe um intervalo válido de datas de conferência da retirada em UTC.', 'INVALID_ACCESS_REVIEW_VERIFIED_WINDOW');
  }
  if ((evidenceRecordedFrom !== undefined && !isBusinessDate(evidenceRecordedFrom))
      || (evidenceRecordedTo !== undefined && !isBusinessDate(evidenceRecordedTo))
      || (evidenceRecordedFrom && evidenceRecordedTo && evidenceRecordedFrom > evidenceRecordedTo)) {
    fail(400, 'Informe um intervalo válido de datas de registro da evidência em UTC.', 'INVALID_ACCESS_REVIEW_EVIDENCE_RECORDED_WINDOW');
  }
  const pending = status === undefined ? null : status === 'PENDING';
  const normalizedId = id?.toLowerCase();
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 revisões.', 'INVALID_ACCESS_REVIEW_PAGE_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a revisão de acesso.', 'INVALID_ACCESS_REVIEW_PAGE_CURSOR');
  }
  const anchor = cursor?.toLowerCase();
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(
    `WITH cutoff AS (
      SELECT (($14::date + 1)::timestamp AT TIME ZONE 'UTC') AS until
    ), scoped AS NOT MATERIALIZED (
      SELECT review.id, review.persona_id, review.grant_role, review.approval_limit_minor,
        review.reference, review.reason, review.created_by, review.created_at,
        CASE WHEN visible.decision THEN review.decision END AS decision,
        CASE WHEN visible.decision THEN review.decision_reason END AS decision_reason,
        CASE WHEN visible.decision THEN review.decided_by END AS decided_by,
        CASE WHEN visible.decision THEN review.decided_at END AS decided_at,
        evidence.recorded_at AS removal_recorded_at, evidence.recorded_by AS removal_recorded_by,
        verification.verified_at AS removal_verified_at
      FROM erp_access_review review CROSS JOIN cutoff
      CROSS JOIN LATERAL (SELECT until IS NULL OR review.decided_at < until AS decision) visible
      LEFT JOIN erp_access_removal_evidence evidence ON evidence.review_id = review.id AND visible.decision
        AND (until IS NULL OR evidence.recorded_at < until)
      LEFT JOIN erp_access_removal_verification verification ON verification.review_id = evidence.review_id
        AND (until IS NULL OR verification.verified_at < until)
      WHERE review.company_id = $1 AND review.branch_id = $2 AND (until IS NULL OR review.created_at < until)
    ), eligible AS (
      SELECT * FROM scoped WHERE ($3::boolean IS NULL OR (decision IS NULL) = $3)
       AND ($5::text IS NULL OR decision = $5) AND ($6::uuid IS NULL OR id = $6)
       AND ($7::date IS NULL OR created_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
       AND ($8::date IS NULL OR created_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($11::date IS NULL OR decided_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
       AND ($12::date IS NULL OR decided_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($15::date IS NULL OR removal_verified_at >= ($15::date::timestamp AT TIME ZONE 'UTC'))
       AND ($16::date IS NULL OR removal_verified_at < (($16::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($17::date IS NULL OR removal_recorded_at >= ($17::date::timestamp AT TIME ZONE 'UTC'))
       AND ($18::date IS NULL OR removal_recorded_at < (($18::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($13::text IS NULL OR decision = 'remove')
    ), filtered AS (
      SELECT * FROM eligible
      WHERE ($13::text IS DISTINCT FROM 'PENDING' OR removal_recorded_at IS NULL)
        AND ($13::text IS DISTINCT FROM 'RECORDED' OR removal_recorded_at IS NOT NULL)
        AND ($13::text IS DISTINCT FROM 'AWAITING_VERIFICATION' OR
          (removal_recorded_at IS NOT NULL AND removal_verified_at IS NULL))
        AND ($13::text IS DISTINCT FROM 'VERIFIED' OR removal_verified_at IS NOT NULL)
    ), anchor AS (
      SELECT created_at, id FROM erp_access_review CROSS JOIN cutoff WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid
        AND (until IS NULL OR created_at < until)
    ), page AS (
      SELECT ${projection}, (NOT $10::boolean AND decision IS NULL) AS pending_priority FROM filtered
      WHERE $9::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY pending_priority DESC, created_at DESC, id DESC LIMIT $4
    )
    SELECT page.*, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS cursor_found,
      CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
      CASE WHEN $13::text IS NOT NULL THEN (
        SELECT jsonb_build_object('pending', count(*) FILTER (WHERE removal_recorded_at IS NULL)::text,
          'recorded', count(removal_recorded_at)::text) FROM eligible
      ) END AS removal_summary
    FROM (SELECT 1) scope LEFT JOIN page ON true
    ORDER BY pending_priority DESC, "createdAt" DESC, id DESC`,
    [...scope(actor), pending, size + 1, decision ?? null, normalizedId ?? null, openedFrom ?? null, openedTo ?? null, anchor ?? null, paged,
      decidedFrom ?? null, decidedTo ?? null, removalEvidence ?? null, asOf ?? null, verifiedFrom ?? null, verifiedTo ?? null,
      evidenceRecordedFrom ?? null, evidenceRecordedTo ?? null]);
  if (!rows[0].cursor_found) fail(400, 'Informe um cursor da filial consultada.', 'INVALID_ACCESS_REVIEW_PAGE_CURSOR');
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ decision, id: normalizedId, openedFrom, openedTo,
    decidedFrom, decidedTo, verifiedFrom, verifiedTo, evidenceRecordedFrom, evidenceRecordedTo, removalEvidence, asOf,
    limit: limit === undefined ? undefined : size,
    cursor: anchor }).filter(([, value]) => value !== undefined)) };
  const reviews = rows[0].id ? rows.slice(0, size)
    .map(({ pending_priority, cursor_found, total, removal_summary, ...row }) => serialize(row)) : [];
  const truncated = rows.length > size;
  return { filters, reviews, truncated,
    ...(asOf === undefined ? {} : { asOf }),
    ...(removalEvidence === undefined ? {} : { removalSummary: rows[0].removal_summary }),
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? reviews.at(-1).id : null } : {}) };
}

export async function listAccessReviews(db, actor, selection) {
  const { asOf, evidenceAction, verificationAction } = selection ?? {};
  const diagnose = includeVerificationAction(actor, verificationAction);
  const diagnoseEvidence = includeEvidenceAction(actor, evidenceAction);
  const projection = `${columns}, removal_recorded_at AS "removalRecordedAt", removal_verified_at AS "removalVerifiedAt"
    ${diagnose ? ', removal_recorded_by AS "removalRecordedBy"' : ''}`;
  const { filters, ...registry } = await readAccessReviewRegistry(db, actor, selection, projection,
    ({ removalRecordedAt, removalVerifiedAt, removalRecordedBy, ...row }) => ({ ...expose(row),
      ...(removalRecordedAt ? { removalRecordedAt } : {}), ...(removalVerifiedAt ? { removalVerifiedAt } : {}),
      ...(diagnoseEvidence && row.decision === 'remove' ? { evidenceAction: describeRemovalEvidence(actor, row, removalRecordedAt, asOf) } : {}),
      ...(diagnose && row.decision === 'remove' ? { verificationAction: describeRemovalVerification(actor, row,
        removalRecordedBy, removalVerifiedAt, asOf) } : {}) }));
  return registry;
}

export async function exportAccessReviewRegistry(db, actor, selection) {
  const includeRemovalDates = [selection?.removalEvidence, selection?.verifiedFrom, selection?.verifiedTo,
    selection?.evidenceRecordedFrom, selection?.evidenceRecordedTo].some(value => value !== undefined);
  const projection = includeRemovalDates
    ? `${registryColumns}, removal_recorded_at AS "removalRecordedAt", removal_verified_at AS "removalVerifiedAt"` : registryColumns;
  const registry = await readAccessReviewRegistry(db, actor, selection, projection, ({ removalVerifiedAt, ...row }) =>
    ({ ...withStatus(row), ...(removalVerifiedAt ? { removalVerifiedAt } : {}) }));
  return { schemaVersion: 1, ...registry };
}

export async function exportAccessReview(db, actor, id, { asOf, evidenceAction, verificationAction } = {}) {
  authorize(actor);
  validateAccessReviewRegistryCutoff(asOf);
  const diagnose = includeVerificationAction(actor, verificationAction);
  const diagnoseEvidence = includeEvidenceAction(actor, evidenceAction);
  const { rows: [row] } = await db.query(
    `WITH boundary AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff), visible AS (
      SELECT review.id, review.reference, review.reason, review.persona_id, review.grant_role, review.approval_limit_minor,
        review.created_by, review.created_at, cutoff,
        CASE WHEN review.decided_at < cutoff OR cutoff IS NULL THEN review.decision END AS decision,
        CASE WHEN review.decided_at < cutoff OR cutoff IS NULL THEN review.decided_at END AS decided_at,
        CASE WHEN review.decided_at < cutoff OR cutoff IS NULL THEN review.decided_by END AS decided_by,
        CASE WHEN review.decided_at < cutoff OR cutoff IS NULL THEN review.decision_reason END AS decision_reason
      FROM erp_access_review review CROSS JOIN boundary
      WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND (cutoff IS NULL OR review.created_at < cutoff)
    )
    SELECT ${columns}, evidence.evidence_reference AS "removalReference", evidence.recorded_by AS "removalRecordedBy",
      evidence.recorded_at AS "removalRecordedAt", verification.note AS "verificationNote",
      verification.verified_by AS "verifiedBy", verification.verified_at AS "verifiedAt"
      FROM visible LEFT JOIN (
        SELECT review_id, reference AS evidence_reference, recorded_by, recorded_at FROM erp_access_removal_evidence
      ) evidence ON evidence.review_id = visible.id AND visible.decision = 'remove'
        AND (cutoff IS NULL OR evidence.recorded_at < cutoff)
      LEFT JOIN erp_access_removal_verification verification ON verification.review_id = evidence.review_id
        AND (cutoff IS NULL OR verification.verified_at < cutoff)`,
    [...scope(actor), reviewId(id), asOf ?? null]);
  if (!row) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  const { removalReference, removalRecordedBy, removalRecordedAt, verificationNote, verifiedBy, verifiedAt, ...review } = row;
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, review: expose(review),
    ...(asOf === undefined ? {} : { asOf }),
    ...(removalRecordedAt ? { removalEvidence: { reference: removalReference, recordedBy: removalRecordedBy, recordedAt: removalRecordedAt } } : {}),
    ...(diagnoseEvidence && review.decision === 'remove' ? { evidenceAction: describeRemovalEvidence(actor, review, removalRecordedAt, asOf) } : {}),
    ...(diagnose && review.decision === 'remove' ? { verificationAction: describeRemovalVerification(actor, review, removalRecordedBy, verifiedAt, asOf) } : {}),
    ...(verifiedAt ? { removalVerification: { note: verificationNote, verifiedBy, verifiedAt } } : {}) };
}

function includeEvidenceAction(actor, selection) {
  if (selection === undefined) return false;
  authorize(actor);
  if (selection !== '1') fail(400, 'Use evidenceAction=1 para consultar a opção de registro.', 'INVALID_ACCESS_REMOVAL_EVIDENCE_ACTION');
  return true;
}

function removalEvidenceBlocker(actor, review) {
  if (actor.role !== requester) return 'ACCESS_REVIEW_DENIED';
  if (review.decision !== 'remove') return 'ACCESS_REMOVAL_RECOMMENDATION_REQUIRED';
  return [review.personaId, review.decidedBy].includes(actor.id) ? 'ACCESS_REMOVAL_SEGREGATION' : null;
}

function describeRemovalEvidence(actor, review, recordedAt, asOf) {
  const blocker = asOf ? 'ACCESS_REMOVAL_HISTORICAL_READ_ONLY'
    : removalEvidenceBlocker(actor, review) ?? (recordedAt ? 'ACCESS_REMOVAL_EVIDENCE_EXISTS' : null);
  return { allowed: blocker === null, blocker };
}

export async function recordAccessRemovalEvidence(client, actor, id, input) {
  authorize(actor, [requester]);
  if (Object.keys(input).some(key => key !== 'reference')) {
    fail(400, 'Informe somente a referência da evidência de retirada.', 'INVALID_ACCESS_REMOVAL_EVIDENCE');
  }
  const reference = text(input.reference, 'a referência da evidência de retirada', 120);
  const { rows: [review] } = await client.query(`SELECT decision, persona_id AS "personaId", decided_by AS "decidedBy" FROM erp_access_review
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...scope(actor), reviewId(id)]);
  if (!review) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  const blocker = removalEvidenceBlocker(actor, review);
  if (blocker === 'ACCESS_REMOVAL_RECOMMENDATION_REQUIRED') {
    fail(409, 'O registro exige uma recomendação de retirada.', blocker);
  }
  if (blocker === 'ACCESS_REMOVAL_SEGREGATION') {
    fail(403, 'O registro exige uma pessoa distinta do titular e de quem emitiu o parecer.', blocker);
  }
  const { rows: [evidence] } = await client.query(`INSERT INTO erp_access_removal_evidence (review_id, reference, recorded_by)
    VALUES ($1, $2, $3) ON CONFLICT (review_id) DO NOTHING
    RETURNING reference, recorded_by AS "recordedBy", recorded_at AS "recordedAt"`, [id, reference, actor.id]);
  if (!evidence) fail(409, 'A revisão já tem evidência de retirada.', 'ACCESS_REMOVAL_EVIDENCE_EXISTS');
  return evidence;
}

function includeVerificationAction(actor, selection) {
  if (selection === undefined) return false;
  authorize(actor);
  if (selection !== '1') fail(400, 'Use verificationAction=1 para consultar a opção de conferência.', 'INVALID_ACCESS_REMOVAL_VERIFICATION_ACTION');
  return true;
}

function removalVerificationBlocker(actor, personaId, decidedBy, recordedBy) {
  if (!reviewers.includes(actor.role)) return 'ACCESS_REVIEW_DENIED';
  if (!recordedBy) return 'ACCESS_REMOVAL_EVIDENCE_REQUIRED';
  return [personaId, decidedBy, recordedBy].includes(actor.id) ? 'ACCESS_REMOVAL_VERIFICATION_SEGREGATION' : null;
}

function describeRemovalVerification(actor, review, recordedBy, verifiedAt, asOf) {
  const blocker = asOf ? 'ACCESS_REMOVAL_HISTORICAL_READ_ONLY'
    : removalVerificationBlocker(actor, review.personaId, review.decidedBy, recordedBy)
      ?? (verifiedAt ? 'ACCESS_REMOVAL_VERIFICATION_EXISTS' : null);
  return { allowed: blocker === null, blocker };
}

export async function verifyAccessRemovalEvidence(client, actor, id, input) {
  authorize(actor, reviewers);
  if (Object.keys(input).some(key => key !== 'note')) {
    fail(400, 'Informe somente a nota de conferência da evidência.', 'INVALID_ACCESS_REMOVAL_VERIFICATION');
  }
  const note = text(input.note, 'a nota de conferência da evidência', 500);
  const { rows: [review] } = await client.query(`SELECT persona_id, decided_by FROM erp_access_review
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...scope(actor), reviewId(id)]);
  if (!review) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  const { rows: [evidence] } = await client.query('SELECT recorded_by FROM erp_access_removal_evidence WHERE review_id = $1', [id]);
  const blocker = removalVerificationBlocker(actor, review.persona_id, review.decided_by, evidence?.recorded_by);
  if (blocker === 'ACCESS_REMOVAL_EVIDENCE_REQUIRED') fail(409, 'A conferência exige evidência de retirada registrada.', blocker);
  if (blocker === 'ACCESS_REMOVAL_VERIFICATION_SEGREGATION') {
    fail(403, 'A conferência exige pessoa distinta do titular, do autor do parecer e de quem registrou a evidência.',
      blocker);
  }
  const { rows: [verification] } = await client.query(`INSERT INTO erp_access_removal_verification (review_id, note, verified_by)
    VALUES ($1, $2, $3) ON CONFLICT (review_id) DO NOTHING
    RETURNING note, verified_by AS "verifiedBy", verified_at AS "verifiedAt"`, [id, note, actor.id]);
  if (!verification) fail(409, 'A evidência já tem conferência registrada.', 'ACCESS_REMOVAL_VERIFICATION_EXISTS');
  return verification;
}

function grantDifferences(recordedGrant, currentGrant) {
  return grantComparisonFields.filter(key => recordedGrant[key] !== currentGrant[key]);
}

export async function compareAccessReview(db, actor, id, { includePrevious, asOf } = {}) {
  authorize(actor);
  validateAccessReviewRegistryCutoff(asOf);
  if (includePrevious !== undefined && includePrevious !== '1') {
    fail(400, 'Use includePrevious=1 para consultar o parecer anterior.', 'INVALID_ACCESS_REVIEW_COMPARISON_HISTORY');
  }
  const { rows: [row] } = await db.query(`WITH boundary AS (SELECT (($5::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff),
  selected AS (
    SELECT review.*, cutoff FROM erp_access_review review CROSS JOIN boundary
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND (cutoff IS NULL OR created_at < cutoff)
  ) SELECT id, persona_id AS "personaId", grant_role AS "grantRole", approval_limit_minor AS "approvalLimitMinor",
  CASE WHEN cutoff IS NULL OR decided_at < cutoff THEN decision END AS decision, CASE WHEN $4::boolean THEN (
    SELECT jsonb_build_object('reviewId', earlier.id, 'decision', earlier.decision, 'decidedAt', earlier.decided_at)
    FROM erp_access_review earlier
    WHERE earlier.company_id = selected.company_id AND earlier.branch_id = selected.branch_id
      AND earlier.persona_id = selected.persona_id AND earlier.id <> selected.id
      AND earlier.decision IS NOT NULL AND earlier.decided_at <= selected.created_at
    ORDER BY earlier.decided_at DESC, earlier.id DESC LIMIT 1
  ) END AS "previousDecision" FROM selected`, [...scope(actor), reviewId(id), includePrevious === '1', asOf ?? null]);
  if (!row) fail(404, 'Revisão de acesso não encontrada.', 'ACCESS_REVIEW_NOT_FOUND');
  const { previousDecision, ...record } = row;
  const review = expose(record);
  const recordedGrant = review.grant;
  const persona = findPersona(actor, recordedGrant.personaId);
  const currentGrant = persona ? snapshot(persona) : null;
  const changedFields = currentGrant ? grantDifferences(recordedGrant, currentGrant) : [];
  const comparisonStatus = !currentGrant ? 'UNAVAILABLE' : changedFields.length ? 'CHANGED' : 'MATCHED';
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, reviewId: review.id,
    reviewStatus: review.status, comparisonStatus, recordedGrant, currentGrant, changedFields,
    ...(asOf === undefined ? {} : { asOf, catalogBasis: 'CURRENT' }),
    ...(includePrevious === '1' ? { decisionHistory: { currentDecision: review.decision, previousDecision } } : {}) };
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
