import { listActiveBillsOfMaterials } from '../manufacturing/index.mjs';
import { fail } from '../platform/errors.mjs';
import { listStock } from '../platform/stock.mjs';
import { planMaterialRequirements } from './index.mjs';
import { resolveMaterialPolicies } from './policies.mjs';

export async function calculateMaterialPlan(client, actor, scenario) {
  if (!['manufacturing_planner', 'manufacturing_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem permissão para calcular necessidades de materiais.', 'PLANNING_ACCESS_DENIED');
  }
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
  const resolved = await resolveMaterialPolicies(client, actor, { asOf, skus: [...relevant], policies });
  const plan = planMaterialRequirements({ asOf, demands, stock, boms, policies: resolved.policies, scheduledReceipts });
  return { ...plan, policyVersions: resolved.policyVersions };
}

export async function exportMaterialPlan(client, actor, input) {
  const plan = await calculateMaterialPlan(client, actor, input);
  const { asOf, demands, policies = [], scheduledReceipts = [] } = input;
  const datedRows = rows => rows.map(({ sku, quantity, dueDate, reference }) => ({
    sku: sku.trim(), quantity, dueDate, ...(reference === undefined ? {} : { reference: reference.trim() }),
  }));
  return {
    schemaVersion: 1,
    scenario: {
      asOf,
      demands: datedRows(demands),
      policies: policies.map(({ sku, safetyStock, leadTimeDays }) => ({
        sku: sku.trim(), safetyStock: safetyStock ?? 0, leadTimeDays: leadTimeDays ?? 0,
      })),
      scheduledReceipts: datedRows(scheduledReceipts),
    },
    plan,
  };
}
