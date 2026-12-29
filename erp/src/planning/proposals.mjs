import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { findActiveSupplier } from '../master-data/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { applyPurchaseAction } from '../procurement/index.mjs';
import { createProductionOrder, prepareProductionOrder } from '../production/index.mjs';
import { planMaterialRequirements } from './index.mjs';
import { generateMaterialPolicyCandidates, selectMaterialPolicyCandidate } from './materials.mjs';

const columns = `id, reference, reason, status, scenario, plan, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const conversionColumns = `line_number AS "lineNumber", production_order_id AS "productionOrderId",
  created_by AS "createdBy", created_at AS "createdAt", reason`;
const purchaseConversionColumns = `line_number AS "lineNumber", purchase_id AS "purchaseId",
  created_by AS "createdBy", created_at AS "createdAt", reason`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const datedFields = ['sku', 'dueDate', 'quantity', 'reference'];
const policyFields = ['sku', 'safetyStock', 'leadTimeDays'];
const scenarioFields = ['reference', 'reason', 'asOf', 'demands', 'policies', 'scheduledReceipts'];
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const replacementStatuses = new Set(['CURRENT', 'REPLACED']);
const replacementChainDepth = 25;
const differenceStatuses = new Set(['ADDED', 'REMOVED', 'CHANGED']);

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

async function readReplenishmentProposals(db, actor, {
  status, replacement, reference, sku, suggestionAction, suggestionSchedule, createdFrom, createdTo, reviewedFrom, reviewedTo, cursor, limit,
} = {}) {
  authorize(actor, ['manufacturing_planner', 'manufacturing_manager']);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para as propostas de reposição.', 'INVALID_REPLENISHMENT_STATUS');
  }
  if (replacement !== undefined && !replacementStatuses.has(replacement)) {
    fail(400, 'Informe uma situação de substituição válida para as propostas de reposição.', 'INVALID_REPLENISHMENT_REPLACEMENT');
  }
  if (suggestionAction !== undefined && !['ALL', 'PURCHASE', 'MANUFACTURE'].includes(suggestionAction)) {
    fail(400, 'Selecione uma ação válida para a sugestão de reposição.', 'INVALID_REPLENISHMENT_SUGGESTION_ACTION');
  }
  if (suggestionSchedule !== undefined && !['LATE', 'ON_TIME', 'UNKNOWN'].includes(suggestionSchedule)) {
    fail(400, 'Selecione uma situação de prazo válida para a sugestão.', 'INVALID_REPLENISHMENT_SUGGESTION_SCHEDULE');
  }
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom)) || (createdTo !== undefined && !isBusinessDate(createdTo))
      || (createdFrom && createdTo && createdFrom > createdTo)) {
    fail(400, 'Informe um intervalo válido de datas de registro em UTC.', 'INVALID_REPLENISHMENT_CREATED_RANGE');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
      || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de datas de parecer em UTC.', 'INVALID_REPLENISHMENT_REVIEW_RANGE');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as propostas.', 'INVALID_REPLENISHMENT_CURSOR');
  }
  const size = limit === undefined ? 100
    : typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite de 1 a 100 propostas.', 'INVALID_REPLENISHMENT_LIMIT');
  }
  const anchorId = cursor?.toLowerCase();
  const paged = cursor !== undefined || limit !== undefined;
  const replaced = replacement === undefined ? null : replacement === 'REPLACED';
  const referenceTerm = reference === undefined ? undefined : requiredText(reference, 'o trecho da referência', 100);
  const suggestedSku = sku === undefined ? undefined : requiredText(sku, 'o SKU sugerido', 120);
  const includeSuggestions = suggestionAction !== undefined || suggestionSchedule !== undefined;
  const { rows } = await db.query(
    `WITH anchor AS (
       SELECT id, created_at FROM erp_replenishment_proposal
       WHERE company_id = $1 AND branch_id = $2 AND id = $7::uuid
     ), scoped AS NOT MATERIALIZED (
       SELECT id, status, created_at, plan
       FROM erp_replenishment_proposal WHERE company_id = $1 AND branch_id = $2
         AND ($3::text IS NULL OR status = $3)
         AND ($4::boolean IS NULL OR (replacement_proposal_id IS NOT NULL) = $4)
         AND ($5::text IS NULL OR strpos(lower(reference), lower($5)) > 0)
         AND ($6::text IS NULL OR plan->'suggestions' @> jsonb_build_array(jsonb_build_object('sku', $6::text)))
         AND ($10::date IS NULL OR reviewed_at >= ($10::date::timestamp AT TIME ZONE 'UTC'))
         AND ($11::date IS NULL OR reviewed_at < (($11::date + 1)::timestamp AT TIME ZONE 'UTC'))
         AND ($15::date IS NULL OR created_at >= ($15::date::timestamp AT TIME ZONE 'UTC'))
         AND ($16::date IS NULL OR created_at < (($16::date + 1)::timestamp AT TIME ZONE 'UTC'))
     ), suggested AS (
       SELECT scoped.id, line->>'action' AS action,
         CASE line->'late' WHEN 'true'::jsonb THEN 'LATE' WHEN 'false'::jsonb THEN 'ON_TIME' ELSE 'UNKNOWN' END AS schedule
       FROM scoped CROSS JOIN LATERAL jsonb_array_elements(scoped.plan->'suggestions') line
       WHERE $12::boolean AND ($6::text IS NULL OR line->>'sku' = $6)
         AND ($13::text IS NULL OR $13 = 'ALL' OR line->>'action' = $13)
     ), selected_suggestions AS (
       SELECT * FROM suggested WHERE $14::text IS NULL OR schedule = $14
     ), matching AS (
       SELECT id, status, created_at FROM scoped
       WHERE NOT $12::boolean OR id IN (SELECT id FROM selected_suggestions)
     ), suggestion_counts AS (
       SELECT action, schedule, count(*)::text AS "suggestionCount", count(DISTINCT id)::text AS "proposalCount"
       FROM selected_suggestions GROUP BY action, schedule
     ), page AS (
       SELECT id AS page_id FROM matching
       WHERE $7::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
       ORDER BY (NOT $9::boolean AND status = 'PENDING') DESC, created_at DESC, id DESC LIMIT $8
     ), totals AS (
       SELECT count(*)::text AS total FROM matching
     )
     SELECT ${columns}, totals.total, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
       CASE WHEN $12::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(suggestion_counts) ORDER BY action, schedule), '[]'::jsonb)
         FROM suggestion_counts) END AS "suggestionSummary", ARRAY(
       SELECT jsonb_build_object('lineNumber', conversion.line_number, 'productionOrderId', conversion.production_order_id,
         'createdBy', conversion.created_by, 'createdAt', conversion.created_at, 'reason', conversion.reason)
       FROM erp_replenishment_production_conversion conversion
       WHERE conversion.company_id = proposal.company_id AND conversion.branch_id = proposal.branch_id
         AND conversion.proposal_id = proposal.id ORDER BY conversion.line_number
     ) AS "productionConversions", replacement_proposal_id AS "replacementProposalId"
     FROM totals LEFT JOIN page ON true
     LEFT JOIN erp_replenishment_proposal proposal ON proposal.id = page.page_id
       AND proposal.company_id = $1 AND proposal.branch_id = $2
     ORDER BY (NOT $9::boolean AND proposal.status = 'PENDING') DESC, proposal.created_at DESC, proposal.id DESC`,
    [actor.companyId, actor.branchId, status ?? null, replaced, referenceTerm ?? null, suggestedSku ?? null, anchorId ?? null, size + 1, paged,
      reviewedFrom ?? null, reviewedTo ?? null, includeSuggestions, suggestionAction ?? null, suggestionSchedule ?? null,
      createdFrom ?? null, createdTo ?? null],
  );
  const [{ total, cursorFound, suggestionSummary }] = rows;
  if (!cursorFound) fail(400, 'Informe um cursor da filial consultada.', 'INVALID_REPLENISHMENT_CURSOR');
  const proposals = rows.filter(row => row.id !== null);
  const truncated = proposals.length > size;
  const registry = { proposals: proposals.slice(0, size).map(({ total: _total, cursorFound: _cursorFound, suggestionSummary: _summary,
    replacementProposalId, ...proposal }) =>
    replacementProposalId ? { ...proposal, replacementProposalId } : proposal), truncated, total,
    ...(includeSuggestions ? { suggestionSummary } : {}),
    ...(paged ? { nextCursor: truncated ? proposals[size - 1].id : null } : {}) };
  const filters = Object.fromEntries(Object.entries({ status: status ?? null, replacement, reference: referenceTerm, sku: suggestedSku,
    suggestionAction, suggestionSchedule, createdFrom, createdTo, reviewedFrom, reviewedTo, cursor: anchorId, limit: limit === undefined ? undefined : size })
    .filter(([, value]) => value !== undefined));
  return { registry, filters };
}

export async function listReplenishmentProposals(db, actor, selection) {
  return (await readReplenishmentProposals(db, actor, selection)).registry;
}

export async function exportReplenishmentProposals(db, actor, selection) {
  const { registry, filters } = await readReplenishmentProposals(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

export async function getReplenishmentReplacementChain(db, actor, id) {
  authorize(actor, ['manufacturing_planner', 'manufacturing_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  const { rows } = await db.query(`
    WITH RECURSIVE anchor AS (
      SELECT id, replacement_proposal_id FROM erp_replenishment_proposal
      WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), walk AS (
      SELECT anchor.id, anchor.replacement_proposal_id, direction, 0 AS depth, ARRAY[anchor.id] AS visited, false AS cycle
      FROM anchor CROSS JOIN (VALUES (-1), (1)) directions(direction)
      UNION ALL
      SELECT neighbor.id, neighbor.replacement_proposal_id, walk.direction, walk.depth + 1,
        walk.visited || neighbor.id, neighbor.id = ANY(walk.visited)
      FROM walk
      CROSS JOIN LATERAL (
        SELECT proposal.id, proposal.replacement_proposal_id FROM erp_replenishment_proposal proposal
        WHERE walk.direction = 1 AND proposal.company_id = $1 AND proposal.branch_id = $2
          AND proposal.id = walk.replacement_proposal_id
        UNION ALL
        SELECT proposal.id, proposal.replacement_proposal_id FROM erp_replenishment_proposal proposal
        WHERE walk.direction = -1 AND proposal.company_id = $1 AND proposal.branch_id = $2
          AND proposal.replacement_proposal_id = walk.id
      ) neighbor
      WHERE NOT walk.cycle AND walk.depth <= $4
    ), members AS (
      SELECT DISTINCT ON (id) id, direction * depth AS position
      FROM walk WHERE NOT cycle AND depth <= $4
      ORDER BY id, depth, direction
    )
    SELECT proposal.id, proposal.reference, proposal.status, proposal.reason,
      proposal.created_by AS "createdBy", proposal.created_at AS "createdAt",
      proposal.reviewed_by AS "reviewedBy", proposal.reviewed_at AS "reviewedAt", proposal.review_reason AS "reviewReason",
      predecessor.id AS "replacesProposalId", successor.id AS "replacementProposalId",
      proposal.plan->'selection'->>'selectedId' AS "selectedId", proposal.scenario->>'asOf' AS "asOf",
      EXISTS (SELECT 1 FROM walk WHERE depth > $4 AND NOT cycle) AS truncated,
      EXISTS (SELECT 1 FROM walk WHERE cycle) AS "cycleDetected"
    FROM members
    JOIN erp_replenishment_proposal proposal ON proposal.company_id = $1 AND proposal.branch_id = $2 AND proposal.id = members.id
    LEFT JOIN erp_replenishment_proposal predecessor ON predecessor.company_id = $1 AND predecessor.branch_id = $2
      AND predecessor.replacement_proposal_id = proposal.id
    LEFT JOIN erp_replenishment_proposal successor ON successor.company_id = $1 AND successor.branch_id = $2
      AND successor.id = proposal.replacement_proposal_id
    ORDER BY members.position`, [actor.companyId, actor.branchId, id, replacementChainDepth]);
  if (!rows.length) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  const [{ truncated, cycleDetected }] = rows;
  const proposals = rows.map(({ truncated: _truncated, cycleDetected: _cycleDetected, ...proposal }) => proposal);
  return { schemaVersion: 1, proposalId: id.toLowerCase(), proposals, truncated, cycleDetected };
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
  const { suggestions, policyVersions = [], selection } = await calculatePlan(client, actor, scenario);
  if (!suggestions.length) fail(422, 'O cenário não apresentou necessidade de reposição.', 'REPLENISHMENT_EMPTY_PLAN');
  const plan = { asOf, suggestions, policyVersions, ...(selection === undefined ? {} : { selection }) };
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
  return { ...proposal, productionConversions: [] };
}

export async function createSelectedReplenishmentProposal(client, actor, payload = {}) {
  authorize(actor, ['manufacturing_planner']);
  const { reference, reason, expectedSelectedId, selection } = payload;
  if (Object.keys(payload).some(key => !['reference', 'reason', 'expectedSelectedId', 'selection'].includes(key))
      || typeof expectedSelectedId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(expectedSelectedId)
      || !selection || typeof selection !== 'object' || Array.isArray(selection)
      || (Object.hasOwn(selection, 'grid') && Object.hasOwn(selection, 'candidates'))) {
    invalid('Informe a seleção e o identificador do cenário vencedor.');
  }
  if (selection.bomAsOf !== undefined) {
    invalid('Para registrar uma proposta, avalie a seleção com as estruturas vigentes.');
  }
  requiredText(reference, 'a referência', 100);
  requiredText(reason, 'a justificativa', 400);
  const evaluate = Object.hasOwn(selection, 'grid') ? generateMaterialPolicyCandidates : selectMaterialPolicyCandidate;
  const report = await evaluate(client, actor, selection);
  if (report.status !== 'SELECTED') {
    fail(409, 'A proposta exige um único cenário vencedor dentro dos limites.', 'REPLENISHMENT_SELECTION_NOT_UNIQUE');
  }
  if (report.selectedId !== expectedSelectedId) {
    fail(409, 'O cenário vencedor mudou. Consulte novamente a seleção antes de propor.', 'REPLENISHMENT_SELECTION_CHANGED');
  }

  return persistSelectedProposal(client, actor, { reference, reason, selection, report });
}

async function persistSelectedProposal(client, actor, { reference, reason, selection, report, replacesProposalId }) {
  const { asOf, selectedId, objective, secondaryObjective, maxLateSuggestions, maxPurchaseSuggestions, grid,
    scenario: { demands, scheduledReceipts, stock, boms }, candidates } = report;
  const { policies, policyVersions, suggestions } = selectedPlan(report);
  const copyPolicy = ({ sku, safetyStock, leadTimeDays }) => ({
    sku: sku.trim(), safetyStock: safetyStock ?? 0, leadTimeDays: leadTimeDays ?? 0,
  });
  const replay = {
    policies: (selection.policies ?? []).map(copyPolicy),
    ...(grid === undefined
      ? { candidates: selection.candidates.map(({ id, policies }) => ({ id, policies: policies.map(copyPolicy) })) }
      : { grid }),
  };
  const evidence = {
    schemaVersion: 1, selectedId, objective, maxLateSuggestions,
    ...(secondaryObjective === undefined ? {} : { secondaryObjective }),
    ...(maxPurchaseSuggestions === undefined ? {} : { maxPurchaseSuggestions }),
    ...(grid === undefined ? {} : { grid }),
    ...(replacesProposalId === undefined ? {} : { replacesProposalId }),
    stock, boms, candidates, replay,
  };
  return createReplenishmentProposal(client, actor, { reference, reason, asOf, demands, policies, scheduledReceipts },
    () => ({ suggestions, policyVersions, selection: evidence }));
}

function selectedPlan(report) {
  const { policies, policyVersions } = report.candidates.find(candidate => candidate.id === report.selectedId);
  const { suggestions } = planMaterialRequirements({ asOf: report.asOf, ...report.scenario, policies });
  return { policies, policyVersions, suggestions };
}

function proposalReplayInput(proposal) {
  const { asOf, demands, scheduledReceipts } = proposal.scenario;
  const { objective, secondaryObjective, maxLateSuggestions, maxPurchaseSuggestions, replay } = proposal.plan.selection;
  return { ...replay, asOf, demands, scheduledReceipts, objective, secondaryObjective, maxLateSuggestions, maxPurchaseSuggestions };
}

function ensureNotReplaced(proposal) {
  if (proposal.replacement_proposal_id) {
    fail(409, 'Esta proposta já foi substituída. Consulte a proposta reapresentada.', 'REPLENISHMENT_ALREADY_REPLACED');
  }
}

export async function replaceSelectedReplenishmentProposal(client, actor, id, payload = {}) {
  authorize(actor, ['manufacturing_planner']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  if (Object.keys(payload).some(key => !['reference', 'reason'].includes(key))) {
    invalid('Informe somente a referência e a justificativa da reapresentação.');
  }
  const reference = requiredText(payload.reference, 'a referência', 100);
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  const scope = [actor.companyId, actor.branchId, id];
  const { rows: [original] } = await client.query(
    `SELECT id, status, scenario, plan, replacement_proposal_id FROM erp_replenishment_proposal
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, scope,
  );
  if (!original) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  ensureNotReplaced(original);
  if (!['PENDING', 'APPROVED'].includes(original.status) || !original.plan.selection?.replay) {
    fail(409, 'A proposta precisa estar pendente ou aprovada e conter as premissas originais da seleção.',
      'REPLENISHMENT_REPLACEMENT_UNAVAILABLE');
  }
  const { rowCount: conversions } = await client.query(
    `SELECT 1 FROM erp_replenishment_production_conversion WHERE company_id = $1 AND branch_id = $2 AND proposal_id = $3
     UNION ALL SELECT 1 FROM erp_replenishment_purchase_conversion WHERE company_id = $1 AND branch_id = $2 AND proposal_id = $3
     LIMIT 1`, scope,
  );
  if (conversions) fail(409, 'A proposta já tem conversões. Confira as necessidades restantes antes de propor novamente.',
    'REPLENISHMENT_REPLACEMENT_HAS_CONVERSIONS');

  const selection = proposalReplayInput(original);
  const evaluate = Object.hasOwn(selection, 'grid') ? generateMaterialPolicyCandidates : selectMaterialPolicyCandidate;
  let report;
  try {
    report = await evaluate(client, actor, selection);
  } catch (error) {
    if (error.statusCode !== 400 && error.statusCode !== 422) throw error;
    fail(409, 'Não foi possível recalcular a seleção desta proposta.', 'REPLENISHMENT_SELECTION_UNAVAILABLE');
  }
  if (report.status !== 'SELECTED') {
    fail(409, 'A reapresentação exige um único cenário vencedor dentro dos limites.', 'REPLENISHMENT_SELECTION_NOT_UNIQUE');
  }
  if (report.selectedId === original.plan.selection.selectedId
      && isDeepStrictEqual(original.plan.suggestions, selectedPlan(report).suggestions)) {
    fail(409, 'A proposta ainda corresponde à seleção atual.', 'REPLENISHMENT_SELECTION_UNCHANGED');
  }
  const replacement = await persistSelectedProposal(client, actor, { reference, reason, selection, report, replacesProposalId: original.id });
  await client.query(
    'UPDATE erp_replenishment_proposal SET replacement_proposal_id = $4 WHERE company_id = $1 AND branch_id = $2 AND id = $3',
    [...scope, replacement.id],
  );
  return replacement;
}

export async function recheckSelectedReplenishmentProposal(client, actor, id, { differenceStatus } = {}) {
  authorize(actor, ['manufacturing_planner', 'manufacturing_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  validateDifferenceStatus(differenceStatus);
  const { rows: [proposal] } = await client.query(
    `SELECT id, scenario, plan, statement_timestamp() AS "checkedAt"
     FROM erp_replenishment_proposal WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [actor.companyId, actor.branchId, id],
  );
  if (!proposal) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  const report = await evaluateProposalSelection(client, actor, proposal);
  const current = report.recalculated?.suggestions;
  return {
    ...report, checkedAt: proposal.checkedAt.toISOString(), filters: { differenceStatus: differenceStatus ?? null },
    suggestionDiff: current ? summarizeSuggestionDiff(report.recorded.suggestions, current, differenceStatus) : null,
  };
}

export async function compareReplenishmentReplacement(db, actor, id, { differenceStatus } = {}) {
  authorize(actor, ['manufacturing_planner', 'manufacturing_manager']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  validateDifferenceStatus(differenceStatus);
  const { rows: [pair] } = await db.query(`
    SELECT statement_timestamp() AS "comparedAt", replacement.id AS "replacementId",
      jsonb_build_object('id', original.id, 'reference', original.reference, 'status', original.status,
        'asOf', original.scenario->>'asOf', 'selectedId', original.plan->'selection'->>'selectedId') AS original,
      jsonb_build_object('id', replacement.id, 'reference', replacement.reference, 'status', replacement.status,
        'asOf', replacement.scenario->>'asOf', 'selectedId', replacement.plan->'selection'->>'selectedId') AS replacement,
      original.plan->'suggestions' AS "originalSuggestions", replacement.plan->'suggestions' AS "replacementSuggestions"
    FROM erp_replenishment_proposal original
    LEFT JOIN erp_replenishment_proposal replacement ON replacement.company_id = original.company_id
      AND replacement.branch_id = original.branch_id AND replacement.id = original.replacement_proposal_id
    WHERE original.company_id = $1 AND original.branch_id = $2 AND original.id = $3`,
  [actor.companyId, actor.branchId, id]);
  if (!pair) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  if (!pair.replacementId) {
    fail(409, 'A proposta não tem uma substituta registrada.', 'REPLENISHMENT_REPLACEMENT_NOT_FOUND');
  }
  return {
    schemaVersion: 1, comparedAt: pair.comparedAt.toISOString(), filters: { differenceStatus: differenceStatus ?? null },
    original: pair.original, replacement: pair.replacement,
    suggestionDiff: summarizeSuggestionDiff(pair.originalSuggestions, pair.replacementSuggestions, differenceStatus),
  };
}

function validateDifferenceStatus(value) {
  if (value !== undefined && !differenceStatuses.has(value)) {
    fail(400, 'Informe um tipo válido de diferença nas sugestões.', 'INVALID_REPLENISHMENT_DIFFERENCE_STATUS');
  }
}

function summarizeSuggestionDiff(recorded, recalculated, differenceStatus) {
  const limit = 100;
  const summary = { added: 0, removed: 0, changed: 0 };
  let filteredCount = 0;
  const rows = [];
  const identity = ({ sku, action, dueDate }) => JSON.stringify([sku, action, dueDate]);
  const fields = ['quantity', 'releaseDate', 'late', 'grossDemand', 'availableBeforeDemand', 'safetyStock', 'sources'];
  const pending = new Map(recalculated.map(row => [identity(row), row]));
  const snapshot = row => row ? { quantity: row.quantity, releaseDate: row.releaseDate, late: row.late } : null;
  function include(status, before, after, changedFields = []) {
    summary[status.toLowerCase()]++;
    if (differenceStatus !== undefined && differenceStatus !== status) return;
    filteredCount++;
    if (rows.length >= limit) return;
    const { sku, action, dueDate } = before ?? after;
    rows.push({ status, sku, action, dueDate, before: snapshot(before), after: snapshot(after), changedFields });
  }
  for (const before of recorded) {
    const key = identity(before);
    const after = pending.get(key);
    pending.delete(key);
    if (!after) {
      include('REMOVED', before, null);
      continue;
    }
    const changedFields = fields.filter(field => !isDeepStrictEqual(before[field], after[field]));
    if (changedFields.length) include('CHANGED', before, after, changedFields);
  }
  for (const after of pending.values()) include('ADDED', null, after);
  return { summary, rows, filteredCount, truncated: filteredCount > rows.length };
}

export async function getReplenishmentSelectionReviewBatch(client, actor, { proposalIds } = {}) {
  authorize(actor, ['manufacturing_planner', 'manufacturing_manager']);
  if (!Array.isArray(proposalIds) || proposalIds.length < 1 || proposalIds.length > 5
    || [...proposalIds].some(id => typeof id !== 'string' || !uuid.test(id))) {
    fail(400, 'Informe de uma a cinco propostas de reposição válidas.', 'INVALID_REPLENISHMENT_SELECTION_REVIEW_BATCH');
  }
  const ids = proposalIds.map(id => id.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    fail(400, 'Informe propostas diferentes para a conferência em lote.', 'INVALID_REPLENISHMENT_SELECTION_REVIEW_BATCH');
  }
  const { rows } = await client.query(
    `SELECT id, reference, status, scenario, plan, replacement_proposal_id, statement_timestamp() AS "checkedAt"
     FROM erp_replenishment_proposal WHERE company_id = $1 AND branch_id = $2 AND id = ANY($3::uuid[])`,
    [actor.companyId, actor.branchId, ids],
  );
  if (rows.length !== ids.length) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');

  const byId = new Map(rows.map(proposal => [proposal.id, proposal]));
  const proposals = [];
  const summary = { total: ids.length, match: 0, changed: 0, unavailable: 0 };
  for (const id of ids) {
    const proposal = byId.get(id);
    const selection = proposal.plan.selection;
    const reason = proposal.replacement_proposal_id ? 'PROPOSAL_REPLACED'
      : proposal.status === 'REJECTED' ? 'PROPOSAL_REJECTED' : null;
    const report = reason ? { status: 'UNAVAILABLE', reason } : await evaluateProposalSelection(client, actor, proposal);
    summary[report.status.toLowerCase()]++;
    proposals.push({
      id, reference: proposal.reference, status: proposal.status, selectionStatus: report.status, reason: report.reason,
      recordedSelectedId: selection?.selectedId ?? null,
      recalculatedSelectedId: report.recalculated?.selectedId ?? null,
      recalculatedStatus: report.recalculated?.status ?? null,
      winnerChanged: report.winnerChanged ?? null, suggestionsChanged: report.suggestionsChanged ?? null,
      criteria: selection ? {
        asOf: proposal.scenario.asOf ?? null,
        objective: selection.objective ?? null,
        secondaryObjective: selection.secondaryObjective ?? null,
        maxLateSuggestions: selection.maxLateSuggestions ?? null,
        maxPurchaseSuggestions: selection.maxPurchaseSuggestions ?? null,
      } : null,
    });
  }
  return { schemaVersion: 1, checkedAt: rows[0].checkedAt.toISOString(), filters: { proposalIds: ids }, proposals, summary };
}

async function evaluateProposalSelection(client, actor, proposal) {
  const selection = proposal.plan.selection;
  const result = {
    schemaVersion: 1, proposalId: proposal.id, status: 'UNAVAILABLE', reason: null,
    recorded: selection ? { selectedId: selection.selectedId, suggestions: proposal.plan.suggestions } : null,
    recalculated: null, winnerChanged: null, suggestionsChanged: null,
  };
  if (!selection) return { ...result, reason: 'NOT_SELECTED_PROPOSAL' };
  if (!selection.replay) return { ...result, reason: 'ORIGINAL_INPUTS_UNAVAILABLE' };

  const input = proposalReplayInput(proposal);
  const evaluate = Object.hasOwn(input, 'grid') ? generateMaterialPolicyCandidates : selectMaterialPolicyCandidate;
  try {
    const report = await evaluate(client, actor, input);
    const suggestions = report.status === 'SELECTED' ? selectedPlan(report).suggestions : null;
    const winnerChanged = report.selectedId !== selection.selectedId;
    const suggestionsChanged = suggestions === null ? null : !isDeepStrictEqual(proposal.plan.suggestions, suggestions);
    return {
      ...result, status: winnerChanged || suggestionsChanged ? 'CHANGED' : 'MATCH',
      recalculated: { status: report.status, selectedId: report.selectedId, bestIds: report.bestIds, suggestions },
      winnerChanged, suggestionsChanged,
    };
  } catch (error) {
    if (error.statusCode !== 400 && error.statusCode !== 422) throw error;
    return { ...result, reason: 'RECALCULATION_REJECTED', recalculationError: { code: error.code, message: error.message } };
  }
}

async function requireCurrentSelection(client, actor, proposal) {
  if (!proposal.plan.selection?.replay) return;
  const { status } = await evaluateProposalSelection(client, actor, proposal);
  if (status === 'UNAVAILABLE') fail(409, 'Não foi possível recalcular a seleção desta proposta.', 'REPLENISHMENT_SELECTION_UNAVAILABLE');
  if (status !== 'MATCH') {
    fail(409, 'A seleção ou as sugestões mudaram. Confira os dados atuais antes de preparar outra proposta.', 'REPLENISHMENT_SELECTION_CHANGED');
  }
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
    `SELECT id, status, created_by, scenario, plan, replacement_proposal_id FROM erp_replenishment_proposal
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    scope,
  );
  if (!current) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  if (current.created_by === actor.id) fail(403, 'A revisão deve ser feita por outra pessoa.', 'REPLENISHMENT_INDEPENDENT_REVIEW');
  if (current.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'REPLENISHMENT_ALREADY_REVIEWED');
  if (decision === 'approve') {
    ensureNotReplaced(current);
    await requireCurrentSelection(client, actor, current);
  }
  const { rows: [proposal] } = await client.query(
    `UPDATE erp_replenishment_proposal SET status = $4, reviewed_by = $5, reviewed_at = clock_timestamp(), review_reason = $6
       WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
    [...scope, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, reviewReason],
  );
  return { ...proposal, productionConversions: [] };
}

function parseProductionSuggestion(actor, id, payload) {
  authorize(actor, ['manufacturing_planner']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  const { lineNumber } = payload;
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > 2_147_483_647 ||
      Object.keys(payload).some(key => !['lineNumber', 'reason'].includes(key))) {
    invalid('Informe somente o número da linha aprovada e a justificativa.');
  }
  const reason = requiredText(payload.reason, 'a justificativa da conversão', 400);
  return { scope: [actor.companyId, actor.branchId, id, lineNumber], lineNumber, reason };
}

async function readProductionSuggestion(client, actor, scope, { lock = false } = {}) {
  const { rows: [proposal] } = await client.query(
    `SELECT id, reference, status, scenario, plan, replacement_proposal_id, plan->'suggestions'->($4::integer - 1) AS suggestion FROM erp_replenishment_proposal
     WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, scope,
  );
  if (!proposal) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  ensureNotReplaced(proposal);
  if (proposal.status !== 'APPROVED') fail(409, 'A fabricação exige uma proposta aprovada.', 'REPLENISHMENT_NOT_APPROVED');
  if (!proposal.suggestion || proposal.suggestion.action !== 'MANUFACTURE') {
    fail(422, 'Selecione uma linha aprovada com sugestão de fabricação.', 'REPLENISHMENT_NOT_MANUFACTURE');
  }
  const { rowCount } = await client.query(
    `SELECT 1 FROM erp_replenishment_production_conversion
     WHERE company_id = $1 AND branch_id = $2 AND proposal_id = $3 AND line_number = $4`, scope,
  );
  if (rowCount) fail(409, 'Esta linha já tem uma ordem de produção vinculada.', 'REPLENISHMENT_ALREADY_CONVERTED');
  await requireCurrentSelection(client, actor, proposal);
  const { sku, quantity } = proposal.suggestion;
  return { proposal, input: { sku, quantity } };
}

export async function previewReplenishmentSuggestion(client, actor, id, payload) {
  const { scope, lineNumber } = parseProductionSuggestion(actor, id, payload);
  const { rows: [{ checkedAt }] } = await client.query('SELECT transaction_timestamp() AS "checkedAt"');
  const report = { schemaVersion: 1, proposalId: id.toLowerCase(), lineNumber, branchId: actor.branchId,
    checkedAt: checkedAt.toISOString() };
  try {
    const { proposal, input } = await readProductionSuggestion(client, actor, scope);
    const { billId, billRevision, components, routing } = await prepareProductionOrder(client, actor, input);
    const { rows: stockComponents } = await client.query(`
      SELECT component.sku, product.unit, part.quantity::text AS "quantityPerUnit",
        stock.sku IS NOT NULL AS "positionRecorded", COALESCE(stock.on_hand, 0)::text AS "onHand",
        COALESCE(stock.reserved, 0)::text AS reserved,
        (COALESCE(stock.on_hand, 0) - COALESCE(stock.reserved, 0))::text AS unreserved,
        GREATEST(0, component.required - COALESCE(stock.on_hand, 0) + COALESCE(stock.reserved, 0))::text AS shortfall
      FROM unnest($3::text[], $4::bigint[]) WITH ORDINALITY AS component(sku, required, position)
      JOIN erp_bill_of_materials_component part ON part.company_id = $1 AND part.bill_id = $5 AND part.sku = component.sku
      JOIN erp_product product ON product.company_id = part.company_id AND product.sku = component.sku
      LEFT JOIN erp_stock_position stock ON stock.company_id = $1 AND stock.branch_id = $2 AND stock.sku = component.sku
      ORDER BY component.position`, [actor.companyId, actor.branchId, components.map(row => row.sku), components.map(row => row.quantity), billId]);
    return { ...report, proposalReference: proposal.reference,
      schedule: { dueDate: proposal.suggestion.dueDate ?? null, releaseDate: proposal.suggestion.releaseDate ?? null },
      ready: true, blocker: null, stock: {
      branchId: actor.branchId, scope: 'BRANCH_AGGREGATE', components: stockComponents,
      summary: {
        covered: stockComponents.filter(component => component.shortfall === '0').length,
        shortWithPosition: stockComponents.filter(component => component.positionRecorded && component.shortfall !== '0').length,
        withoutPosition: stockComponents.filter(component => !component.positionRecorded).length,
      },
    }, draft: {
      ...input, billId, billRevision, components,
      routing: routing ? { id: routing.id, revision: routing.revision, stepCount: routing.steps.length } : null,
    } };
  } catch (error) {
    if (error.statusCode !== 409 && error.statusCode !== 422) throw error;
    return { ...report, ready: false, blocker: { code: error.code, message: error.message }, draft: null };
  }
}

export async function convertReplenishmentSuggestion(client, actor, id, payload) {
  const { scope, reason } = parseProductionSuggestion(actor, id, payload);
  const { proposal, input } = await readProductionSuggestion(client, actor, scope, { lock: true });
  const order = await createProductionOrder(client, actor, input);
  const { rows: [conversion] } = await client.query(
    `INSERT INTO erp_replenishment_production_conversion
       (company_id, branch_id, proposal_id, line_number, production_order_id, created_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${conversionColumns}`,
    [...scope, order.id, actor.id, reason],
  );
  await recordConversionRevision(client, proposal, scope);
  return { conversion, order };
}

async function recordConversionRevision(client, proposal, scope) {
  if (!proposal.plan.selection?.replay) return;
  // Advance the row version so a concurrent replacement cannot miss this conversion in its snapshot.
  await client.query(`UPDATE erp_replenishment_proposal SET conversion_revision = conversion_revision + 1
    WHERE company_id = $1 AND branch_id = $2 AND id = $3`, scope.slice(0, 3));
}

export async function listReplenishmentPurchaseProposals(db, actor, {
  sku, conversionStatus, dueFrom, dueTo, convertedFrom, convertedTo, cursor, limit, asOf,
} = {}) {
  authorize(actor, ['requester']);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_REPLENISHMENT_PURCHASE_CUTOFF');
  }
  const selectedSku = sku === undefined ? undefined : requiredText(sku, 'o SKU sugerido', 120);
  if (conversionStatus !== undefined && !['PENDING', 'CONVERTED'].includes(conversionStatus)) {
    fail(400, 'Informe uma situação válida para a conversão da sugestão.', 'INVALID_REPLENISHMENT_PURCHASE_CONVERSION_STATUS');
  }
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo))
      || (dueFrom && dueTo && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo válido de datas de necessidade.', 'INVALID_REPLENISHMENT_PURCHASE_DUE_RANGE');
  }
  if ((convertedFrom !== undefined && !isBusinessDate(convertedFrom)) || (convertedTo !== undefined && !isBusinessDate(convertedTo))
      || (convertedFrom && convertedTo && convertedFrom > convertedTo)) {
    fail(400, 'Informe um intervalo válido de conversão em UTC.', 'INVALID_REPLENISHMENT_PURCHASE_CONVERSION_WINDOW');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as sugestões de compra.', 'INVALID_REPLENISHMENT_CURSOR');
  }
  const size = limit === undefined ? 100 : typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite de 1 a 100 propostas.', 'INVALID_REPLENISHMENT_LIMIT');
  }
  const anchor = cursor?.toLowerCase();
  const paged = cursor !== undefined || limit !== undefined || asOf !== undefined || convertedFrom !== undefined || convertedTo !== undefined;
  const { rows } = await db.query(
    `WITH boundary AS (
       SELECT (($10::date + 1)::timestamp AT TIME ZONE 'UTC') AS end_at
     ), anchor AS (
       SELECT id, reviewed_at FROM erp_replenishment_proposal
       CROSS JOIN boundary
       WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED' AND id = $7::uuid
         AND (end_at IS NULL OR reviewed_at < end_at)
     ), matching AS (
     SELECT proposal.id, proposal.reference, proposal.reviewed_at, selected.lines, selected."purchaseConversions"
     FROM erp_replenishment_proposal proposal
     CROSS JOIN boundary
     LEFT JOIN erp_replenishment_proposal replacement ON boundary.end_at IS NOT NULL
       AND replacement.company_id = proposal.company_id AND replacement.branch_id = proposal.branch_id
       AND replacement.id = proposal.replacement_proposal_id
     CROSS JOIN LATERAL (
       SELECT array_agg(jsonb_build_object('lineNumber', line.number, 'sku', line.item->'sku',
           'quantity', line.item->'quantity', 'dueDate', line.item->'dueDate', 'releaseDate', line.item->'releaseDate')
           ORDER BY line.number) AS lines,
         coalesce(array_agg(jsonb_build_object('lineNumber', conversion.line_number, 'purchaseId', conversion.purchase_id,
           'createdBy', conversion.created_by, 'createdAt', conversion.created_at, 'reason', conversion.reason)
           ORDER BY line.number) FILTER (WHERE conversion.purchase_id IS NOT NULL), '{}') AS "purchaseConversions"
       FROM jsonb_array_elements(proposal.plan->'suggestions') WITH ORDINALITY AS line(item, number)
       LEFT JOIN erp_replenishment_purchase_conversion conversion ON conversion.company_id = proposal.company_id
         AND conversion.branch_id = proposal.branch_id AND conversion.proposal_id = proposal.id AND conversion.line_number = line.number
         AND (boundary.end_at IS NULL OR conversion.created_at < boundary.end_at)
       WHERE line.item->>'action' = 'PURCHASE' AND ($3::text IS NULL OR line.item->>'sku' = $3)
         AND ($4::boolean IS NULL OR (conversion.purchase_id IS NOT NULL) = $4)
         AND ($5::text IS NULL OR line.item->>'dueDate' >= $5)
         AND ($6::text IS NULL OR line.item->>'dueDate' <= $6)
         AND ($11::date IS NULL OR conversion.created_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
         AND ($12::date IS NULL OR conversion.created_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
     ) selected
     WHERE proposal.company_id = $1 AND proposal.branch_id = $2 AND proposal.status = 'APPROVED'
       AND (boundary.end_at IS NULL OR proposal.reviewed_at < boundary.end_at)
       AND (proposal.replacement_proposal_id IS NULL OR replacement.created_at >= boundary.end_at)
       AND (proposal.plan->'suggestions') @> '[{"action":"PURCHASE"}]'::jsonb
       AND selected.lines IS NOT NULL
     ), page AS (
       SELECT * FROM matching WHERE $7::uuid IS NULL OR (reviewed_at, id) < (SELECT reviewed_at, id FROM anchor)
       ORDER BY reviewed_at DESC, id DESC LIMIT $8
     )
     SELECT page.id, page.reference, page.lines, page."purchaseConversions", totals.total,
       ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
     FROM (SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM matching) END AS total) totals
     LEFT JOIN page ON true ORDER BY page.reviewed_at DESC, page.id DESC`,
    [actor.companyId, actor.branchId, selectedSku ?? null, conversionStatus === undefined ? null : conversionStatus === 'CONVERTED',
      dueFrom ?? null, dueTo ?? null, anchor ?? null, size + 1, paged, asOf ?? null, convertedFrom ?? null, convertedTo ?? null],
  );
  const [{ total, cursorFound }] = rows;
  if (!cursorFound) fail(400, 'Informe um cursor aprovado da filial consultada.', 'INVALID_REPLENISHMENT_CURSOR');
  const matches = rows.filter(row => row.id !== null);
  const proposals = matches.slice(0, size).map(({ id, reference, lines, purchaseConversions }) => ({ id, reference, lines, purchaseConversions }));
  const truncated = matches.length > size;
  const filters = Object.fromEntries(Object.entries({ sku: selectedSku, conversionStatus, dueFrom, dueTo, convertedFrom, convertedTo, asOf,
    cursor: anchor, limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined));
  return { proposals, truncated, ...(paged ? { total, nextCursor: truncated ? proposals.at(-1).id : null } : {}),
    ...(Object.keys(filters).length ? { filters } : {}) };
}

export async function exportReplenishmentPurchaseProposals(db, actor, selection) {
  const registry = await listReplenishmentPurchaseProposals(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

function parsePurchaseSuggestion(actor, id, payload) {
  authorize(actor, ['requester']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  const { lineNumber, supplierId, unitPriceMinor, currency = 'BRL' } = payload;
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > 2_147_483_647 ||
      typeof supplierId !== 'string' || !uuid.test(supplierId) || !Number.isSafeInteger(unitPriceMinor) || unitPriceMinor <= 0 ||
      typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
      Object.keys(payload).some(key => !['lineNumber', 'supplierId', 'unitPriceMinor', 'currency', 'reason'].includes(key))) {
    invalid('Informe a linha aprovada, o fornecedor cadastrado e o preço unitário em unidades monetárias mínimas.');
  }
  const reason = requiredText(payload.reason, 'a justificativa da conversão', 400);
  const scope = [actor.companyId, actor.branchId, id, lineNumber];
  return { scope, lineNumber, supplierId, unitPriceMinor, currency, reason };
}

async function readPurchaseSuggestion(client, actor, { scope, supplierId, unitPriceMinor, currency }, { lock = false } = {}) {
  const { rows: [proposal] } = await client.query(
    `SELECT id, status, scenario, plan, replacement_proposal_id, plan->'suggestions'->($4::integer - 1) AS suggestion FROM erp_replenishment_proposal
     WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, scope,
  );
  if (!proposal) fail(404, 'Proposta de reposição não localizada.', 'REPLENISHMENT_NOT_FOUND');
  ensureNotReplaced(proposal);
  if (proposal.status !== 'APPROVED') fail(409, 'A compra exige uma proposta aprovada.', 'REPLENISHMENT_NOT_APPROVED');
  if (!proposal.suggestion || proposal.suggestion.action !== 'PURCHASE') {
    fail(422, 'Selecione uma linha aprovada com sugestão de compra.', 'REPLENISHMENT_NOT_PURCHASE');
  }
  const { rowCount } = await client.query(
    `SELECT 1 FROM erp_replenishment_purchase_conversion
     WHERE company_id = $1 AND branch_id = $2 AND proposal_id = $3 AND line_number = $4`, scope,
  );
  if (rowCount) fail(409, 'Esta linha já tem uma requisição de compra vinculada.', 'REPLENISHMENT_ALREADY_CONVERTED');
  const { sku, quantity } = proposal.suggestion;
  const product = await client.query(
    `SELECT 1 FROM erp_product WHERE company_id = $1 AND sku = $2 AND active${lock ? ' FOR SHARE' : ''}`, [actor.companyId, sku],
  );
  if (!product.rowCount) fail(409, 'O produto da sugestão deve estar ativo no cadastro.', 'REPLENISHMENT_PRODUCT_UNAVAILABLE');
  // Only this internal read evaluates current planning data. Creation and audit keep the requester.
  await requireCurrentSelection(client, {
    id: actor.id, companyId: actor.companyId, branchId: actor.branchId, role: 'manufacturing_planner',
  }, proposal);
  return { proposal, input: { supplierId, currency, items: [{ sku, quantity, unitPriceMinor }] } };
}

export async function previewPurchaseSuggestion(client, actor, id, payload) {
  const request = parsePurchaseSuggestion(actor, id, payload);
  const report = { schemaVersion: 1, proposalId: id.toLowerCase(), lineNumber: request.lineNumber };
  try {
    const { input } = await readPurchaseSuggestion(client, actor, request);
    const supplier = await findActiveSupplier(client, actor, input.supplierId);
    const purchase = applyPurchaseAction(null, 'create', { ...input, id: 'preview', supplier: supplier.name }, actor);
    return { ...report, ready: true, blocker: null, draft: {
      supplierId: supplier.id, supplier: supplier.name, currency: purchase.currency,
      items: purchase.items.map(({ sku, quantity, unitPriceMinor, totalMinor }) =>
        ({ sku, quantity, unitPriceMinor: String(unitPriceMinor), totalMinor: String(totalMinor) })),
      totalMinor: String(purchase.totalMinor),
    } };
  } catch (error) {
    if (error.statusCode !== 409 && error.statusCode !== 422) throw error;
    return { ...report, ready: false, blocker: { code: error.code, message: error.message }, draft: null };
  }
}

export async function convertPurchaseSuggestion(client, actor, id, payload, createDraft) {
  const request = parsePurchaseSuggestion(actor, id, payload);
  const { scope, reason } = request;
  const { proposal, input } = await readPurchaseSuggestion(client, actor, request, { lock: true });
  const purchase = await createDraft(client, actor, input);
  const { rows: [conversion] } = await client.query(
    `INSERT INTO erp_replenishment_purchase_conversion
       (company_id, branch_id, proposal_id, line_number, purchase_id, created_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${purchaseConversionColumns}`,
    [...scope, purchase.id, actor.id, reason],
  );
  await recordConversionRevision(client, proposal, scope);
  return { conversion, purchase };
}
