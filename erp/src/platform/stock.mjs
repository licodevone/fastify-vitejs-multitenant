import { fail } from './errors.mjs';

export async function stockPosition(client, actor, sku) {
  const scope = [actor.companyId, actor.branchId, sku];
  await client.query(
    `INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`, scope,
  );
  const { rows: [row] } = await client.query(
    'SELECT on_hand, reserved FROM erp_stock_position WHERE company_id = $1 AND branch_id = $2 AND sku = $3 FOR UPDATE', scope,
  );
  return { onHand: Number(row.on_hand), reserved: Number(row.reserved) };
}

export async function moveStock(client, actor, sourceType, sourceId, changes) {
  for (const [sku, delta] of [...changes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!delta.onHand && !delta.reserved) continue;
    await stockPosition(client, actor, sku);
    const scope = [actor.companyId, actor.branchId, sku];
    const movement = await client.query(
      `UPDATE erp_stock_position
       SET on_hand = on_hand + $4, reserved = reserved + $5
       WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND reserved + $5 >= 0
          AND on_hand + $4 >= reserved + $5 AND on_hand + $4 <= 9007199254740991`,
      [...scope, delta.onHand, delta.reserved],
    ).catch(error => {
      if (error.code === 'P6201') fail(409, 'A operação usaria unidades controladas por lote.', 'TRACKED_LOT_STOCK_CONFLICT');
      throw error;
    });
    if (!movement.rowCount) fail(409, 'A operação deixaria o estoque ou a reserva inconsistente.', 'STOCK_CONFLICT');
    await client.query(
      `INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`, [...scope, sourceType, sourceId, delta.onHand, delta.reserved],
    );
  }
}

export function purchaseStockChanges(previous, purchase) {
  const changes = new Map();
  function include(receipts, direction) {
    for (const receipt of receipts) {
      if (receipt.status === 'REVERSED') continue;
      for (const { sku, quantity } of receipt.items) {
        const current = changes.get(sku)?.onHand ?? 0;
        changes.set(sku, { onHand: current + direction * quantity, reserved: 0 });
      }
    }
  }
  include(previous?.receipts ?? [], -1);
  include(purchase.receipts, 1);
  return changes;
}

export async function listStock(pool, actor, { includeLotStock = false } = {}) {
  const tracked = includeLotStock ? `(SELECT coalesce(sum(lot.quantity - lot.reserved), 0) FROM erp_production_lot_stock lot
    WHERE lot.company_id = position.company_id AND lot.branch_id = position.branch_id AND lot.sku = position.sku AND lot.quantity > 0)` : '0';
  const { rows } = await pool.query(
    `SELECT sku, on_hand, reserved, ${tracked} AS lot_tracked FROM erp_stock_position position
     WHERE company_id = $1 AND branch_id = $2 ORDER BY sku`,
    [actor.companyId, actor.branchId],
  );
  return rows.map(row => {
    const lotTracked = Number(row.lot_tracked);
    return { sku: row.sku, onHand: Number(row.on_hand), reserved: Number(row.reserved), ...(lotTracked ? { lotTracked } : {}) };
  });
}
