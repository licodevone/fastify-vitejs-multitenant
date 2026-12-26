import { listActiveBillsOfMaterials } from '../manufacturing/index.mjs';
import { fail } from '../platform/errors.mjs';
import { listStock } from '../platform/stock.mjs';
import { planMaterialRequirements } from './index.mjs';
import { resolveMaterialPolicies } from './policies.mjs';

const comparisonObjectives = new Map([
  ['FEWEST_LATE_SUGGESTIONS', 'lateSuggestions'],
  ['FEWEST_PURCHASE_SUGGESTIONS', 'purchaseSuggestions'],
]);

function authorize(actor) {
  if (!['manufacturing_planner', 'manufacturing_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem permissão para calcular necessidades de materiais.', 'PLANNING_ACCESS_DENIED');
  }
}

async function loadMaterialInputs(client, actor, scenario) {
  const { asOf, demands, policies, scheduledReceipts } = scenario;
  const combined = [demands, policies, scheduledReceipts].flatMap(group => Array.isArray(group) ? group : []);
  if (combined.length > 1000) fail(400, 'O cenário aceita até 1.000 linhas de entrada.', 'PLANNING_INPUT_LIMIT');
  const requested = [...new Set(combined.filter(row => typeof row?.sku === 'string').map(row => row.sku.trim()))];
  const active = new Map((await listActiveBillsOfMaterials(client, actor)).map(bill => [bill.sku, bill]));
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
  return { asOf, boms, demands, scheduledReceipts, stock, skus: [...relevant] };
}

export async function calculateMaterialPlan(client, actor, scenario) {
  authorize(actor);
  const { skus, ...inputs } = await loadMaterialInputs(client, actor, scenario);
  const resolved = await resolveMaterialPolicies(client, actor, { asOf: inputs.asOf, skus, policies: scenario.policies });
  const plan = planMaterialRequirements({ ...inputs, policies: resolved.policies });
  return { ...plan, policyVersions: resolved.policyVersions };
}

function displayPolicy({ sku, safetyStock, leadTimeDays }) {
  return { sku: sku.trim(), safetyStock: safetyStock ?? 0, leadTimeDays: leadTimeDays ?? 0 };
}

function datedRows(rows) {
  return rows.map(({ sku, quantity, dueDate, reference }) => ({
    sku: sku.trim(), quantity, dueDate, ...(reference === undefined ? {} : { reference: reference.trim() }),
  }));
}

export async function compareMaterialPlans(client, actor, scenario) {
  authorize(actor);
  const { objective, alternativePolicies } = scenario;
  const metric = comparisonObjectives.get(objective);
  if (!metric || !Array.isArray(alternativePolicies) || alternativePolicies.length < 1 || alternativePolicies.length > 1000) {
    fail(400, 'Informe um objetivo de comparação e de uma a 1.000 políticas alternativas.', 'INVALID_MATERIAL_COMPARISON');
  }
  const alternatives = new Map();
  for (const row of alternativePolicies) {
    const sku = typeof row?.sku === 'string' ? row.sku.trim() : '';
    if (!sku || sku.length > 120 || alternatives.has(sku)) {
      fail(400, 'Informe SKUs válidos e distintos nas políticas alternativas.', 'INVALID_MATERIAL_COMPARISON');
    }
    alternatives.set(sku, displayPolicy(row));
  }

  const { skus, ...inputs } = await loadMaterialInputs(client, actor, scenario);
  const relevant = new Set(skus);
  if ([...alternatives.keys()].some(sku => !relevant.has(sku))) {
    fail(400, 'As políticas alternativas devem usar SKUs do cenário base.', 'INVALID_MATERIAL_COMPARISON');
  }
  const resolved = await resolveMaterialPolicies(client, actor, { asOf: inputs.asOf, skus, policies: scenario.policies });

  function summarize(policies, policyVersions) {
    const { suggestions } = planMaterialRequirements({ ...inputs, policies });
    const purchaseSuggestions = suggestions.filter(row => row.action === 'PURCHASE').length;
    return { policies: policies.map(displayPolicy), policyVersions, suggestions, metrics: {
      suggestions: suggestions.length, lateSuggestions: suggestions.filter(row => row.late).length,
      purchaseSuggestions, manufactureSuggestions: suggestions.length - purchaseSuggestions,
    } };
  }

  const base = summarize(resolved.policies, resolved.policyVersions);
  const alternative = summarize(
    [...base.policies.filter(row => !alternatives.has(row.sku)), ...alternatives.values()],
    resolved.policyVersions.filter(row => !alternatives.has(row.sku)),
  );
  const scoreDifference = base.metrics[metric] - alternative.metrics[metric];
  return {
    schemaVersion: 1, asOf: inputs.asOf, objective,
    scenario: {
      demands: datedRows(inputs.demands), scheduledReceipts: datedRows(inputs.scheduledReceipts ?? []),
      stock: inputs.stock, boms: inputs.boms,
    },
    base, alternative, preferred: scoreDifference === 0 ? 'TIE' : scoreDifference < 0 ? 'BASE' : 'ALTERNATIVE',
  };
}

export async function exportMaterialPlan(client, actor, input) {
  const plan = await calculateMaterialPlan(client, actor, input);
  const { asOf, demands, policies = [], scheduledReceipts = [] } = input;
  return {
    schemaVersion: 1,
    scenario: {
      asOf,
      demands: datedRows(demands),
      policies: policies.map(displayPolicy),
      scheduledReceipts: datedRows(scheduledReceipts),
    },
    plan,
  };
}
