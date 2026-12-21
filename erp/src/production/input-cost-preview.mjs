import { fail } from '../platform/errors.mjs';

const readRoles = ['manufacturing_planner', 'manufacturing_manager', 'controller'];
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validSku = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const validMinorAmount = /^(0|[1-9]\d{0,25})$/;

function normalizeAssumptions(input) {
  const currency = typeof input?.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  const unitCosts = input?.unitCosts === undefined ? [] : input.unitCosts;
  if (!/^[A-Z]{3}$/.test(currency) || !Array.isArray(unitCosts) || unitCosts.length > 100) {
    fail(400, 'Informe uma moeda e até 100 premissas de custo unitário.', 'INVALID_PRODUCTION_INPUT_COST');
  }

  const prices = new Map();
  for (const entry of unitCosts) {
    const sku = typeof entry?.sku === 'string' ? entry.sku.trim().toUpperCase() : '';
    const amount = entry?.unitCostMinor;
    const amountText = Number.isSafeInteger(amount) ? String(amount) : amount;
    if (!validSku.test(sku) || prices.has(sku) || typeof amountText !== 'string' || !validMinorAmount.test(amountText)) {
      fail(400, 'Informe um custo unitário não negativo em unidades monetárias mínimas por SKU.', 'INVALID_PRODUCTION_INPUT_COST');
    }
    prices.set(sku, BigInt(amountText));
  }
  return { currency, prices };
}

export async function previewProductionInputCost(db, actor, orderId, input) {
  if (!actor?.companyId || !actor.branchId || !readRoles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à prévia de custo de produção.', 'PRODUCTION_ACCESS_DENIED');
  }
  if (typeof orderId !== 'string' || !validId.test(orderId)) {
    fail(400, 'Informe uma ordem de produção válida.', 'INVALID_PRODUCTION_ORDER');
  }
  const { currency, prices } = normalizeAssumptions(input);

  const { rows } = await db.query(`
    WITH scoped_order AS (
      SELECT id, company_id, branch_id, sku, quantity, produced_quantity + lost_quantity AS processed_quantity
      FROM erp_production_order WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), reports AS (
      SELECT report.id, report.kind
      FROM erp_production_report report JOIN scoped_order ord
        ON report.company_id = ord.company_id AND report.order_id = ord.id
    ), movement_sources AS (
      SELECT id, 'production_order' AS source_type FROM reports WHERE kind = 'OUTPUT'
      UNION ALL SELECT id, 'production_report' FROM reports WHERE kind = 'OUTPUT'
      UNION ALL SELECT id, 'production_loss' FROM reports WHERE kind = 'LOSS'
      UNION ALL SELECT reversal.id, 'production_loss_reversal'
        FROM erp_production_loss_reversal reversal JOIN reports ON reversal.report_id = reports.id
      UNION ALL SELECT reversal.id, 'production_output_reversal'
        FROM erp_production_output_reversal reversal JOIN reports ON reversal.report_id = reports.id
    ), consumption AS (
      SELECT movement.sku, (-SUM(movement.on_hand_delta))::text AS quantity
      FROM scoped_order ord
      JOIN erp_stock_movement movement ON movement.company_id = ord.company_id AND movement.branch_id = ord.branch_id
        AND movement.sku <> ord.sku
      JOIN movement_sources source ON movement.source_type = source.source_type AND movement.source_id = source.id
      GROUP BY movement.sku
      HAVING SUM(movement.on_hand_delta) <> 0
    ), reference AS (
      SELECT part.sku, div(part.quantity::numeric * ord.processed_quantity, ord.quantity)::text AS quantity
      FROM scoped_order ord JOIN erp_production_order_component part
        ON part.company_id = ord.company_id AND part.order_id = ord.id
    ), compared AS (
      SELECT sku, COALESCE(reference.quantity, '0') AS "expectedQuantity",
        COALESCE(consumption.quantity, '0') AS "consumedQuantity"
      FROM reference FULL JOIN consumption USING (sku)
    )
    SELECT ord.id AS "orderId", ord.processed_quantity::text AS "processedQuantity", compared.*
    FROM scoped_order ord LEFT JOIN compared ON true ORDER BY compared.sku COLLATE "C"`,
  [actor.companyId, actor.branchId, orderId]);
  if (!rows.length) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');

  let pricedSubtotal = 0n;
  let complete = true;
  const inputs = [];
  const comparison = { processedQuantity: rows[0].processedQuantity, inputs: [] };
  for (const { sku, consumedQuantity, expectedQuantity } of rows) {
    if (sku === null) continue;
    const quantity = BigInt(consumedQuantity);
    if (quantity < 0n) {
      fail(409, 'O estorno de insumos supera o consumo registrado na ordem.', 'PRODUCTION_INPUT_COST_MOVEMENT_MISMATCH');
    }
    comparison.inputs.push({ sku, expectedQuantity, consumedQuantity, varianceQuantity: (quantity - BigInt(expectedQuantity)).toString() });
    if (quantity === 0n) continue;
    const price = prices.get(sku);
    if (price === undefined) {
      complete = false;
      inputs.push({ sku, consumedQuantity, unitCostMinor: null, costMinor: null });
    } else {
      const cost = quantity * price;
      pricedSubtotal += cost;
      inputs.push({ sku, consumedQuantity, unitCostMinor: price.toString(), costMinor: cost.toString() });
    }
  }
  const pricedSubtotalMinor = pricedSubtotal.toString();
  return { orderId: rows[0].orderId, currency, inputs, pricedSubtotalMinor, totalMinor: complete ? pricedSubtotalMinor : null,
    complete, comparison };
}

export async function exportProductionInputCostPreview(db, actor, orderId, input) {
  const preview = await previewProductionInputCost(db, actor, orderId, input);
  const unitCosts = preview.inputs.filter(row => row.unitCostMinor !== null)
    .map(({ sku, unitCostMinor }) => ({ sku, unitCostMinor }));
  return { schemaVersion: 1, assumptions: { currency: preview.currency, unitCosts }, preview };
}
