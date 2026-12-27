import { fail } from '../platform/errors.mjs';

const roles = new Set(['maintenance_planner', 'maintenance_technician', 'controller']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const skuFormat = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const cursorFormat = /^(maintenance_part_consume|maintenance_part_reversal|maintenance_part_reserve):([a-f0-9-]+)$/;
const movementStatuses = new Set(['MATCHED', 'MISSING', 'MULTIPLE', 'MISMATCH']);

function scope(actor, orderId) {
  if (!actor?.companyId || !actor.branchId || !roles.has(actor.role)) {
    fail(403, 'Perfil sem permissão para consultar a conferência de peças de manutenção.', 'MAINTENANCE_PART_COST_ACCESS_DENIED');
  }
  if (typeof orderId !== 'string' || !uuid.test(orderId)) {
    fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  }
  return [actor.companyId, actor.branchId, orderId];
}

const reconciliation = (skuFilter = '', includeReservations = false) => `WITH parts AS (
      SELECT id, sku, quantity, status FROM erp_maintenance_part
      WHERE company_id = $1 AND branch_id = $2 AND order_id = $3 ${skuFilter}
    ), consumed AS (
      SELECT id, sku, quantity FROM parts WHERE status = 'CONSUMED'
    ), reversals AS (
      SELECT request.id, request.part_id, part.sku, request.quantity
      FROM erp_maintenance_part_reversal request JOIN consumed part ON part.id = request.part_id
      JOIN erp_maintenance_part_reversal_review review ON review.reversal_id = request.id AND review.status = 'APPROVED'
    ), expected AS (
      SELECT id, id AS part_id, sku, 'maintenance_part_consume' AS source_type, -quantity AS on_hand, -quantity AS reserved FROM consumed
      UNION ALL
      SELECT id, part_id, sku, 'maintenance_part_reversal', quantity, 0 FROM reversals
      ${includeReservations ? `UNION ALL
      SELECT id, id, sku, 'maintenance_part_reserve', 0, quantity FROM parts` : ''}
    ), checked AS (
      SELECT expected.*, count(movement.id) AS movement_count,
        count(movement.id) = 1 AND bool_and((movement.sku, movement.on_hand_delta, movement.reserved_delta) =
          (expected.sku, expected.on_hand, expected.reserved)) AS matches
      FROM expected LEFT JOIN erp_stock_movement movement ON movement.company_id = $1 AND movement.branch_id = $2
        AND movement.source_type = expected.source_type AND movement.source_id = expected.id
      GROUP BY expected.sku, expected.source_type, expected.id, expected.part_id, expected.on_hand, expected.reserved
    )`;

export async function getMaintenancePartCostEvidence(db, actor, orderId) {
  const { rows: [report] } = await db.query(`${reconciliation()}, reversed AS (
      SELECT part_id, sum(quantity) AS quantity FROM reversals GROUP BY part_id
    ), quantities AS (
      SELECT consumed.sku, sum(consumed.quantity) AS gross, coalesce(sum(reversed.quantity), 0) AS returned,
        bool_or(coalesce(reversed.quantity, 0) > consumed.quantity) AS over_reversed
      FROM consumed LEFT JOIN reversed ON reversed.part_id = consumed.id GROUP BY consumed.sku
    ), verification AS (
      SELECT sku, count(*) FILTER (WHERE NOT matches AND source_type = 'maintenance_part_consume')::text AS "consumptionMismatches",
        count(*) FILTER (WHERE NOT matches AND source_type = 'maintenance_part_reversal')::text AS "reversalMismatches",
        bool_and(matches) AS matches
      FROM checked GROUP BY sku
    ), report_rows AS (
      SELECT sku, gross::text AS "consumedQuantity", returned::text AS "reversedQuantity", (gross - returned)::text AS "netQuantity",
        "consumptionMismatches", "reversalMismatches",
        CASE WHEN over_reversed OR NOT matches THEN 'DIVERGENT'
             WHEN gross = returned THEN 'NO_NET_CONSUMPTION' ELSE 'NO_COST_BASIS' END AS status
      FROM quantities JOIN verification USING (sku)
    )
    SELECT work.id AS "orderId", coalesce((SELECT jsonb_agg(to_jsonb(report_rows) ORDER BY sku) FROM report_rows), '[]') AS rows
    FROM erp_maintenance_order work WHERE work.company_id = $1 AND work.branch_id = $2 AND work.id = $3`,
  scope(actor, orderId));
  if (!report) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return report;
}

export async function getMaintenanceReservationEvidence(db, actor, orderId) {
  const key = scope(actor, orderId);
  const { rows: [report] } = await db.query(`${reconciliation('', true)}, reservation_rows AS (
    SELECT part.sku, sum(part.quantity)::text AS "originalQuantity",
      coalesce(sum(part.quantity) FILTER (WHERE part.status = 'RESERVED'), 0)::text AS "openQuantity",
      coalesce(sum(part.quantity) FILTER (WHERE part.status = 'RELEASED'), 0)::text AS "releasedQuantity",
      coalesce(sum(part.quantity) FILTER (WHERE part.status = 'CONSUMED'), 0)::text AS "consumedQuantity",
      count(*) FILTER (WHERE NOT checked.matches)::text AS "reservationMismatches"
    FROM parts part JOIN checked ON checked.id = part.id AND checked.source_type = 'maintenance_part_reserve'
    GROUP BY part.sku
  )
  SELECT work.id AS "orderId", coalesce(
    (SELECT jsonb_agg(to_jsonb(reservation_rows) ORDER BY sku) FROM reservation_rows), '[]') AS rows
  FROM erp_maintenance_order work WHERE work.company_id = $1 AND work.branch_id = $2 AND work.id = $3`,
  key);
  if (!report) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return { schemaVersion: 1, ...report };
}

export async function getMaintenanceReleaseEvidence(db, actor, orderId) {
  const key = scope(actor, orderId);
  const { rows: [report] } = await db.query(`WITH work AS (
    SELECT id, status FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND id = $3
  ), parts AS (
    SELECT part.id, part.status, part.sku, part.quantity FROM erp_maintenance_part part
    JOIN work ON work.id = part.order_id WHERE part.company_id = $1 AND part.branch_id = $2
  ), expected AS (
    SELECT sku, sum(quantity) AS quantity FROM parts WHERE status = 'RELEASED' GROUP BY sku
  ), matched_movements AS (
    SELECT movement.sku, 'MANUAL' AS source, -(movement.reserved_delta::numeric) AS quantity,
      part.status = 'RELEASED' AND movement.sku = part.sku AND movement.reserved_delta = -part.quantity
        AND movement.on_hand_delta = 0 AND count(*) OVER (PARTITION BY part.id) = 1 AS valid
    FROM parts part JOIN erp_stock_movement movement ON movement.company_id = $1 AND movement.branch_id = $2
      AND movement.source_type = 'maintenance_part_release' AND movement.source_id = part.id
    UNION ALL
    SELECT movement.sku, 'ORDER_CLOSE', -(movement.reserved_delta::numeric),
      work.status IN ('COMPLETED', 'CANCELLED') AND movement.reserved_delta < 0
        AND movement.on_hand_delta = 0 AND count(*) OVER (PARTITION BY movement.sku) = 1
    FROM work JOIN erp_stock_movement movement ON movement.company_id = $1 AND movement.branch_id = $2
      AND movement.source_type = 'maintenance_order_close' AND movement.source_id = work.id
  ), actual AS (
    SELECT sku, sum(quantity) AS quantity, coalesce(sum(quantity) FILTER (WHERE source = 'MANUAL'), 0) AS manual,
      coalesce(sum(quantity) FILTER (WHERE source = 'ORDER_CLOSE'), 0) AS closing,
      count(*) AS count, count(*) FILTER (WHERE NOT valid) AS invalid
    FROM matched_movements GROUP BY sku
  ), report_rows AS (
    SELECT sku, coalesce(expected.quantity, 0)::text AS "releasedQuantity",
      coalesce(actual.manual, 0)::text AS "manualMovementQuantity",
      coalesce(actual.closing, 0)::text AS "orderCloseMovementQuantity",
      (coalesce(actual.quantity, 0) - coalesce(expected.quantity, 0))::text AS "quantityDifference",
      coalesce(actual.count, 0)::text AS "movementCount", coalesce(actual.invalid, 0)::text AS "invalidMovementCount",
      CASE WHEN expected.quantity IS NULL THEN 'UNEXPECTED' WHEN actual.count IS NULL THEN 'MISSING'
        WHEN actual.invalid > 0 OR actual.quantity <> expected.quantity THEN 'DIVERGENT' ELSE 'MATCHED' END AS status
    FROM expected FULL JOIN actual USING (sku)
  )
  SELECT work.id AS "orderId", work.status AS "orderStatus",
    coalesce((SELECT jsonb_agg(to_jsonb(report_rows) ORDER BY sku) FROM report_rows), '[]') AS rows FROM work`, key);
  if (!report) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return { schemaVersion: 1, ...report };
}

export async function getMaintenancePartMovementTrace(db, actor, orderId, { sku, cursor, scope: traceScope, status } = {}) {
  const key = scope(actor, orderId);
  if (typeof sku !== 'string' || !skuFormat.test(sku)) {
    fail(400, 'Informe o código completo do SKU para rastrear os movimentos.', 'INVALID_MAINTENANCE_PART_TRACE_SKU');
  }
  if (traceScope !== undefined && traceScope !== 'with-reservations') {
    fail(400, 'Informe um escopo válido para rastrear os movimentos.', 'INVALID_MAINTENANCE_PART_TRACE_SCOPE');
  }
  if (status !== undefined && !movementStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para rastrear os movimentos.', 'INVALID_MAINTENANCE_PART_TRACE_STATUS');
  }
  const includeReservations = traceScope === 'with-reservations';
  const position = typeof cursor === 'string' ? cursorFormat.exec(cursor) : null;
  if (cursor !== undefined && (!position || !uuid.test(position[2])
      || (!includeReservations && position[1] === 'maintenance_part_reserve'))) {
    fail(400, 'Cursor inválido para rastrear os movimentos.', 'INVALID_MAINTENANCE_PART_TRACE_CURSOR');
  }
  const { rows: [order] } = await db.query(`${reconciliation('AND sku = $4', includeReservations)}, classified AS (
    SELECT checked.*, CASE WHEN movement_count = 0 THEN 'MISSING' WHEN movement_count > 1 THEN 'MULTIPLE'
      WHEN matches THEN 'MATCHED' ELSE 'MISMATCH' END AS status FROM checked
  ), totals AS (
    SELECT status, count(*)::text AS count FROM classified WHERE $7::text IS NOT NULL GROUP BY status
  ), page AS (
    SELECT * FROM classified WHERE ($7::text IS NULL OR status = $7)
      AND ($5::text IS NULL OR (source_type, id) > ($5, $6::uuid))
    ORDER BY source_type, id LIMIT 101
  ), details AS (
    SELECT page.source_type AS "sourceType", page.id AS "sourceId", page.part_id AS "partId",
      page.on_hand::text AS "expectedOnHandDelta", page.reserved::text AS "expectedReservedDelta",
      page.status,
      page.movement_count::text AS "movementCount", page.movement_count > 20 AS "movementsTruncated",
      coalesce(movements.entries, '[]') AS movements
    FROM page LEFT JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(entry) ORDER BY entry.id::bigint) AS entries FROM (
        SELECT movement.id::text AS id, movement.sku,
          movement.on_hand_delta::text AS "onHandDelta", movement.reserved_delta::text AS "reservedDelta",
          movement.occurred_at AS "occurredAt"
        FROM erp_stock_movement movement
        WHERE movement.company_id = $1 AND movement.branch_id = $2
          AND movement.source_type = page.source_type AND movement.source_id = page.id
        ORDER BY movement.id LIMIT 20
      ) entry
    ) movements ON true
  )
  SELECT work.id AS "orderId", coalesce(
    (SELECT jsonb_agg(to_jsonb(details) ORDER BY "sourceType", "sourceId") FROM details), '[]'
  ) AS operations, (SELECT jsonb_object_agg(status, count) FROM totals) AS counts
  FROM erp_maintenance_order work WHERE work.company_id = $1 AND work.branch_id = $2 AND work.id = $3`,
  [...key, sku, position?.[1] ?? null, position?.[2] ?? null, status ?? null]);
  if (!order) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  const operations = order.operations.slice(0, 100);
  const last = operations.at(-1);
  const nextCursor = order.operations.length > 100 ? `${last.sourceType}:${last.sourceId}` : null;
  const report = { orderId: order.orderId, sku, ...(includeReservations ? { scope: traceScope } : {}), operations, nextCursor };
  if (status === undefined) return report;
  const summary = Object.fromEntries([...movementStatuses].map(item => [item, order.counts?.[item] ?? '0']));
  return { ...report, status, summary, filteredCount: summary[status] };
}
