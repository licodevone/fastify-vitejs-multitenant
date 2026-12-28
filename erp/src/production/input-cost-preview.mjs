import { fail } from '../platform/errors.mjs';

const readRoles = ['manufacturing_planner', 'manufacturing_manager', 'controller'];
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validSku = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const validMinorAmount = /^(0|[1-9]\d{0,25})$/;

function normalizeAssumptions(input) {
  const currency = typeof input?.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  const unitCosts = input?.unitCosts === undefined ? [] : input.unitCosts;
  const includeMovementTrace = input?.includeMovementTrace === undefined ? false : input.includeMovementTrace;
  const includeLotTrace = input?.includeLotTrace === undefined ? false : input.includeLotTrace;
  const includeCostVariance = input?.includeCostVariance === undefined ? false : input.includeCostVariance;
  const includeMovementCost = input?.includeMovementCost === undefined ? false : input.includeMovementCost;
  if (!/^[A-Z]{3}$/.test(currency) || !Array.isArray(unitCosts) || unitCosts.length > 100) {
    fail(400, 'Informe uma moeda e até 100 premissas de custo unitário.', 'INVALID_PRODUCTION_INPUT_COST');
  }
  if (typeof includeMovementTrace !== 'boolean') {
    fail(400, 'Informe um valor booleano para incluir a trilha de movimentos.', 'INVALID_PRODUCTION_INPUT_COST_TRACE');
  }
  if (typeof includeLotTrace !== 'boolean') {
    fail(400, 'Informe um valor booleano para incluir a conferência de lotes.', 'INVALID_PRODUCTION_INPUT_LOT_TRACE');
  }
  if (typeof includeCostVariance !== 'boolean') {
    fail(400, 'Informe um valor booleano para incluir o desvio monetário.', 'INVALID_PRODUCTION_INPUT_COST_VARIANCE');
  }
  if (typeof includeMovementCost !== 'boolean') {
    fail(400, 'Informe um valor booleano para incluir o custo por origem.', 'INVALID_PRODUCTION_INPUT_MOVEMENT_COST');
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
  return { currency, prices, includeMovementTrace, includeLotTrace, includeCostVariance, includeMovementCost };
}

function compareInputCosts(comparison, prices) {
  const inputs = [];
  let expectedSubtotal = 0n;
  let consumedSubtotal = 0n;
  let complete = true;
  for (const row of comparison) {
    if (row.expectedQuantity === '0' && row.consumedQuantity === '0') continue;
    const price = prices.get(row.sku);
    if (price === undefined) {
      complete = false;
      inputs.push({ sku: row.sku, unitCostMinor: null, expectedMinor: null, consumedMinor: null, varianceMinor: null });
      continue;
    }
    const expected = BigInt(row.expectedQuantity) * price;
    const consumed = BigInt(row.consumedQuantity) * price;
    expectedSubtotal += expected;
    consumedSubtotal += consumed;
    inputs.push({ sku: row.sku, unitCostMinor: String(price), expectedMinor: String(expected),
      consumedMinor: String(consumed), varianceMinor: String(consumed - expected) });
  }
  return { complete, inputs, pricedSubtotals: { expectedMinor: String(expectedSubtotal),
    consumedMinor: String(consumedSubtotal), varianceMinor: String(consumedSubtotal - expectedSubtotal) } };
}

function summarizeMovementCosts(trace, prices) {
  let issuedSubtotal = 0n;
  let returnedSubtotal = 0n;
  let complete = true;
  const inputs = trace.map(({ sku, origins }) => {
    const price = prices.get(sku);
    if (price === undefined) complete = false;
    return {
      sku, unitCostMinor: price === undefined ? null : String(price),
      origins: origins.map(({ sourceType, issuedQuantity, returnedQuantity }) => {
        if (price === undefined) return { sourceType, issuedMinor: null, returnedMinor: null, netMinor: null };
        const issued = BigInt(issuedQuantity) * price;
        const returned = BigInt(returnedQuantity) * price;
        issuedSubtotal += issued;
        returnedSubtotal += returned;
        return { sourceType, issuedMinor: String(issued), returnedMinor: String(returned), netMinor: String(issued - returned) };
      }),
    };
  });
  return { complete, inputs, pricedSubtotals: { issuedMinor: String(issuedSubtotal), returnedMinor: String(returnedSubtotal),
    netMinor: String(issuedSubtotal - returnedSubtotal) } };
}

export async function previewProductionInputCost(db, actor, orderId, input) {
  if (!actor?.companyId || !actor.branchId || !readRoles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à prévia de custo de produção.', 'PRODUCTION_ACCESS_DENIED');
  }
  if (typeof orderId !== 'string' || !validId.test(orderId)) {
    fail(400, 'Informe uma ordem de produção válida.', 'INVALID_PRODUCTION_ORDER');
  }
  const { currency, prices, includeMovementTrace, includeLotTrace, includeCostVariance, includeMovementCost } = normalizeAssumptions(input);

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
    ), input_movements AS (
      SELECT movement.sku, movement.source_type, movement.on_hand_delta
      FROM scoped_order ord
      JOIN erp_stock_movement movement ON movement.company_id = ord.company_id AND movement.branch_id = ord.branch_id
        AND movement.sku <> ord.sku
      JOIN movement_sources source ON movement.source_type = source.source_type AND movement.source_id = source.id
    ), consumption AS (
      SELECT sku, (-SUM(on_hand_delta))::text AS quantity FROM input_movements
      GROUP BY sku HAVING SUM(on_hand_delta) <> 0
    ), movement_totals AS (
      SELECT sku, source_type AS "sourceType",
        COALESCE(-SUM(on_hand_delta) FILTER (WHERE on_hand_delta < 0), 0)::text AS "issuedQuantity",
        COALESCE(SUM(on_hand_delta) FILTER (WHERE on_hand_delta > 0), 0)::text AS "returnedQuantity"
      FROM input_movements WHERE $4::boolean AND on_hand_delta <> 0 GROUP BY sku, source_type
    ), movement_trace AS (
      SELECT sku, jsonb_agg(to_jsonb(movement_totals) - 'sku' ORDER BY "sourceType" COLLATE "C") AS origins
      FROM movement_totals GROUP BY sku
    ), physical AS (
      SELECT sku, COALESCE(-SUM(on_hand_delta) FILTER (WHERE on_hand_delta < 0), 0) AS issued,
        COALESCE(SUM(on_hand_delta) FILTER (WHERE on_hand_delta > 0), 0) AS returned
      FROM input_movements WHERE $5::boolean AND on_hand_delta <> 0 GROUP BY sku
    ), identifiable AS (
      SELECT input.input_sku AS sku, sum(input.quantity) AS issued,
        COALESCE(sum(input.quantity) FILTER (WHERE reversal.id IS NOT NULL), 0) AS returned
      FROM reports JOIN erp_production_input_lot input ON input.output_report_id = reports.id
      JOIN scoped_order ord ON input.company_id = ord.company_id AND input.branch_id = ord.branch_id
      LEFT JOIN erp_production_output_reversal reversal ON reversal.report_id = reports.id
      WHERE $5::boolean GROUP BY input.input_sku
    ), lot_coverage AS (
      SELECT sku, jsonb_build_object(
        'physicalIssued', COALESCE(physical.issued, 0)::text, 'physicalReturned', COALESCE(physical.returned, 0)::text,
        'lotIssued', COALESCE(identifiable.issued, 0)::text, 'lotReturned', COALESCE(identifiable.returned, 0)::text,
        'untrackedIssued', (COALESCE(physical.issued, 0) - COALESCE(identifiable.issued, 0))::text,
        'untrackedReturned', (COALESCE(physical.returned, 0) - COALESCE(identifiable.returned, 0))::text,
        'status', CASE WHEN COALESCE(identifiable.issued, 0) > COALESCE(physical.issued, 0)
          OR COALESCE(identifiable.returned, 0) > COALESCE(physical.returned, 0) THEN 'DIVERGENT' ELSE 'MATCHED' END
      ) AS quantities FROM physical FULL JOIN identifiable USING (sku)
    ), reference AS (
      SELECT part.sku, div(part.quantity::numeric * ord.processed_quantity, ord.quantity)::text AS quantity
      FROM scoped_order ord JOIN erp_production_order_component part
        ON part.company_id = ord.company_id AND part.order_id = ord.id
    ), compared AS (
      SELECT sku, COALESCE(reference.quantity, '0') AS "expectedQuantity",
        COALESCE(consumption.quantity, '0') AS "consumedQuantity"
      FROM reference FULL JOIN consumption USING (sku)
    ), detail AS (
      SELECT COALESCE(compared.sku, movement_trace.sku) AS sku, compared.sku IS NOT NULL AS "hasComparison",
        compared."expectedQuantity", compared."consumedQuantity", movement_trace.origins
      FROM compared FULL JOIN movement_trace USING (sku)
    )
    SELECT ord.id AS "orderId", ord.processed_quantity::text AS "processedQuantity", combined.*
    FROM scoped_order ord LEFT JOIN (
      SELECT sku, detail."hasComparison", detail."expectedQuantity", detail."consumedQuantity", detail.origins, lot_coverage.quantities
      FROM detail FULL JOIN lot_coverage USING (sku)
    ) combined ON true ORDER BY combined.sku COLLATE "C"`,
  [actor.companyId, actor.branchId, orderId, includeMovementTrace || includeMovementCost, includeLotTrace]);
  if (!rows.length) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');

  let pricedSubtotal = 0n;
  let complete = true;
  const inputs = [];
  const comparison = { processedQuantity: rows[0].processedQuantity, inputs: [] };
  const movementTrace = [];
  const lotTrace = [];
  for (const { sku, hasComparison, consumedQuantity, expectedQuantity, origins, quantities } of rows) {
    if (origins) movementTrace.push({ sku, origins });
    if (quantities) lotTrace.push({ sku, ...quantities });
    if (!hasComparison) continue;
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
    complete, comparison, ...(includeMovementTrace ? { movementTrace } : {}), ...(includeLotTrace ? { lotTrace } : {}),
    ...(includeCostVariance ? { costVariance: compareInputCosts(comparison.inputs, prices) } : {}),
    ...(includeMovementCost ? { movementCosts: summarizeMovementCosts(movementTrace, prices) } : {}) };
}

export async function exportProductionInputCostPreview(db, actor, orderId, input) {
  const preview = await previewProductionInputCost(db, actor, orderId, input);
  const pricesBySku = new Map();
  for (const { sku, unitCostMinor } of [...(preview.costVariance?.inputs ?? preview.inputs), ...(preview.movementCosts?.inputs ?? [])]) {
    if (unitCostMinor !== null) pricesBySku.set(sku, { sku, unitCostMinor });
  }
  const unitCosts = [...pricesBySku.values()];
  return { schemaVersion: 1, assumptions: { currency: preview.currency, unitCosts,
    ...(preview.movementTrace ? { includeMovementTrace: true } : {}), ...(preview.lotTrace ? { includeLotTrace: true } : {}),
    ...(preview.costVariance ? { includeCostVariance: true } : {}),
    ...(preview.movementCosts ? { includeMovementCost: true } : {}) }, preview };
}
