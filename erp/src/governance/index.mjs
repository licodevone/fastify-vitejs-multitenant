import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { personas } from '../platform/organization.mjs';

const ownerRole = 'risk_owner';
const reviewRole = 'risk_reviewer';
const readers = new Set([ownerRole, reviewRole, 'controller']);
const states = new Set(['OPEN', 'MITIGATING', 'CLOSED']);
const reviewFilters = new Map([['PENDING', 'PENDING'], ['APPROVED', 'approve'], ['CHANGES_REQUESTED', 'changes_requested']]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const pageSize = 100;
const fields = `id, title, description, likelihood, impact, score, owner_id AS "ownerId", reviewer_id AS "reviewerId",
  status, mitigation, review_decision AS "reviewDecision", review_note AS "reviewNote", reviewed_at AS "reviewedAt",
  closed_at AS "closedAt", version, created_at AS "createdAt", updated_at AS "updatedAt"`;
const historicalRegistry = `SELECT risk.id, state.*, latest.version
  FROM erp_risk_register risk
  JOIN LATERAL (
    SELECT event.after_snapshot, event.version FROM erp_risk_event event
    WHERE event.company_id = risk.company_id AND event.branch_id = risk.branch_id AND event.risk_id = risk.id
      AND event.occurred_at < (($15::date + 1)::timestamp AT TIME ZONE 'UTC')
    ORDER BY event.version DESC LIMIT 1
  ) latest ON true
  CROSS JOIN LATERAL jsonb_to_record(latest.after_snapshot) AS state(
    title text, description text, likelihood integer, impact integer, score integer, "ownerId" text, "reviewerId" text,
    status text, mitigation text, "reviewDecision" text, "reviewNote" text, "reviewedAt" timestamptz,
    "closedAt" timestamptz, "createdAt" timestamptz, "updatedAt" timestamptz
  )
  WHERE risk.company_id = $1 AND risk.branch_id = $2 AND ($6::uuid IS NULL OR risk.id = $6)`;
const actionFields = {
  mitigate: ['version', 'mitigation'],
  review: ['version', 'decision', 'note'],
  close: ['version', 'note'],
  reopen: ['version', 'note'],
};

function requireRead(actor) {
  if (!readers.has(actor.role)) fail(403, 'Perfil sem acesso ao registro de riscos.', 'RISK_ACCESS_DENIED');
}

function strictFields(input, expected) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== expected.length || expected.some(key => !Object.hasOwn(input, key))) {
    fail(400, 'Confira os campos obrigatórios e o leiaute do registro de riscos.', 'INVALID_RISK_INPUT');
  }
}

function text(value, field, maximum) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > maximum) {
    fail(400, `Informe ${field} com até ${maximum} caracteres.`, 'INVALID_RISK_INPUT');
  }
  return normalized;
}

function rating(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    fail(400, `Informe ${name} como inteiro de 1 a 5.`, 'INVALID_RISK_ASSESSMENT');
  }
  return value;
}

function findAssignedReviewer(people, actor, reviewerId) {
  const code = text(reviewerId, 'o identificador do revisor', 160);
  if (code === actor.id || !people.some(candidate => candidate.id === code && candidate.role === reviewRole
    && candidate.companyId === actor.companyId && candidate.branchId === actor.branchId)) {
    fail(400, 'Selecione um revisor de riscos da mesma filial, distinto do responsável.', 'INVALID_RISK_REVIEWER');
  }
  return code;
}

function validateId(id) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  return id;
}

async function recordEvent(client, actor, previous, next, action, note) {
  await client.query(
    `INSERT INTO erp_risk_event (company_id, branch_id, risk_id, version, action, actor_id, note,
                                 before_snapshot, after_snapshot)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [actor.companyId, actor.branchId, next.id, next.version, action, actor.id, note, previous, next],
  );
  return next;
}

function scoreBound(value) {
  if (value === undefined) return undefined;
  const score = typeof value === 'string' && /^[1-9][0-9]?$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(score) || score < 1 || score > 25) {
    fail(400, 'Informe pontuações inteiras de 1 a 25.', 'INVALID_RISK_SCORE_RANGE');
  }
  return score;
}

async function readRiskRegistry(db, actor, {
  cursor = null, status = null, riskId, title, minScore, maxScore, review, ownerId, reviewerId, matrix, asOf,
} = {}) {
  requireRead(actor);
  if (cursor !== null && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) fail(400, 'Cursor de riscos inválido.', 'INVALID_CURSOR');
  if (status !== null && !states.has(status)) fail(400, 'Situação de risco inválida.', 'INVALID_RISK_STATUS');
  if (riskId !== undefined && (typeof riskId !== 'string' || riskId.length !== 36 || !uuid.test(riskId))) {
    fail(400, 'Informe o UUID completo do risco.', 'INVALID_RISK_FILTER_ID');
  }
  const search = title === undefined ? undefined : text(title, 'o trecho do título', 160);
  if (search?.includes('\0')) fail(400, 'Informe um trecho válido do título.', 'INVALID_RISK_INPUT');
  const minimum = scoreBound(minScore);
  const maximum = scoreBound(maxScore);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    fail(400, 'Informe a pontuação mínima antes da máxima.', 'INVALID_RISK_SCORE_RANGE');
  }
  if (review !== undefined && !reviewFilters.has(review)) {
    fail(400, 'Informe uma situação válida para o parecer da mitigação.', 'INVALID_RISK_REVIEW_FILTER');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_RISK_REGISTRY_CUTOFF');
  }
  const owner = ownerId === undefined ? undefined : text(ownerId, 'o identificador do responsável', 160);
  const reviewer = reviewerId === undefined ? undefined : text(reviewerId, 'o identificador do revisor', 160);
  if (owner?.includes('\0') || reviewer?.includes('\0')) {
    fail(400, 'Informe identificadores válidos para o responsável e o revisor.', 'INVALID_RISK_INPUT');
  }
  if (matrix !== undefined && matrix !== '1') {
    fail(400, 'Use matrix=1 para consultar a matriz do recorte.', 'INVALID_RISK_MATRIX');
  }
  const id = riskId?.toLowerCase();
  const includeTotal = [minimum, maximum, review, asOf, owner, reviewer, matrix].some(value => value !== undefined);
  const registry = asOf === undefined ? `SELECT ${fields} FROM erp_risk_register WHERE company_id = $1 AND branch_id = $2
    AND ($6::uuid IS NULL OR id = $6)` : historicalRegistry;
  const { rows } = await db.query(
    `WITH filtered AS NOT MATERIALIZED (
       SELECT * FROM (${registry}) registry WHERE ($4::text IS NULL OR status = $4)
         AND ($7::text IS NULL OR strpos(lower(title), lower($7)) > 0)
         AND ($8::int IS NULL OR score >= $8) AND ($9::int IS NULL OR score <= $9)
         AND ($10::text IS NULL OR ($10 = 'PENDING' AND status = 'MITIGATING' AND "reviewDecision" IS NULL)
           OR "reviewDecision" = $10)
         AND ($12::text IS NULL OR "ownerId" = $12) AND ($13::text IS NULL OR "reviewerId" = $13)
     ), page AS (
       SELECT * FROM filtered WHERE $3::uuid IS NULL OR id > $3 ORDER BY id LIMIT $5
     ), assessment AS (
       SELECT likelihood, impact, count(*)::text AS count FROM filtered WHERE $14::boolean GROUP BY likelihood, impact
     ) SELECT page.*, counts.total, counts.matrix FROM (
       SELECT CASE WHEN $11::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
         CASE WHEN $14::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(assessment) ORDER BY likelihood, impact), '[]') FROM assessment)
         END AS matrix
     ) counts LEFT JOIN page ON true ORDER BY page.id`,
    [actor.companyId, actor.branchId, cursor, status, pageSize + 1, id ?? null, search ?? null,
      minimum ?? null, maximum ?? null, reviewFilters.get(review) ?? null, includeTotal, owner ?? null, reviewer ?? null,
      matrix === '1', ...(asOf === undefined ? [] : [asOf])],
  );
  const filters = { status, cursor: cursor?.toLowerCase() ?? null,
    ...Object.fromEntries(Object.entries({ riskId: id, title: search, minScore: minimum, maxScore: maximum, review,
      ownerId: owner, reviewerId: reviewer, matrix, asOf })
      .filter(([, value]) => value !== undefined)) };
  const risks = rows[0].id ? rows.slice(0, pageSize).map(({ total, matrix: assessment, ...risk }) => risk) : [];
  return { filters, report: { risks, nextCursor: rows.length > pageSize ? risks.at(-1).id : null,
    ...(includeTotal ? { total: rows[0].total } : {}), ...(matrix === undefined ? {} : { matrix: rows[0].matrix }),
    ...(asOf === undefined ? {} : { asOf }) } };
}

export async function listRisks(db, actor, selection) {
  return (await readRiskRegistry(db, actor, selection)).report;
}

export async function exportRisks(db, actor, selection) {
  const { filters, report } = await readRiskRegistry(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function getRisk(db, actor, id) {
  requireRead(actor);
  const { rows: [risk] } = await db.query(
    `SELECT ${fields}, coalesce((
       SELECT jsonb_agg(jsonb_build_object('id', event.id::text, 'version', event.version, 'action', event.action,
         'actorId', event.actor_id, 'note', event.note, 'before', event.before_snapshot, 'after', event.after_snapshot,
         'occurredAt', event.occurred_at) ORDER BY event.version DESC)
       FROM (SELECT * FROM erp_risk_event e WHERE e.company_id = risk.company_id AND e.branch_id = risk.branch_id
             AND e.risk_id = risk.id ORDER BY e.version DESC LIMIT $4) event
     ), '[]') AS history FROM erp_risk_register risk WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [actor.companyId, actor.branchId, validateId(id), pageSize],
  );
  if (!risk) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  return { ...risk, historyTruncated: risk.version > risk.history.length };
}

export async function exportRisk(db, actor, id) {
  return { schemaVersion: 1, risk: await getRisk(db, actor, id) };
}

export async function createRisk(client, actor, input, { people = personas } = {}) {
  if (actor.role !== ownerRole) fail(403, 'Somente responsáveis registram riscos.', 'RISK_ACCESS_DENIED');
  strictFields(input, ['title', 'description', 'likelihood', 'impact', 'reviewerId']);
  const { rows: [risk] } = await client.query(
    `INSERT INTO erp_risk_register (id, company_id, branch_id, title, description, likelihood, impact, owner_id, reviewer_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${fields}`,
    [randomUUID(), actor.companyId, actor.branchId, text(input.title, 'o título', 160), text(input.description, 'a descrição', 1000),
      rating(input.likelihood, 'a probabilidade'), rating(input.impact, 'o impacto'), actor.id,
      findAssignedReviewer(people, actor, input.reviewerId)],
  );
  return recordEvent(client, actor, null, risk, 'create', null);
}

function transition(previous, action, input) {
  if (action === 'mitigate') {
    if (previous.status === 'CLOSED') fail(409, 'Reabra o risco antes de atualizar a mitigação.', 'RISK_INVALID_STATE');
    const mitigation = text(input.mitigation, 'a ação de mitigação', 1200);
    return { status: 'MITIGATING', mitigation, decision: null, reviewNote: null, reviewedAt: null, closedAt: null, note: mitigation };
  }
  const note = text(input.note, 'o registro da decisão', 800);
  if (action === 'review') {
    if (previous.status !== 'MITIGATING' || previous.reviewDecision) {
      fail(409, 'A revisão exige uma mitigação aguardando análise.', 'RISK_INVALID_STATE');
    }
    if (!['approve', 'changes_requested'].includes(input.decision)) {
      fail(400, 'Selecione aprovação ou solicitação de ajustes.', 'INVALID_RISK_DECISION');
    }
    return { status: 'MITIGATING', mitigation: previous.mitigation, decision: input.decision, reviewNote: note,
      reviewedAt: 'now', closedAt: null, note };
  }
  if (action === 'close') {
    if (previous.status !== 'MITIGATING' || previous.reviewDecision !== 'approve') {
      fail(409, 'O encerramento exige revisão aprovada da mitigação atual.', 'RISK_INVALID_STATE');
    }
    return { status: 'CLOSED', mitigation: previous.mitigation, decision: previous.reviewDecision,
      reviewNote: previous.reviewNote, reviewedAt: 'existing', closedAt: 'now', note };
  }
  if (previous.status !== 'CLOSED') fail(409, 'Somente riscos encerrados podem ser reabertos.', 'RISK_INVALID_STATE');
  return { status: 'MITIGATING', mitigation: previous.mitigation, decision: null, reviewNote: null, reviewedAt: null,
    closedAt: null, note };
}

export async function applyRiskAction(client, actor, id, action, input) {
  if (!Object.hasOwn(actionFields, action)) fail(404, 'Ação de governança não encontrada.', 'RISK_ACTION_NOT_FOUND');
  if (actor.role !== (action === 'mitigate' ? ownerRole : reviewRole)) {
    fail(403, 'Perfil sem permissão para esta ação de governança.', 'RISK_ACCESS_DENIED');
  }
  strictFields(input, actionFields[action]);
  if (!Number.isSafeInteger(input.version) || input.version < 1 || input.version > 2147483647) {
    fail(400, 'Informe a versão atual do risco.', 'INVALID_RISK_VERSION');
  }
  const scope = [actor.companyId, actor.branchId, validateId(id)];
  const { rows: [previous] } = await client.query(
    `SELECT ${fields} FROM erp_risk_register WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, scope,
  );
  if (!previous) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  const responsible = action === 'mitigate' ? previous.ownerId : previous.reviewerId;
  if (responsible !== actor.id) fail(403, 'A ação exige o responsável designado.', 'RISK_ASSIGNMENT_REQUIRED');
  if (previous.version !== input.version) fail(409, 'O risco foi atualizado. Consulte a versão atual.', 'STALE_RISK_VERSION');
  const change = transition(previous, action, input);
  const { rows: [next] } = await client.query(
    `UPDATE erp_risk_register
     SET status = $4, mitigation = $5, review_decision = $6, review_note = $7,
       reviewed_at = CASE $8::text WHEN 'now' THEN GREATEST(clock_timestamp(), updated_at) WHEN 'existing' THEN reviewed_at END,
       closed_at = CASE $9::text WHEN 'now' THEN GREATEST(clock_timestamp(), reviewed_at, updated_at) END,
       updated_at = GREATEST(clock_timestamp(), updated_at), version = version + 1
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${fields}`,
    [...scope, change.status, change.mitigation, change.decision, change.reviewNote, change.reviewedAt, change.closedAt],
  );
  return recordEvent(client, actor, previous, next, action, change.note);
}
