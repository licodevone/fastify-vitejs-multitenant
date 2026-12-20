import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const pageSize = 100;
const transitions = new Map([
  ['dispatch', { status: 'DRAFT', branch: 'originBranchId', delta: -1 }],
  ['receive', { status: 'IN_TRANSIT', branch: 'destinationBranchId' }],
  ['cancel', { status: 'DRAFT', branch: 'originBranchId', delta: 0 }],
]);

const visible = `(transfer.origin_branch_id = $2 OR (transfer.destination_branch_id = $2 AND
  EXISTS (SELECT 1 FROM erp_stock_transfer_event sent WHERE sent.transfer_id = transfer.id AND sent.action = 'dispatch')))`;
const projection = `SELECT transfer.id, transfer.origin_branch_id AS "originBranchId", origin.name AS "originBranchName",
    transfer.destination_branch_id AS "destinationBranchId", destination.name AS "destinationBranchName",
    transfer.reference, transfer.reason, transfer.items, transfer.created_by AS "createdBy", transfer.created_at AS "createdAt",
    CASE WHEN events.dispatched THEN CASE WHEN jsonb_array_length(balance.remaining) = 0 THEN 'RECEIVED' ELSE 'IN_TRANSIT' END
      WHEN events.cancelled THEN 'CANCELLED' ELSE 'DRAFT' END AS status,
    CASE WHEN events.dispatched THEN balance.remaining ELSE '[]'::jsonb END AS "remainingItems",
    balance.received AS "receivedItems", COALESCE(events.history, '[]'::jsonb) AS history
  FROM erp_stock_transfer transfer
  JOIN erp_branch origin ON origin.company_id = transfer.company_id AND origin.id = transfer.origin_branch_id
  JOIN erp_branch destination ON destination.company_id = transfer.company_id AND destination.id = transfer.destination_branch_id
  LEFT JOIN LATERAL (
    SELECT bool_or(action = 'dispatch') AS dispatched, bool_or(action = 'cancel') AS cancelled,
      jsonb_agg(jsonb_build_object('action', action, 'reason', reason, 'actorId', actor_id, 'occurredAt', occurred_at)
        || CASE WHEN action = 'receive' THEN jsonb_build_object('receiptReference', reference, 'items', items) ELSE '{}'::jsonb END
        ORDER BY sequence) AS history
    FROM (
      SELECT action, reason, actor_id, occurred_at, NULL::text AS reference,
        CASE WHEN action = 'receive' THEN transfer.items END AS items,
        CASE WHEN action = 'dispatch' THEN -2 ELSE -1 END AS sequence
      FROM erp_stock_transfer_event WHERE transfer_id = transfer.id
      UNION ALL
      SELECT 'receive', reason, actor_id, occurred_at, reference, items, id
      FROM erp_stock_transfer_receipt WHERE transfer_id = transfer.id
    ) AS history
  ) events ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('sku', sent.item->>'sku', 'quantity', qty.sent - qty.received) ORDER BY sent.position)
        FILTER (WHERE qty.sent > qty.received), '[]'::jsonb) AS remaining,
      COALESCE(jsonb_agg(jsonb_build_object('sku', sent.item->>'sku', 'quantity', qty.received) ORDER BY sent.position)
        FILTER (WHERE qty.received > 0), '[]'::jsonb) AS received
    FROM jsonb_array_elements(transfer.items) WITH ORDINALITY AS sent(item, position)
    LEFT JOIN (
      SELECT item->>'sku' AS sku, sum((item->>'quantity')::bigint) AS quantity
      FROM jsonb_array_elements(COALESCE(events.history, '[]'::jsonb)) AS event
      CROSS JOIN LATERAL jsonb_array_elements(event->'items') AS item
      GROUP BY item->>'sku'
    ) AS quantities ON quantities.sku = sent.item->>'sku'
    CROSS JOIN LATERAL (SELECT (sent.item->>'quantity')::bigint AS sent, COALESCE(quantities.quantity, 0) AS received) AS qty
  ) balance ON true`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à transferência entre filiais.', 'STOCK_TRANSFER_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_STOCK_TRANSFER');
  }
  return value.trim();
}

async function getTransfer(db, params, id) {
  const { rows: [transfer] } = await db.query(`${projection} WHERE transfer.company_id = $1 AND ${visible} AND transfer.id = $3`, [...params, id]);
  if (!transfer) fail(404, 'Transferência não encontrada nesta filial.', 'STOCK_TRANSFER_NOT_FOUND');
  return transfer;
}

export async function listStockTransfers(db, actor) {
  const params = scope(actor, ['warehouse', 'controller']);
  const [destinations, records] = await Promise.all([
    db.query('SELECT id, name FROM erp_branch WHERE company_id = $1 AND id <> $2 ORDER BY name, id', params),
    db.query(`${projection} WHERE transfer.company_id = $1 AND ${visible}
      ORDER BY transfer.created_at DESC, transfer.id DESC LIMIT $3`, [...params, pageSize + 1]),
  ]);
  return { branches: destinations.rows, transfers: records.rows.slice(0, pageSize), truncated: records.rows.length > pageSize };
}

function transferItems(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) {
    fail(400, 'Informe entre 1 e 50 itens para transferir.', 'INVALID_STOCK_TRANSFER_ITEMS');
  }
  const items = input.map(item => {
    const sku = typeof item?.sku === 'string' ? item.sku.trim().toUpperCase() : '';
    if (!skuPattern.test(sku) || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      fail(400, 'Informe SKU e quantidade inteira positiva para cada item.', 'INVALID_STOCK_TRANSFER_ITEMS');
    }
    return { sku, quantity: item.quantity };
  });
  if (new Set(items.map(item => item.sku)).size !== items.length) {
    fail(400, 'Inclua cada SKU uma única vez na transferência.', 'INVALID_STOCK_TRANSFER_ITEMS');
  }
  return items;
}

export async function createStockTransfer(client, actor, payload = {}) {
  const params = scope(actor, ['warehouse']);
  const destination = requiredText(payload.destinationBranchId, 'a filial de destino', 160);
  const reference = requiredText(payload.reference, 'a referência da transferência', 120);
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  if (destination === actor.branchId) fail(400, 'A origem e o destino devem ser filiais diferentes.', 'STOCK_TRANSFER_SAME_BRANCH');
  const items = transferItems(payload.items);
  const branch = await client.query('SELECT id FROM erp_branch WHERE company_id = $1 AND id = $2 FOR KEY SHARE', [actor.companyId, destination]);
  if (!branch.rowCount) fail(404, 'Filial de destino não encontrada nesta empresa.', 'STOCK_TRANSFER_DESTINATION_NOT_FOUND');
  const products = await client.query('SELECT sku FROM erp_product WHERE company_id = $1 AND sku = ANY($2::text[]) AND active FOR SHARE',
    [actor.companyId, items.map(item => item.sku)]);
  if (products.rowCount !== items.length) fail(400, 'Todos os itens devem estar ativos no cadastro da empresa.', 'STOCK_TRANSFER_UNKNOWN_SKU');
  const id = randomUUID();
  const record = await client.query(`INSERT INTO erp_stock_transfer
    (id, company_id, origin_branch_id, destination_branch_id, reference, reason, items, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [id, ...params, destination, reference, reason, JSON.stringify(items), actor.id]);
  if (!record.rowCount) fail(409, 'Já existe uma transferência com esta referência na origem.', 'STOCK_TRANSFER_DUPLICATE_REFERENCE');
  return getTransfer(client, params, id);
}

export async function actOnStockTransfer(client, actor, id, payload = {}) {
  const params = scope(actor, ['warehouse']);
  const { action, items: requestedItems, receiptReference } = payload;
  const next = transitions.get(action);
  if (typeof id !== 'string' || !uuid.test(id) || !next) fail(400, 'Informe uma transferência e ação válidas.', 'INVALID_STOCK_TRANSFER_ACTION');
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  const hasReceiptDetails = requestedItems !== undefined || receiptReference !== undefined;
  if (action !== 'receive' && hasReceiptDetails) fail(400, 'Itens e referência de recebimento só são aceitos no recebimento.', 'INVALID_STOCK_TRANSFER_RECEIPT');
  const reference = hasReceiptDetails ? requiredText(receiptReference, 'a referência do recebimento', 120) : null;
  const receiptItems = requestedItems === undefined ? null : transferItems(requestedItems);
  const locked = await client.query(`SELECT transfer.id FROM erp_stock_transfer transfer WHERE transfer.company_id = $1
    AND (transfer.origin_branch_id = $2 OR transfer.destination_branch_id = $2) AND transfer.id = $3 FOR UPDATE`, [...params, id]);
  if (!locked.rowCount) fail(404, 'Transferência não encontrada nesta filial.', 'STOCK_TRANSFER_NOT_FOUND');
  const transfer = await getTransfer(client, params, id);
  if (transfer[next.branch] !== actor.branchId) fail(403, 'A ação pertence à outra filial da transferência.', 'STOCK_TRANSFER_WRONG_BRANCH');
  if (transfer.status !== next.status) fail(409, 'A situação atual da transferência não permite essa ação.', 'STOCK_TRANSFER_STATE');
  if (action === 'receive') {
    if (transfer.history.some(event => event.action === 'dispatch' && event.actorId === actor.id)) {
      fail(403, 'O recebimento deve ser registrado por pessoa diferente de quem expediu.', 'STOCK_TRANSFER_SEGREGATION');
    }
    const remaining = new Map(transfer.remainingItems.map(item => [item.sku, item.quantity]));
    const items = receiptItems ?? transfer.remainingItems;
    if (items.some(item => item.quantity > (remaining.get(item.sku) ?? 0))) {
      fail(409, 'A quantidade informada excede o saldo em trânsito do SKU.', 'STOCK_TRANSFER_RECEIPT_EXCEEDS_REMAINDER');
    }
    const record = await client.query(`INSERT INTO erp_stock_transfer_receipt (transfer_id, reference, items, reason, actor_id)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [id, reference, JSON.stringify(items), reason, actor.id]);
    if (!record.rowCount) fail(409, 'Já existe um recebimento com esta referência na transferência.', 'STOCK_TRANSFER_DUPLICATE_RECEIPT_REFERENCE');
    await moveStock(client, actor, 'transfer', id, new Map(items.map(item => [item.sku, { onHand: item.quantity, reserved: 0 }])));
    return getTransfer(client, params, id);
  }
  if (next.delta) await moveStock(client, actor, 'transfer', id,
    new Map(transfer.items.map(item => [item.sku, { onHand: next.delta * item.quantity, reserved: 0 }])));
  await client.query(`INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id) VALUES ($1,$2,$3,$4)`,
    [id, action, reason, actor.id]);
  return getTransfer(client, params, id);
}
