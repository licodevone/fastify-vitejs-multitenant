import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const roles = ['project_manager', 'controller'];
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const maxAmount = BigInt(Number.MAX_SAFE_INTEGER);
const pageSize = 100;
const columns = `id, project_id AS "projectId", currency, previous_amount_minor::text AS "previousAmountMinor",
    proposed_amount_minor::text AS "proposedAmountMinor", evidence_reference AS "evidenceReference", reason, status,
    created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
    reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const projectScope = 'company_id = $1 AND branch_id = $2 AND id = $3';
const revisionScope = 'company_id = $1 AND branch_id = $2 AND project_id = $3';

function scope(actor, projectId, allowed = roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !allowed.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à revisão orçamentária de projetos.', 'PROJECT_BUDGET_REVISION_DENIED');
  }
  if (typeof projectId !== 'string' || !uuid.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, projectId];
}

function requiredText(value, label, max) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max || normalized.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'PROJECT_BUDGET_REVISION_INVALID_INPUT');
  }
  return normalized;
}

async function lockProject(client, keys) {
  const { rows: [project] } = await client.query(`SELECT currency, budget_minor::text AS "amountMinor"
    FROM erp_project WHERE ${projectScope} FOR UPDATE`, keys);
  if (!project) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return project;
}

export async function listProjectBudgetRevisions(db, actor, projectId, { status, limit, cursor } = {}) {
  const keys = scope(actor, projectId);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar as revisões orçamentárias.', 'PROJECT_BUDGET_REVISION_INVALID_STATUS');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) fail(400, 'Informe um limite entre 1 e 100 revisões.', 'PROJECT_BUDGET_REVISION_INVALID_LIMIT');
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as revisões.', 'PROJECT_BUDGET_REVISION_INVALID_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows: [result] } = await db.query(`WITH anchor AS (
      SELECT sequence FROM erp_project_budget_revision WHERE ${revisionScope} AND id = $6::uuid
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM erp_project_budget_revision WHERE ${revisionScope} AND ($4::text IS NULL OR status = $4)
    ), page AS (
      SELECT ${columns}, sequence FROM filtered WHERE $6::uuid IS NULL OR sequence < (SELECT sequence FROM anchor)
      ORDER BY sequence DESC LIMIT $5
    )
    SELECT jsonb_build_object('currency', currency, 'amountMinor', budget_minor::text,
      'originalAmountMinor', coalesce((SELECT previous_amount_minor::text FROM erp_project_budget_revision WHERE ${revisionScope}
        ORDER BY sequence LIMIT 1), budget_minor::text)) AS budget,
      coalesce((SELECT jsonb_agg(to_jsonb(page) - 'sequence' ORDER BY sequence DESC) FROM page), '[]') AS revisions,
      ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $7::boolean THEN (SELECT count(*)::text FROM filtered) END AS total
    FROM erp_project WHERE ${projectScope}`, [...keys, status ?? null, size + 1, cursor ?? null, paged]);
  if (!result) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  if (!result.cursorFound) fail(400, 'Informe um cursor deste projeto.', 'PROJECT_BUDGET_REVISION_INVALID_CURSOR');
  const revisions = result.revisions.slice(0, size);
  const truncated = result.revisions.length > size;
  return { budget: result.budget, revisions, truncated, ...(paged ? { total: result.total, nextCursor: truncated ? revisions.at(-1).id : null } : {}) };
}

export async function exportProjectBudgetRevisions(db, actor, projectId, { status, limit, cursor } = {}) {
  const registry = await listProjectBudgetRevisions(db, actor, projectId, { status, limit, cursor });
  const filters = { ...(status === undefined ? {} : { status }), ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }) };
  return { schemaVersion: 1, projectId: projectId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...registry };
}

export async function createProjectBudgetRevision(client, actor, projectId, { amountMinor, evidenceReference, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  const amount = Number.isSafeInteger(amountMinor) ? String(amountMinor) : amountMinor;
  if (typeof amount !== 'string' || !/^(0|[1-9]\d{0,15})$/.test(amount) || BigInt(amount) > maxAmount) {
    fail(400, 'Informe um orçamento inteiro não negativo em unidades monetárias mínimas, dentro do limite suportado.', 'PROJECT_BUDGET_REVISION_INVALID_AMOUNT');
  }
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const justification = requiredText(reason, 'a justificativa', 400);
  const project = await lockProject(client, keys);
  if (amount === project.amountMinor) fail(400, 'Informe um orçamento diferente do valor vigente.', 'PROJECT_BUDGET_REVISION_UNCHANGED');
  const { rows: [revision] } = await client.query(`INSERT INTO erp_project_budget_revision
      (id, company_id, branch_id, project_id, currency, previous_amount_minor, proposed_amount_minor, evidence_reference, reason, created_by)
    VALUES ($4, $1, $2, $3, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (project_id) WHERE status = 'PENDING' DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), project.currency, project.amountMinor, amount, evidence, justification, actor.id]);
  if (!revision) fail(409, 'O projeto já tem uma revisão orçamentária pendente.', 'PROJECT_BUDGET_REVISION_CONFLICT');
  return revision;
}

export async function reviewProjectBudgetRevision(client, actor, projectId, revisionId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (typeof revisionId !== 'string' || !uuid.test(revisionId)) fail(404, 'Revisão orçamentária não encontrada.', 'PROJECT_BUDGET_REVISION_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'PROJECT_BUDGET_REVISION_INVALID_DECISION');
  const justification = requiredText(reason, 'a justificativa da revisão', 400);
  const project = await lockProject(client, keys);
  const { rows: [existing] } = await client.query(`SELECT ${columns} FROM erp_project_budget_revision
    WHERE ${revisionScope} AND id = $4 FOR UPDATE`, [...keys, revisionId]);
  if (!existing) fail(404, 'Revisão orçamentária não encontrada.', 'PROJECT_BUDGET_REVISION_NOT_FOUND');
  if (existing.createdBy === actor.id) fail(403, 'A revisão exige pessoa distinta de quem propôs a alteração.', 'PROJECT_BUDGET_REVISION_SEGREGATION');
  if (existing.status !== 'PENDING') fail(409, 'A revisão orçamentária já recebeu decisão.', 'PROJECT_BUDGET_REVISION_ALREADY_REVIEWED');
  if (decision === 'approve') {
    if (project.amountMinor !== existing.previousAmountMinor || project.currency !== existing.currency) {
      fail(409, 'O orçamento vigente mudou. Rejeite a solicitação e proponha a alteração sobre a base atual.', 'PROJECT_BUDGET_REVISION_STALE');
    }
    await client.query(`UPDATE erp_project SET budget_minor = $4 WHERE ${projectScope}`, [...keys, existing.proposedAmountMinor]);
  }
  const { rows: [revision] } = await client.query(`UPDATE erp_project_budget_revision SET status = $5,
    reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $7
    WHERE ${revisionScope} AND id = $4 RETURNING ${columns}`,
  [...keys, revisionId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification]);
  return revision;
}
