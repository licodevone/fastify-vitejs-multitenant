import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const columns = `id, reference, reason, status, scenario, plan, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const datedFields = ['sku', 'dueDate', 'quantity', 'reference'];
const policyFields = ['sku', 'safetyStock', 'leadTimeDays'];
const scenarioFields = ['reference', 'reason', 'asOf', 'demands', 'policies', 'scheduledReceipts'];

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem permissão para esta operação de reposição.', 'REPLENISHMENT_ACCESS_DENIED');
}

function invalid(message) {
  fail(400, message, 'INVALID_REPLENISHMENT_PROPOSAL');
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.trim().length > max) {
    invalid(`Informe ${label} em até ${max} caracteres.`);
  }
  return value.trim();
}

function scenarioRows(rows, fields) {
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || Object.entries(row)
    .some(([key, value]) => !fields.includes(key) || (typeof value !== 'string' && typeof value !== 'number')
      || (typeof value === 'string' && value.includes('\0'))))) {
    invalid('Use somente os campos previstos para cada linha do cenário.');
  }
}

export async function listReplenishmentProposals(db, actor) {
  authorize(actor, ['manufacturing_planner', 'manufacturing_manager']);
  const { rows } = await db.query(
    `SELECT ${columns} FROM erp_replenishment_proposal WHERE company_id = $1 AND branch_id = $2
       ORDER BY (status = 'PENDING') DESC, created_at DESC, id DESC LIMIT 101`, [actor.companyId, actor.branchId],
  );
  return { proposals: rows.slice(0, 100), truncated: rows.length > 100 };
}

export async function createReplenishmentProposal(client, actor, payload, calculatePlan) {
  authorize(actor, ['manufacturing_planner']);
  const { asOf, demands, policies = [], scheduledReceipts = [] } = payload;
  if (Object.keys(payload).some(key => !scenarioFields.includes(key)) || !isBusinessDate(asOf)
      || ![demands, policies, scheduledReceipts].every(Array.isArray)
      || demands.length + policies.length + scheduledReceipts.length > 1000) {
    invalid('Informe a data-base e as listas do cenário, com até 1.000 linhas no total.');
  }
  scenarioRows(demands, datedFields);
  scenarioRows(scheduledReceipts, datedFields);
  scenarioRows(policies, policyFields);
  const reference = requiredText(payload.reference, 'a referência', 100);
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  const scenario = { asOf, demands, policies, scheduledReceipts };
  const { suggestions, policyVersions = [] } = await calculatePlan(client, actor, scenario);
  if (!suggestions.length) fail(422, 'O cenário não apresentou necessidade de reposição.', 'REPLENISHMENT_EMPTY_PLAN');
  const plan = { asOf, suggestions, policyVersions };
  const snapshot = JSON.stringify(plan);
  if (Buffer.byteLength(snapshot) > 256 * 1024) {
    fail(422, 'O cenário gerou uma proposta acima de 256 KiB. Reduza as linhas de entrada.', 'REPLENISHMENT_PLAN_LIMIT');
  }
  const { rows: [proposal] } = await client.query(
    `INSERT INTO erp_replenishment_proposal (id, company_id, branch_id, reference, reason, scenario, plan, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING
     RETURNING ${columns}`, [randomUUID(), actor.companyId, actor.branchId, reference, reason, JSON.stringify(scenario), snapshot, actor.id],
  );
  if (!proposal) fail(409, 'Já existe proposta com essa referência nesta filial.', 'REPLENISHMENT_REFERENCE_CONFLICT');
  return proposal;
}

export async function reviewReplenishmentProposal(client, actor, id, payload) {
  authorize(actor, ['manufacturing_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  const { decision, reason } = payload;
  if (!['approve', 'reject'].includes(decision) || Object.keys(payload).some(key => !['decision', 'reason'].includes(key))) {
    invalid('Informe uma decisão de aprovação ou rejeição.');
  }
  const reviewReason = requiredText(reason, 'a justificativa da revisão', 400);
  const scope = [actor.companyId, actor.branchId, id];
  const { rows: [current] } = await client.query(
    'SELECT status, created_by FROM erp_replenishment_proposal WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!current) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  if (current.created_by === actor.id) fail(403, 'A revisão deve ser feita por outra pessoa.', 'REPLENISHMENT_INDEPENDENT_REVIEW');
  if (current.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'REPLENISHMENT_ALREADY_REVIEWED');
  const { rows: [proposal] } = await client.query(
    `UPDATE erp_replenishment_proposal SET status = $4, reviewed_by = $5, reviewed_at = clock_timestamp(), review_reason = $6
       WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
    [...scope, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, reviewReason],
  );
  return proposal;
}
