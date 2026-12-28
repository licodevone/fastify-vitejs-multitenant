import { listActiveBillsOfMaterials } from '../manufacturing/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { listStock } from '../platform/stock.mjs';
import { planMaterialRequirements } from './index.mjs';
import { resolveMaterialPolicies } from './policies.mjs';

const comparisonObjectives = new Map([
  ['FEWEST_LATE_SUGGESTIONS', 'lateSuggestions'],
  ['FEWEST_PURCHASE_SUGGESTIONS', 'purchaseSuggestions'],
]);
const maxPolicyCandidates = 8;
const maxPoliciesPerCandidate = 8;
const materialReceiptPageSize = 100;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function authorize(actor) {
  if (!['manufacturing_planner', 'manufacturing_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem permissão para calcular necessidades de materiais.', 'PLANNING_ACCESS_DENIED');
  }
}

function summarizePurchaseCoverage(demand, receipts) {
  const uncovered = BigInt(demand) - receipts;
  return {
    uncoveredQuantity: String(uncovered > 0n ? uncovered : 0n),
    status: uncovered <= 0n ? 'COVERED' : receipts > 0n ? 'PARTIAL' : 'NO_PURCHASE_RECEIPTS',
  };
}

export async function listMaterialPurchaseReceipts(db, actor, {
  sku, asOf, through, window, demandQuantity, timeline, requiredBy, limit, cursor, supplierId, supplierBreakdown,
} = {}) {
  authorize(actor);
  const itemSku = typeof sku === 'string' ? sku.trim() : '';
  if (!itemSku || itemSku.length > 120 || itemSku.includes('\0') || !isBusinessDate(asOf)
      || !isBusinessDate(through) || asOf > through
      || (window !== undefined && !['IN_HORIZON', 'OVERDUE', 'UNDATED'].includes(window))) {
    fail(400, 'Informe o SKU, as datas do horizonte e uma situação de entrega válida.', 'INVALID_MATERIAL_RECEIPT_FILTER');
  }
  const demand = Number.isSafeInteger(demandQuantity) ? String(demandQuantity) : demandQuantity;
  if (demand !== undefined && (typeof demand !== 'string' || !/^[1-9][0-9]{0,29}$/.test(demand) || demand.trim() !== demand)) {
    fail(400, 'Informe uma quantidade de demanda inteira e positiva.', 'INVALID_MATERIAL_RECEIPT_DEMAND');
  }
  if (timeline !== undefined && (timeline !== '1' || demand === undefined)) {
    fail(400, 'Use timeline=1 com uma quantidade de demanda para consultar a cobertura por data.', 'INVALID_MATERIAL_RECEIPT_TIMELINE');
  }
  if (requiredBy !== undefined && (demand === undefined || !isBusinessDate(requiredBy) || requiredBy < asOf || requiredBy > through)) {
    fail(400, 'Informe a quantidade de demanda e uma data de necessidade dentro do horizonte.', 'INVALID_MATERIAL_RECEIPT_REQUIRED_BY');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit)
    : limit === undefined ? materialReceiptPageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > materialReceiptPageSize) {
    fail(400, 'Informe um limite de 1 a 100 pedidos.', 'INVALID_MATERIAL_RECEIPT_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para os recebimentos pendentes.', 'INVALID_MATERIAL_RECEIPT_CURSOR');
  }
  if (supplierId !== undefined && (typeof supplierId !== 'string' || supplierId.length !== 36 || !uuid.test(supplierId))) {
    fail(400, 'Informe o identificador do fornecedor vinculado.', 'INVALID_MATERIAL_RECEIPT_SUPPLIER');
  }
  if (supplierBreakdown !== undefined && supplierBreakdown !== '1') {
    fail(400, 'Use supplierBreakdown=1 para agrupar os recebimentos por fornecedor.', 'INVALID_MATERIAL_RECEIPT_SUPPLIER_BREAKDOWN');
  }
  const anchorId = cursor?.toLowerCase();
  const linkedSupplierId = supplierId?.toLowerCase();
  const { rows: [report] } = await db.query(`
    WITH pending AS (
      SELECT purchase.id AS "purchaseId", (purchase.snapshot->>'revision')::integer AS "purchaseRevision",
        purchase.snapshot->>'deliveryDueDate' AS "dueDate",
        purchase.snapshot->'supplierPartner'->>'id' AS "supplierId",
        purchase.snapshot->>'supplier' AS "supplierName", purchase.updated_at,
        (line->>'quantity')::numeric AS ordered,
        coalesce(received.quantity, 0) AS received
      FROM erp_purchase purchase
      CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'items') line
      CROSS JOIN LATERAL (
        SELECT sum((entry->>'quantity')::numeric) AS quantity
        FROM jsonb_array_elements(purchase.snapshot->'receipts') receipt
        CROSS JOIN LATERAL jsonb_array_elements(receipt->'items') entry
        WHERE receipt->>'status' = 'RECORDED' AND entry->>'sku' = $3
      ) received
      WHERE purchase.company_id = $1 AND purchase.branch_id = $2
        AND purchase.snapshot->>'status' IN ('APPROVED', 'PARTIALLY_RECEIVED')
        AND line->>'sku' = $3
        AND (purchase.snapshot->>'deliveryDueDate' IS NULL OR purchase.snapshot->>'deliveryDueDate' <= $5)
        AND ($13::text IS NULL OR purchase.snapshot->'supplierPartner'->>'id' = $13)
    ), classified AS (
      SELECT *, ordered - received AS remaining,
        CASE WHEN "dueDate" IS NULL THEN 'UNDATED' WHEN "dueDate" < $4 THEN 'OVERDUE' ELSE 'IN_HORIZON' END AS status
      FROM pending WHERE ordered > received
    ), totals AS (
      SELECT status, count(*)::text AS "orderCount", sum(remaining)::text AS "remainingQuantity"
      FROM classified GROUP BY status
    ), supplier_totals AS (
      SELECT "supplierId", count(*)::text AS "orderCount",
        coalesce(sum(remaining) FILTER (WHERE status = 'IN_HORIZON'), 0) AS "inHorizon",
        coalesce(sum(remaining) FILTER (WHERE status = 'OVERDUE'), 0)::text AS "overdueQuantity",
        coalesce(sum(remaining) FILTER (WHERE status = 'UNDATED'), 0)::text AS "undatedQuantity"
      FROM classified WHERE $14::boolean GROUP BY "supplierId"
    ), supplier_names AS (
      SELECT DISTINCT ON ("supplierId") "supplierId", "supplierName"
      FROM classified WHERE $14::boolean AND "supplierId" IS NOT NULL
      ORDER BY "supplierId", updated_at DESC, "purchaseId"
    ), supplier_page AS (
      SELECT supplier_totals."supplierId", supplier_names."supplierName", "orderCount",
        "inHorizon"::text AS "inHorizonQuantity", "overdueQuantity", "undatedQuantity", "inHorizon"
      FROM supplier_totals LEFT JOIN supplier_names USING ("supplierId")
      ORDER BY "inHorizon" DESC, supplier_totals."supplierId" NULLS LAST LIMIT 100
    ), daily_receipts AS (
      SELECT "dueDate", sum(remaining) AS quantity
      FROM classified WHERE status = 'IN_HORIZON' AND $7::numeric IS NOT NULL
      GROUP BY "dueDate"
    ), cumulative_receipts AS (
      SELECT "dueDate", quantity, sum(quantity) OVER (ORDER BY "dueDate" ROWS UNBOUNDED PRECEDING) AS cumulative
      FROM daily_receipts
    ), coverage_date AS (
      SELECT "dueDate" AS date, (cumulative - quantity)::text AS "quantityBeforeDate", cumulative::text AS "quantityThroughDate"
      FROM cumulative_receipts WHERE cumulative >= $7::numeric
      ORDER BY "dueDate" LIMIT 1
    ), timeline_page AS (
      SELECT "dueDate" AS date, quantity::text AS "expectedQuantity", cumulative::text AS "cumulativeQuantity",
        greatest($7::numeric - cumulative, 0)::text AS "uncoveredQuantity"
      FROM cumulative_receipts WHERE $8::boolean ORDER BY "dueDate" LIMIT 100
    ), matching AS (
      SELECT * FROM classified WHERE $6::text IS NULL OR status = $6
    ), anchor AS (
      SELECT "dueDate", "purchaseId" FROM matching WHERE "purchaseId" = $10::uuid
    ), page AS (
      SELECT "purchaseId", "purchaseRevision", "dueDate", status, ordered::text AS "orderedQuantity",
        received::text AS "receivedQuantity", remaining::text AS "remainingQuantity"
      FROM matching
      WHERE $10::uuid IS NULL OR ("dueDate" IS NULL, coalesce("dueDate", ''), "purchaseId") > (
        SELECT "dueDate" IS NULL, coalesce("dueDate", ''), "purchaseId" FROM anchor
      )
      ORDER BY "dueDate" NULLS LAST, "purchaseId" LIMIT $11
    )
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(totals) ORDER BY status) FROM totals), '[]') AS summary,
      ($10::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $12::boolean THEN (SELECT count(*)::text FROM matching) END AS "filteredCount",
      (SELECT to_jsonb(coverage_date) FROM coverage_date) AS "coverageDate",
      CASE WHEN $9::text IS NOT NULL THEN (SELECT coalesce(sum(quantity), 0)::text
        FROM daily_receipts WHERE "dueDate" <= $9) END AS "requiredDateQuantity",
      CASE WHEN $8::boolean THEN (SELECT jsonb_build_object(
        'dateCount', count(*), 'truncated', count(*) > 100,
        'dates', coalesce((SELECT jsonb_agg(to_jsonb(timeline_page) ORDER BY date) FROM timeline_page), '[]')
      ) FROM cumulative_receipts) END AS "coverageTimeline",
      CASE WHEN $14::boolean THEN (SELECT jsonb_build_object(
        'supplierCount', count(*), 'truncated', count(*) > 100,
        'suppliers', coalesce((SELECT jsonb_agg(to_jsonb(supplier_page) - 'inHorizon'
          ORDER BY "inHorizon" DESC, "supplierId" NULLS LAST) FROM supplier_page), '[]')
      ) FROM supplier_totals) END AS "supplierBreakdown",
      coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY "dueDate" NULLS LAST, "purchaseId") FROM page), '[]') AS orders`,
  [actor.companyId, actor.branchId, itemSku, asOf, through, window ?? null, demand ?? null, timeline === '1', requiredBy ?? null,
    anchorId ?? null, size + 1, paged, linkedSupplierId ?? null, supplierBreakdown === '1']);
  if (!report.cursorFound) {
    fail(400, 'Use um cursor do recorte de recebimentos consultado.', 'INVALID_MATERIAL_RECEIPT_CURSOR');
  }
  const orders = report.orders.slice(0, size);
  const truncated = report.orders.length > size;
  let coverage;
  let coverageByRequiredDate;
  if (demand !== undefined) {
    const inHorizon = BigInt(report.summary.find(row => row.status === 'IN_HORIZON')?.remainingQuantity ?? '0');
    coverage = { demandQuantity: demand, inHorizonQuantity: String(inHorizon), ...summarizePurchaseCoverage(demand, inHorizon) };
    if (requiredBy !== undefined) {
      const byRequiredDate = BigInt(report.requiredDateQuantity);
      coverageByRequiredDate = { requiredBy, quantityThroughDate: String(byRequiredDate),
        quantityAfterDate: String(inHorizon - byRequiredDate), ...summarizePurchaseCoverage(demand, byRequiredDate) };
    }
  }
  return { sku: itemSku, asOf, through, ...(window === undefined ? {} : { window }),
    ...(linkedSupplierId && { supplierId: linkedSupplierId }),
    summary: report.summary, orders, truncated, ...(paged ? { filteredCount: report.filteredCount,
      nextCursor: truncated ? orders.at(-1).purchaseId : null } : {}),
    ...(coverage && { coverage, coverageDate: report.coverageDate }),
    ...(coverageByRequiredDate && { coverageByRequiredDate }),
    ...(timeline === '1' ? { coverageTimeline: report.coverageTimeline } : {}),
    ...(supplierBreakdown === '1' ? { supplierBreakdown: report.supplierBreakdown } : {}) };
}

async function loadMaterialInputs(client, actor, scenario, bomAsOf) {
  const { asOf, demands, policies, scheduledReceipts } = scenario;
  const combined = [demands, policies, scheduledReceipts].flatMap(group => Array.isArray(group) ? group : []);
  if (combined.length > 1000) fail(400, 'O cenário aceita até 1.000 linhas de entrada.', 'PLANNING_INPUT_LIMIT');
  const requested = [...new Set(combined.filter(row => typeof row?.sku === 'string').map(row => row.sku.trim()))];
  const active = new Map((await listActiveBillsOfMaterials(client, actor, { asOf: bomAsOf })).map(bill => [bill.sku, bill]));
  const relevant = new Set(requested);
  const boms = [];
  // Iteration also covers components inserted into the set during the walk.
  for (const sku of relevant) {
    const bill = active.get(sku);
    if (!bill) continue;
    boms.push({ sku, components: bill.components, outputQuantity: 1 });
    for (const component of bill.components) relevant.add(component.sku);
  }
  const registered = await client.query('SELECT sku FROM erp_product WHERE company_id = $1 AND active AND sku = ANY($2::text[])',
    [actor.companyId, [...relevant]]);
  if (registered.rowCount !== relevant.size) {
    fail(400, 'A demanda e os componentes vinculados devem estar ativos no cadastro da empresa.', 'PLANNING_PRODUCT_UNAVAILABLE');
  }
  const stock = (await listStock(client, actor, { includeLotStock: true })).filter(position => relevant.has(position.sku))
    .map(({ sku, onHand, reserved, lotTracked = 0 }) => ({ sku, onHand: onHand - lotTracked, reserved }));
  const bomBasis = bomAsOf === undefined ? undefined : { asOf: bomAsOf,
    revisions: boms.map(({ sku }) => ({ sku, id: active.get(sku).id, revision: active.get(sku).revision })) };
  return { asOf, boms, demands, scheduledReceipts, stock, skus: [...relevant], bomBasis };
}

export async function calculateMaterialPlan(client, actor, scenario) {
  authorize(actor);
  const { skus, bomBasis, ...inputs } = await loadMaterialInputs(client, actor, scenario, scenario.bomAsOf);
  const resolved = await resolveMaterialPolicies(client, actor, { asOf: inputs.asOf, skus, policies: scenario.policies });
  const plan = planMaterialRequirements({ ...inputs, policies: resolved.policies });
  return { ...plan, policyVersions: resolved.policyVersions, ...(bomBasis === undefined ? {} : { bomBasis }) };
}

function displayPolicy({ sku, safetyStock, leadTimeDays }) {
  return { sku: sku.trim(), safetyStock: safetyStock ?? 0, leadTimeDays: leadTimeDays ?? 0 };
}

function datedRows(rows) {
  return rows.map(({ sku, quantity, dueDate, reference }) => ({
    sku: sku.trim(), quantity, dueDate, ...(reference === undefined ? {} : { reference: reference.trim() }),
  }));
}

function readAlternativePolicies(alternativePolicies, errorCode) {
  const alternatives = new Map();
  for (const row of alternativePolicies) {
    const sku = typeof row?.sku === 'string' ? row.sku.trim() : '';
    if (!sku || sku.length > 120 || alternatives.has(sku)) {
      fail(400, 'Informe SKUs válidos e distintos nas políticas alternativas.', errorCode);
    }
    alternatives.set(sku, displayPolicy(row));
  }
  return alternatives;
}

async function loadMaterialComparison(client, actor, scenario, candidates, errorCode) {
  const { skus, ...inputs } = await loadMaterialInputs(client, actor, scenario, scenario.bomAsOf);
  const relevant = new Set(skus);
  if (candidates.some(policies => [...policies.keys()].some(sku => !relevant.has(sku)))) {
    fail(400, 'As políticas alternativas devem usar SKUs do cenário base.', errorCode);
  }
  const resolved = await resolveMaterialPolicies(client, actor, { asOf: inputs.asOf, skus, policies: scenario.policies });
  return { inputs, resolved };
}

function summarizePlan(inputs, { policies, policyVersions }) {
  const { suggestions } = planMaterialRequirements({ ...inputs, policies });
  const purchaseSuggestions = suggestions.filter(row => row.action === 'PURCHASE').length;
  return { policies: policies.map(displayPolicy), policyVersions, suggestions, metrics: {
    suggestions: suggestions.length, lateSuggestions: suggestions.filter(row => row.late).length,
    purchaseSuggestions, manufactureSuggestions: suggestions.length - purchaseSuggestions,
  } };
}

function applyAlternativePolicies(base, alternatives) {
  return {
    policies: [...base.policies.filter(row => !alternatives.has(row.sku)), ...alternatives.values()],
    policyVersions: base.policyVersions.filter(row => !alternatives.has(row.sku)),
  };
}

function comparisonScenario(inputs) {
  return {
    demands: datedRows(inputs.demands), scheduledReceipts: datedRows(inputs.scheduledReceipts ?? []),
    stock: inputs.stock, boms: inputs.boms,
    ...(inputs.bomBasis === undefined ? {} : { bomBasis: inputs.bomBasis }),
  };
}

function isSuggestionLimit(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 50_000;
}

export async function compareMaterialPlans(client, actor, scenario) {
  authorize(actor);
  const { objective, alternativePolicies } = scenario;
  const metric = comparisonObjectives.get(objective);
  const errorCode = 'INVALID_MATERIAL_COMPARISON';
  if (!metric || !Array.isArray(alternativePolicies) || alternativePolicies.length < 1 || alternativePolicies.length > 1000) {
    fail(400, 'Informe um objetivo de comparação e de uma a 1.000 políticas alternativas.', errorCode);
  }
  const alternatives = readAlternativePolicies(alternativePolicies, errorCode);
  const { inputs, resolved } = await loadMaterialComparison(client, actor, scenario, [alternatives], errorCode);
  const base = summarizePlan(inputs, resolved);
  const alternative = summarizePlan(inputs, applyAlternativePolicies(base, alternatives));
  const scoreDifference = base.metrics[metric] - alternative.metrics[metric];
  return {
    schemaVersion: 1, asOf: inputs.asOf, objective, scenario: comparisonScenario(inputs),
    base, alternative, preferred: scoreDifference === 0 ? 'TIE' : scoreDifference < 0 ? 'BASE' : 'ALTERNATIVE',
  };
}

export async function selectMaterialPolicyCandidate(client, actor, scenario) {
  authorize(actor);
  const { objective, secondaryObjective, maxLateSuggestions, maxPurchaseSuggestions, candidates } = scenario;
  const metric = comparisonObjectives.get(objective);
  const errorCode = 'INVALID_MATERIAL_SELECTION';
  if (!metric || !isSuggestionLimit(maxLateSuggestions)
    || !Array.isArray(candidates) || candidates.length < 1 || candidates.length > maxPolicyCandidates) {
    fail(400, 'Informe o objetivo, o limite de atrasos entre 0 e 50.000 e de um a oito candidatos.', errorCode);
  }
  if (maxPurchaseSuggestions !== undefined && !isSuggestionLimit(maxPurchaseSuggestions)) {
    fail(400, 'Informe o limite de sugestões de compra entre 0 e 50.000.', errorCode);
  }
  const secondaryMetric = comparisonObjectives.get(secondaryObjective);
  if (secondaryObjective !== undefined && (!secondaryMetric || secondaryObjective === objective)) {
    fail(400, 'Informe um objetivo de desempate válido e diferente do objetivo principal.', errorCode);
  }

  const alternatives = new Map();
  for (const candidate of candidates) {
    const { id, policies } = candidate ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || id.toUpperCase() === 'BASE' || alternatives.has(id)
      || !Array.isArray(policies) || policies.length < 1 || policies.length > maxPoliciesPerCandidate) {
      fail(400, 'Informe identificadores únicos e de uma a oito políticas por candidato.', errorCode);
    }
    alternatives.set(id, readAlternativePolicies(policies, errorCode));
  }

  const { inputs, resolved } = await loadMaterialComparison(client, actor, scenario, [...alternatives.values()], errorCode);
  const candidateReports = [];
  function evaluate(id, planPolicies) {
    const { policies, policyVersions, metrics } = summarizePlan(inputs, planPolicies);
    const violations = [];
    if (metrics.lateSuggestions > maxLateSuggestions) violations.push('MAX_LATE_SUGGESTIONS_EXCEEDED');
    if (maxPurchaseSuggestions !== undefined && metrics.purchaseSuggestions > maxPurchaseSuggestions) {
      violations.push('MAX_PURCHASE_SUGGESTIONS_EXCEEDED');
    }
    candidateReports.push({ id, feasible: violations.length === 0, violations, policies, policyVersions, metrics });
  }

  evaluate('BASE', resolved);
  for (const [id, alternative] of alternatives) evaluate(id, applyAlternativePolicies(resolved, alternative));

  const feasible = candidateReports.filter(candidate => candidate.feasible);
  const bestScore = Math.min(...feasible.map(candidate => candidate.metrics[metric]));
  const primaryWinners = feasible.filter(candidate => candidate.metrics[metric] === bestScore);
  const bestSecondaryScore = secondaryMetric && Math.min(...primaryWinners.map(candidate => candidate.metrics[secondaryMetric]));
  const bestIds = primaryWinners.filter(candidate => !secondaryMetric || candidate.metrics[secondaryMetric] === bestSecondaryScore)
    .map(candidate => candidate.id);
  const selectedId = bestIds.length === 1 ? bestIds[0] : null;
  return {
    schemaVersion: 1, asOf: inputs.asOf, objective, maxLateSuggestions, scenario: comparisonScenario(inputs),
    ...(secondaryObjective === undefined ? {} : { secondaryObjective }),
    ...(maxPurchaseSuggestions === undefined ? {} : { maxPurchaseSuggestions }),
    status: selectedId ? 'SELECTED' : bestIds.length ? 'TIE' : 'INFEASIBLE',
    selectedId, bestIds, candidates: candidateReports,
  };
}

function readGridValues(values, field) {
  if (!Array.isArray(values) || values.length < 1 || values.length > maxPolicyCandidates
    || new Set(values).size !== values.length
    || [...values].some(value => !Number.isSafeInteger(value) || value < 0)) {
    fail(400, `Informe valores inteiros, distintos e não negativos para ${field}.`, 'INVALID_MATERIAL_CANDIDATE_GRID');
  }
  return [...values].sort((left, right) => left - right);
}

export async function generateMaterialPolicyCandidates(client, actor, scenario) {
  authorize(actor);
  const { grid, ...input } = scenario ?? {};
  const sku = typeof grid?.sku === 'string' ? grid.sku.trim() : '';
  if (!sku || sku.length > 120) {
    fail(400, 'Informe o SKU para gerar alternativas de política.', 'INVALID_MATERIAL_CANDIDATE_GRID');
  }
  const safetyStocks = readGridValues(grid.safetyStocks, 'o estoque de segurança');
  const leadTimeDays = readGridValues(grid.leadTimeDays, 'o prazo de reposição');
  if (safetyStocks.length * leadTimeDays.length > maxPolicyCandidates) {
    fail(400, 'Informe uma grade com até oito combinações de estoque de segurança e prazo.', 'INVALID_MATERIAL_CANDIDATE_GRID');
  }

  const combinations = safetyStocks.flatMap(safetyStock => leadTimeDays.map(days => ({ sku, safetyStock, leadTimeDays: days })));
  const generatedCandidates = combinations.map((policy, index) => ({ id: `G${index + 1}`, policies: [policy] }));
  const selected = await selectMaterialPolicyCandidate(client, actor, { ...input, candidates: generatedCandidates });
  return { ...selected, grid: { sku, safetyStocks, leadTimeDays }, generatedCandidates };
}

export async function exportMaterialPlan(client, actor, input) {
  const plan = await calculateMaterialPlan(client, actor, input);
  const { asOf, bomAsOf, demands, policies = [], scheduledReceipts = [] } = input;
  return {
    schemaVersion: 1,
    scenario: {
      asOf,
      ...(bomAsOf === undefined ? {} : { bomAsOf }),
      demands: datedRows(demands),
      policies: policies.map(displayPolicy),
      scheduledReceipts: datedRows(scheduledReceipts),
    },
    plan,
  };
}
