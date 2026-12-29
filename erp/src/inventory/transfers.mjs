import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock, stockPosition } from '../platform/stock.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const pageSize = 100;
const transferStatuses = new Set(['DRAFT', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED']);
const transitions = new Map([
  ['dispatch', { status: 'DRAFT', branch: 'originBranchId', delta: -1 }],
  ['receive', { status: 'IN_TRANSIT', branch: 'destinationBranchId' }],
  ['cancel', { status: 'DRAFT', branch: 'originBranchId', delta: 0 }],
]);

const cutoff = parameter => `SELECT ((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at`;
const visible = `(bounds.ends_at IS NULL OR transfer.created_at < bounds.ends_at)
  AND (transfer.origin_branch_id = $2 OR (transfer.destination_branch_id = $2 AND
    EXISTS (SELECT 1 FROM erp_stock_transfer_event sent WHERE sent.transfer_id = transfer.id AND sent.action = 'dispatch'
      AND (bounds.ends_at IS NULL OR sent.occurred_at < bounds.ends_at))))`;
const transferStatus = `CASE WHEN events.dispatched THEN CASE WHEN jsonb_array_length(balance.remaining) = 0 THEN 'RECEIVED' ELSE 'IN_TRANSIT' END
  WHEN events.cancelled THEN 'CANCELLED' ELSE 'DRAFT' END`;
const projection = ({ filterEvents = false, movementCheck = false } = {}) => `SELECT transfer.id, transfer.origin_branch_id AS "originBranchId", origin.name AS "originBranchName",
    transfer.destination_branch_id AS "destinationBranchId", destination.name AS "destinationBranchName",
    transfer.reference, transfer.reason, transfer.items, transfer.created_by AS "createdBy", transfer.created_at AS "createdAt",
    ${transferStatus} AS status,
    CASE WHEN events.dispatched THEN balance.remaining ELSE '[]'::jsonb END AS "remainingItems",
    balance.received AS "receivedItems", COALESCE(events.history, '[]'::jsonb) AS history
    ${movementCheck ? `, ARRAY(SELECT row_to_json(movement) FROM (
      SELECT branch_id AS "branchId", sku, sum(on_hand_delta)::text AS "recordedDelta",
        bool_or(reserved_delta <> 0) AS "reservationChanged",
        bool_or(CASE WHEN branch_id = transfer.origin_branch_id THEN on_hand_delta >= 0 ELSE on_hand_delta <= 0 END) AS "wrongDirection"
      FROM erp_stock_movement
      WHERE company_id = transfer.company_id AND source_type = 'transfer' AND source_id = transfer.id
        AND branch_id IN (transfer.origin_branch_id, transfer.destination_branch_id)
        AND (bounds.ends_at IS NULL OR occurred_at < bounds.ends_at)
      GROUP BY branch_id, sku
    ) movement) AS "stockMovements"` : ''}
  FROM erp_stock_transfer transfer CROSS JOIN bounds
  JOIN erp_branch origin ON origin.company_id = transfer.company_id AND origin.id = transfer.origin_branch_id
  JOIN erp_branch destination ON destination.company_id = transfer.company_id AND destination.id = transfer.destination_branch_id
  LEFT JOIN LATERAL (
    SELECT bool_or(action = 'dispatch') AS dispatched, bool_or(action = 'cancel') AS cancelled,
      max(occurred_at) FILTER (WHERE action = 'dispatch') AS dispatched_at,
      jsonb_agg(jsonb_build_object('action', action, 'reason', reason, 'actorId', actor_id, 'occurredAt', occurred_at)
        || CASE WHEN action = 'receive' THEN jsonb_build_object('receiptReference', reference, 'items', items) ELSE '{}'::jsonb END
        ORDER BY sequence) AS history
      ${filterEvents ? `, bool_or(($14::text IS NULL OR action = $14)
        AND ($15::date IS NULL OR occurred_at >= ($15::date::timestamp AT TIME ZONE 'UTC'))
        AND ($16::date IS NULL OR occurred_at < (($16::date + 1)::timestamp AT TIME ZONE 'UTC'))) AS event_matched` : ''}
    FROM (
      SELECT action, reason, actor_id, occurred_at, NULL::text AS reference,
        CASE WHEN action = 'receive' THEN transfer.items END AS items,
        CASE WHEN action = 'dispatch' THEN -2 ELSE -1 END AS sequence
      FROM erp_stock_transfer_event WHERE transfer_id = transfer.id AND (bounds.ends_at IS NULL OR occurred_at < bounds.ends_at)
      UNION ALL
      SELECT 'receive', reason, actor_id, occurred_at, reference, items, id
      FROM erp_stock_transfer_receipt WHERE transfer_id = transfer.id AND (bounds.ends_at IS NULL OR occurred_at < bounds.ends_at)
    ) AS history
  ) events ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sku', sent.item->>'sku', 'lotCode', sent.item->>'lotCode', 'quantity', qty.sent - qty.received)) ORDER BY sent.position)
        FILTER (WHERE qty.sent > qty.received), '[]'::jsonb) AS remaining,
      COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sku', sent.item->>'sku', 'lotCode', sent.item->>'lotCode', 'quantity', qty.received)) ORDER BY sent.position)
        FILTER (WHERE qty.received > 0), '[]'::jsonb) AS received
    FROM jsonb_array_elements(transfer.items) WITH ORDINALITY AS sent(item, position)
    LEFT JOIN (
      SELECT item->>'sku' AS sku, item->>'lotCode' AS lot_code, sum((item->>'quantity')::bigint) AS quantity
      FROM jsonb_array_elements(COALESCE(events.history, '[]'::jsonb)) AS event
      CROSS JOIN LATERAL jsonb_array_elements(event->'items') AS item
      GROUP BY item->>'sku', item->>'lotCode'
    ) AS quantities ON quantities.sku = sent.item->>'sku' AND quantities.lot_code IS NOT DISTINCT FROM sent.item->>'lotCode'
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

async function getTransfer(db, params, id, asOf = null, movementCheck = false) {
  const { rows: [transfer] } = await db.query(`WITH bounds AS (${cutoff('$4')})
    ${projection({ movementCheck })} WHERE transfer.company_id = $1 AND ${visible} AND transfer.id = $3`, [...params, id, asOf]);
  if (!transfer) fail(404, 'Transferência não encontrada nesta filial.', 'STOCK_TRANSFER_NOT_FOUND');
  return transfer;
}

function transferSearchCode(value, field) {
  const code = requiredText(value, field, 80).toUpperCase();
  if (!skuPattern.test(code)) fail(400, `Informe ${field} válido.`, 'INVALID_STOCK_TRANSFER_FILTER');
  return code;
}

function validateCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_STOCK_TRANSFER_CUTOFF');
  }
}

async function readStockTransfers(db, actor, {
  status, sku, lotCode, reference, direction, counterpartyBranchId, cursor, limit, minTransitHours, asOf, eventAction, eventFrom, eventTo,
} = {}) {
  const params = scope(actor, ['warehouse', 'controller']);
  validateCutoff(asOf);
  if (status !== undefined && !transferStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a transferência.', 'INVALID_STOCK_TRANSFER_STATUS');
  }
  if (direction !== undefined && !['INBOUND', 'OUTBOUND'].includes(direction)) {
    fail(400, 'Selecione transferências de entrada ou saída da filial.', 'INVALID_STOCK_TRANSFER_DIRECTION');
  }
  const counterparty = counterpartyBranchId === undefined ? undefined : requiredText(counterpartyBranchId, 'a outra filial da transferência', 160);
  if (eventAction !== undefined && !transitions.has(eventAction)) {
    fail(400, 'Selecione uma ocorrência válida da transferência.', 'INVALID_STOCK_TRANSFER_EVENT_ACTION');
  }
  if ((eventFrom !== undefined && !isBusinessDate(eventFrom)) || (eventTo !== undefined && !isBusinessDate(eventTo))
    || (eventFrom && eventTo && eventFrom > eventTo)) {
    fail(400, 'Informe um intervalo válido de ocorrências em UTC.', 'INVALID_STOCK_TRANSFER_EVENT_RANGE');
  }
  const minimumHours = minTransitHours === undefined ? undefined : Number(minTransitHours);
  if (minimumHours !== undefined && (String(minimumHours) !== minTransitHours || !Number.isInteger(minimumHours)
      || minimumHours < 0 || minimumHours > 87600)) {
    fail(400, 'Informe um mínimo entre 0 e 87600 horas completas em trânsito.', 'INVALID_STOCK_TRANSFER_TRANSIT_HOURS');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 transferências.', 'INVALID_STOCK_TRANSFER_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor de transferência válido.', 'INVALID_STOCK_TRANSFER_CURSOR');
  }
  const anchor = cursor?.toLowerCase();
  const filterEvents = [eventAction, eventFrom, eventTo].some(value => value !== undefined);
  const paged = limit !== undefined || cursor !== undefined || asOf !== undefined || filterEvents;
  const itemSku = sku === undefined ? undefined : transferSearchCode(sku, 'o SKU');
  const itemLot = lotCode === undefined ? undefined : transferSearchCode(lotCode, 'o código do lote');
  const term = reference === undefined ? undefined : requiredText(reference, 'um trecho da referência', 120);
  const [destinations, records] = await Promise.all([
    db.query('SELECT id, name FROM erp_branch WHERE company_id = $1 AND id <> $2 ORDER BY name, id', params),
    db.query(`WITH bounds AS (${cutoff('$12')}), anchor AS (
      SELECT transfer.created_at, transfer.id FROM erp_stock_transfer transfer CROSS JOIN bounds
      WHERE transfer.company_id = $1 AND ${visible} AND transfer.id = $9
    ), filtered AS NOT MATERIALIZED (
      ${projection({ filterEvents })} WHERE transfer.company_id = $1 AND ${visible}
      AND ($3::text IS NULL OR ${transferStatus} = $3)
      AND (($5::text IS NULL AND $6::text IS NULL) OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(transfer.items) AS item
        WHERE ($5::text IS NULL OR item->>'sku' = $5) AND ($6::text IS NULL OR item->>'lotCode' = $6)
      )) AND ($7::text IS NULL OR strpos(lower(transfer.reference), lower($7)) > 0)
      AND ($8::text IS NULL OR ($8 = 'INBOUND' AND transfer.destination_branch_id = $2)
        OR ($8 = 'OUTBOUND' AND transfer.origin_branch_id = $2))
      AND ($13::text IS NULL OR (transfer.origin_branch_id = $2 AND transfer.destination_branch_id = $13)
        OR (transfer.destination_branch_id = $2 AND transfer.origin_branch_id = $13))
      AND ($11::int IS NULL OR (events.dispatched AND jsonb_array_length(balance.remaining) > 0
        AND events.dispatched_at <= coalesce(bounds.ends_at - interval '1 microsecond', statement_timestamp()) - $11::int * interval '1 hour'))
      ${filterEvents ? 'AND events.event_matched' : ''}
    ), page AS (
      SELECT * FROM filtered WHERE $9::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $4
    ) SELECT page.*, meta.total, meta."cursorFound"
      FROM (SELECT ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
        CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
      LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`,
    [...params, status ?? null, size + 1, itemSku ?? null, itemLot ?? null, term ?? null, direction ?? null, anchor ?? null, paged,
      minimumHours ?? null, asOf ?? null, counterparty ?? null, ...(filterEvents ? [eventAction ?? null, eventFrom ?? null, eventTo ?? null] : [])]),
  ]);
  if (!records.rows[0].cursorFound) fail(400, 'Use um cursor de transferência visível nesta filial.', 'INVALID_STOCK_TRANSFER_CURSOR');
  const transfers = records.rows[0].id ? records.rows.slice(0, size).map(({ cursorFound, total, ...transfer }) => transfer) : [];
  const truncated = records.rows.length > size;
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ sku: itemSku, lotCode: itemLot, reference: term,
    direction, counterpartyBranchId: counterparty, cursor: anchor, limit: limit === undefined ? undefined : size,
    minTransitHours: minimumHours, asOf, eventAction, eventFrom, eventTo })
    .filter(([, value]) => value !== undefined)) };
  return { filters, registry: { branches: destinations.rows, transfers, truncated,
    ...(asOf === undefined ? {} : { asOf }),
    ...(paged ? { total: records.rows[0].total, nextCursor: truncated ? transfers.at(-1).id : null } : {}) } };
}

export async function listStockTransfers(db, actor, selection) {
  return (await readStockTransfers(db, actor, selection)).registry;
}

export async function exportStockTransfers(db, actor, selection) {
  const { filters, registry } = await readStockTransfers(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

function reconcileTransferMovements(transfer, recorded) {
  const rows = new Map();
  const getRow = (branchId, sku) => {
    const key = JSON.stringify([branchId, sku]);
    if (!rows.has(key)) rows.set(key, { branchId, sku, expected: 0n });
    return rows.get(key);
  };
  if (transfer.history.some(event => event.action === 'dispatch')) {
    for (const item of transfer.items) getRow(transfer.originBranchId, item.sku).expected -= BigInt(item.quantity);
  }
  for (const item of transfer.receivedItems) getRow(transfer.destinationBranchId, item.sku).expected += BigInt(item.quantity);
  for (const movement of recorded) getRow(movement.branchId, movement.sku).movement = movement;
  const entries = [...rows.values()].map(({ branchId, sku, expected, movement }) => {
    const recordedDelta = BigInt(movement?.recordedDelta ?? 0);
    const reservationChanged = movement?.reservationChanged ?? false;
    const wrongDirection = movement?.wrongDirection ?? false;
    const status = !movement ? 'MISSING' : expected === 0n ? 'EXTRA'
      : expected !== recordedDelta || reservationChanged || wrongDirection ? 'DIVERGENT' : 'MATCHED';
    return { branchId, sku, status, expectedDelta: String(expected), recordedDelta: String(recordedDelta),
      deltaDifference: String(recordedDelta - expected), reservationChanged, wrongDirection };
  }).sort((left, right) => left.branchId.localeCompare(right.branchId) || left.sku.localeCompare(right.sku));
  const status = entries.length === 0 ? 'NO_MOVEMENTS' : entries.every(entry => entry.status === 'MATCHED') ? 'MATCHED' : 'DIVERGENT';
  return { status, entries };
}

function transferWorkflowBlocker(actor, transfer, action, next, asOf) {
  if (asOf !== undefined) return 'STOCK_TRANSFER_HISTORICAL_READ_ONLY';
  if (actor.role !== 'warehouse') return 'STOCK_TRANSFER_ACCESS_DENIED';
  if (transfer[next.branch] !== actor.branchId) return 'STOCK_TRANSFER_WRONG_BRANCH';
  if (transfer.status !== next.status) return 'STOCK_TRANSFER_STATE';
  if (action === 'receive' && transfer.history.some(event => event.action === 'dispatch' && event.actorId === actor.id)) {
    return 'STOCK_TRANSFER_SEGREGATION';
  }
  return null;
}

export async function exportStockTransfer(db, actor, id, { asOf, movementCheck, workflowActions } = {}) {
  const params = scope(actor, ['warehouse', 'controller']);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) {
    fail(400, 'Informe um identificador válido para a transferência.', 'INVALID_STOCK_TRANSFER');
  }
  validateCutoff(asOf);
  if (movementCheck !== undefined && movementCheck !== '1') {
    fail(400, 'Use movementCheck=1 para conferir os movimentos físicos.', 'INVALID_STOCK_TRANSFER_MOVEMENT_CHECK');
  }
  if (workflowActions !== undefined && workflowActions !== '1') {
    fail(400, 'Use workflowActions=1 para conferir as etapas disponíveis.', 'INVALID_STOCK_TRANSFER_WORKFLOW_ACTIONS');
  }
  const { stockMovements, ...transfer } = await getTransfer(db, params, id, asOf, movementCheck === '1');
  const actions = workflowActions === '1' ? Object.fromEntries([...transitions].map(([action, next]) => {
    const blocker = transferWorkflowBlocker(actor, transfer, action, next, asOf);
    return [action, { allowed: blocker === null, blocker }];
  })) : undefined;
  return { schemaVersion: 1, ...(asOf === undefined ? {} : { asOf }), transfer,
    ...(actions === undefined ? {} : { workflowActions: actions }),
    ...(movementCheck === '1' ? { movementCheck: reconcileTransferMovements(transfer, stockMovements) } : {}) };
}

function itemKey({ sku, lotCode }) { return JSON.stringify([sku, lotCode ?? null]); }

function transferItems(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) {
    fail(400, 'Informe entre 1 e 50 itens para transferir.', 'INVALID_STOCK_TRANSFER_ITEMS');
  }
  const items = input.map(item => {
    const sku = typeof item?.sku === 'string' ? item.sku.trim().toUpperCase() : '';
    const lotCode = typeof item?.lotCode === 'string' ? item.lotCode.trim().toUpperCase() : '';
    if (!skuPattern.test(sku) || (item.lotCode !== undefined && !skuPattern.test(lotCode))
      || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      fail(400, 'Informe SKU e quantidade inteira positiva para cada item.', 'INVALID_STOCK_TRANSFER_ITEMS');
    }
    return { sku, quantity: item.quantity, ...(lotCode ? { lotCode } : {}) };
  });
  if (new Set(items.map(itemKey)).size !== items.length) {
    fail(400, 'Inclua cada combinação de SKU e lote uma única vez.', 'INVALID_STOCK_TRANSFER_ITEMS');
  }
  return items;
}

function stockChanges(items, direction) {
  const changes = new Map();
  for (const { sku, quantity } of items) {
    const onHand = (changes.get(sku)?.onHand ?? 0) + direction * quantity;
    if (!Number.isSafeInteger(onHand)) fail(400, 'A quantidade total de um SKU excede o limite do estoque.', 'INVALID_STOCK_TRANSFER_ITEMS');
    changes.set(sku, { onHand, reserved: 0 });
  }
  return changes;
}

async function dispatchLots(client, actor, id, items, reason) {
  if (!items.some(item => item.lotCode)) return;
  for (const sku of [...new Set(items.map(item => item.sku))].sort((a, b) => a.localeCompare(b))) {
    await stockPosition(client, actor, sku);
  }
  for (const { sku, lotCode, quantity } of items) {
    if (!lotCode) continue;
    const { rows: [lot] } = await client.query(`SELECT tag.report_id, tag.quantity - tag.reserved AS available,
        expiry.expires_on < erp_lot_business_date(tag.company_id, tag.branch_id) AS expired,
        EXISTS(SELECT 1 FROM erp_production_lot_active_quality_hold WHERE report_id = tag.report_id) AS held
      FROM erp_production_lot_stock tag JOIN erp_production_report report ON report.id = tag.report_id
      LEFT JOIN erp_production_lot_expiry expiry ON expiry.report_id = tag.report_id
      WHERE tag.company_id = $1 AND tag.branch_id = $2 AND tag.sku = $3 AND report.lot_code = $4`,
    [actor.companyId, actor.branchId, sku, lotCode]);
    if (lot?.held) fail(409, 'O lote está bloqueado pela qualidade.', 'PRODUCTION_LOT_QUALITY_HELD');
    if (lot?.expired) fail(409, 'O lote está vencido.', 'PRODUCTION_LOT_EXPIRED');
    if (!lot || BigInt(lot.available) < BigInt(quantity)) {
      fail(409, 'O lote precisa ter saldo reconciliado suficiente na origem.', 'STOCK_TRANSFER_LOT_UNAVAILABLE');
    }
    await client.query('UPDATE erp_production_lot_stock SET quantity = quantity - $2 WHERE report_id = $1', [lot.report_id, quantity]);
    await client.query(`INSERT INTO erp_transferred_lot_dispatch (transfer_id, report_id, sku, lot_code, quantity)
      VALUES ($1,$2,$3,$4,$5)`, [id, lot.report_id, sku, lotCode, quantity]);
    await client.query(`INSERT INTO erp_production_lot_stock_event (id, report_id, action, quantity, actor_id, reason, transfer_id)
      VALUES ($1,$2,'transfer_out',$3,$4,$5,$6)`, [randomUUID(), lot.report_id, quantity, actor.id, reason, id]);
  }
}

function custodyCursor(value) {
  if (value === undefined) return [null, null, null, null];
  const invalid = () => fail(400, 'Informe um cursor válido de lote em custódia.', 'INVALID_TRANSFERRED_LOT_CUSTODY_CURSOR');
  if (typeof value !== 'string' || value.length > 1024) invalid();
  let position;
  try { position = JSON.parse(value); } catch { invalid(); }
  if (!Array.isArray(position) || position.length !== 4 || position.some(part => typeof part !== 'string')) invalid();
  const [sku, lotCode, originBranchId, reportId] = position;
  if (!skuPattern.test(sku) || !skuPattern.test(lotCode) || !originBranchId || originBranchId.includes('\0')
      || reportId.length !== 36 || !uuid.test(reportId)) invalid();
  return [sku, lotCode, originBranchId, reportId.toLowerCase()];
}

async function readTransferredLotCustody(db, actor, { sku, expiryStatus, expiryDays, qualityStatus, summary, limit, cursor } = {}) {
  const params = scope(actor, ['warehouse', 'controller']);
  const product = typeof sku === 'string' ? sku.trim().toUpperCase() : '';
  if (sku !== undefined && !skuPattern.test(product)) {
    fail(400, 'Informe um SKU válido para consultar os lotes em custódia.', 'INVALID_TRANSFERRED_LOT_CUSTODY_SKU');
  }
  if (expiryStatus !== undefined && !['EXPIRED', 'DUE_SOON', 'VALID', 'WITHOUT_EXPIRY'].includes(expiryStatus)) {
    fail(400, 'Informe uma situação de validade válida.', 'INVALID_TRANSFERRED_LOT_CUSTODY_EXPIRY_STATUS');
  }
  if (qualityStatus !== undefined && !['HELD', 'CLEAR'].includes(qualityStatus)) {
    fail(400, 'Informe uma situação de qualidade válida.', 'INVALID_TRANSFERRED_LOT_CUSTODY_QUALITY_STATUS');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar os totais da custódia.', 'INVALID_TRANSFERRED_LOT_CUSTODY_SUMMARY');
  }
  const days = typeof expiryDays === 'string' && /^(0|[1-9]\d{0,2})$/.test(expiryDays) ? Number(expiryDays) : expiryDays ?? 30;
  if (!Number.isInteger(days) || days < 0 || days > 365) {
    fail(400, 'Informe um horizonte de 0 a 365 dias.', 'INVALID_TRANSFERRED_LOT_CUSTODY_EXPIRY_DAYS');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 lotes em custódia.', 'INVALID_TRANSFERRED_LOT_CUSTODY_LIMIT');
  }
  const position = custodyCursor(cursor);
  const paged = limit !== undefined || cursor !== undefined;
  const detailed = expiryStatus !== undefined || expiryDays !== undefined || qualityStatus !== undefined || summary === '1' || paged;
  const { rows: [row] } = await db.query(`WITH clock AS (SELECT erp_lot_business_date($1, $2) AS today),
    grouped AS (SELECT custody.sku, custody.lot_code AS "lotCode", transfer.origin_branch_id AS "originBranchId",
      dispatch.report_id AS "reportId", sum(custody.available)::text AS quantity, to_char(expiry.expires_on, 'YYYY-MM-DD') AS "expiresOn",
      coalesce(expiry.expires_on < clock.today, false) AS "expiredAtDestination",
      CASE WHEN expiry.expires_on IS NULL THEN 'WITHOUT_EXPIRY'
        WHEN expiry.expires_on < clock.today THEN 'EXPIRED' WHEN expiry.expires_on <= clock.today + $5::int THEN 'DUE_SOON'
        ELSE 'VALID' END AS "expiryStatus",
      EXISTS (SELECT 1 FROM erp_production_lot_active_quality_hold quality WHERE quality.report_id = dispatch.report_id) AS "qualityHeld"
    FROM erp_transferred_lot_custody_balance custody
    JOIN erp_transferred_lot_dispatch dispatch USING (transfer_id, sku, lot_code)
    JOIN erp_stock_transfer transfer ON transfer.id = custody.transfer_id
    LEFT JOIN erp_production_lot_expiry expiry ON expiry.report_id = dispatch.report_id
    CROSS JOIN clock
    WHERE custody.company_id = $1 AND custody.branch_id = $2 AND custody.available > 0
      AND ($3::text IS NULL OR custody.sku = $3)
    GROUP BY custody.sku, custody.lot_code, transfer.origin_branch_id, dispatch.report_id, expiry.expires_on, clock.today
    ), filtered AS (
      SELECT * FROM grouped WHERE ($6::text IS NULL OR "expiryStatus" = $6)
        AND ($7::boolean IS NULL OR "qualityHeld" = $7)
    ), anchor AS (
      SELECT sku, "lotCode", "originBranchId", "reportId" FROM filtered
      WHERE (sku, "lotCode", "originBranchId", "reportId") = ($9::text, $10::text, $11::text, $12::uuid)
    ), page AS (
      SELECT * FROM filtered WHERE $12::uuid IS NULL
        OR (sku, "lotCode", "originBranchId", "reportId") > (SELECT * FROM anchor)
      ORDER BY sku, "lotCode", "originBranchId", "reportId" LIMIT $4
    ),
    totals AS (
      SELECT "expiryStatus", "qualityHeld", count(*)::text AS "lotCount"
      FROM filtered WHERE $8::boolean GROUP BY "expiryStatus", "qualityHeld"
    )
    SELECT to_char(today, 'YYYY-MM-DD') AS "asOf",
      ($12::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      ARRAY(SELECT CASE WHEN $8::boolean THEN to_jsonb(page) ELSE to_jsonb(page) - 'expiryStatus' END
        FROM page ORDER BY sku, "lotCode", "originBranchId", "reportId") AS lots,
      CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
      ARRAY(SELECT to_jsonb(totals) FROM totals ORDER BY "expiryStatus", "qualityHeld") AS summary
    FROM clock`, [...params, product || null, size + 1, days, expiryStatus ?? null,
    qualityStatus === undefined ? null : qualityStatus === 'HELD', detailed, ...position]);
  if (!row.cursorFound) fail(400, 'Use um cursor de lote do recorte da filial.', 'INVALID_TRANSFERRED_LOT_CUSTODY_CURSOR');
  const lots = row.lots.slice(0, size);
  const truncated = row.lots.length > size;
  const last = lots.at(-1);
  const filters = { ...(product ? { sku: product } : {}), ...(expiryStatus === undefined ? {} : { expiryStatus }),
    ...(qualityStatus === undefined ? {} : { qualityStatus }), ...(detailed ? { expiryDays: days } : {}),
    ...(summary === undefined ? {} : { summary }), ...(limit === undefined ? {} : { limit: size }),
    ...(cursor === undefined ? {} : { cursor: JSON.stringify(position) }) };
  return { filters, report: { lots, truncated,
    ...(paged ? { nextCursor: truncated ? JSON.stringify([last.sku, last.lotCode, last.originBranchId, last.reportId]) : null } : {}),
    ...(detailed ? { asOf: row.asOf, filteredCount: row.filteredCount, summary: row.summary } : {}) } };
}

export async function listTransferredLotCustody(db, actor, selection) {
  return (await readTransferredLotCustody(db, actor, selection)).report;
}

export async function exportTransferredLotCustody(db, actor, selection) {
  const { filters, report } = await readTransferredLotCustody(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function createStockTransfer(client, actor, payload = {}) {
  const params = scope(actor, ['warehouse']);
  const destination = requiredText(payload.destinationBranchId, 'a filial de destino', 160);
  const reference = requiredText(payload.reference, 'a referência da transferência', 120);
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  if (destination === actor.branchId) fail(400, 'A origem e o destino devem ser filiais diferentes.', 'STOCK_TRANSFER_SAME_BRANCH');
  const items = transferItems(payload.items);
  stockChanges(items, 1);
  const branch = await client.query('SELECT id FROM erp_branch WHERE company_id = $1 AND id = $2 FOR KEY SHARE', [actor.companyId, destination]);
  if (!branch.rowCount) fail(404, 'Filial de destino não encontrada nesta empresa.', 'STOCK_TRANSFER_DESTINATION_NOT_FOUND');
  const skus = [...new Set(items.map(item => item.sku))];
  const products = await client.query('SELECT sku FROM erp_product WHERE company_id = $1 AND sku = ANY($2::text[]) AND active FOR SHARE',
    [actor.companyId, skus]);
  if (products.rowCount !== skus.length) fail(400, 'Todos os itens devem estar ativos no cadastro da empresa.', 'STOCK_TRANSFER_UNKNOWN_SKU');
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
  const blocker = transferWorkflowBlocker(actor, transfer, action, next);
  if (blocker === 'STOCK_TRANSFER_WRONG_BRANCH') fail(403, 'A ação pertence à outra filial da transferência.', blocker);
  if (blocker === 'STOCK_TRANSFER_STATE') fail(409, 'A situação atual da transferência não permite essa ação.', blocker);
  if (blocker === 'STOCK_TRANSFER_SEGREGATION') fail(403, 'O recebimento deve ser registrado por pessoa diferente de quem expediu.', blocker);
  if (action === 'receive') {
    const remaining = new Map(transfer.remainingItems.map(item => [itemKey(item), item.quantity]));
    const items = receiptItems ?? transfer.remainingItems;
    if (items.some(item => item.quantity > (remaining.get(itemKey(item)) ?? 0))) {
      fail(409, 'A quantidade informada excede o saldo em trânsito do SKU.', 'STOCK_TRANSFER_RECEIPT_EXCEEDS_REMAINDER');
    }
    const record = await client.query(`INSERT INTO erp_stock_transfer_receipt (transfer_id, reference, items, reason, actor_id)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`, [id, reference, JSON.stringify(items), reason, actor.id]);
    if (!record.rowCount) fail(409, 'Já existe um recebimento com esta referência na transferência.', 'STOCK_TRANSFER_DUPLICATE_RECEIPT_REFERENCE');
    await moveStock(client, actor, 'transfer', id, stockChanges(items, 1));
    for (const { sku, lotCode, quantity } of items) {
      if (!lotCode) continue;
      await client.query(`INSERT INTO erp_transferred_lot_custody (receipt_id, transfer_id, company_id, branch_id, sku, lot_code, quantity)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [record.rows[0].id, id, ...params, sku, lotCode, quantity]);
    }
    return getTransfer(client, params, id);
  }
  if (next.delta) {
    await dispatchLots(client, actor, id, transfer.items, reason);
    await moveStock(client, actor, 'transfer', id, stockChanges(transfer.items, next.delta));
  }
  await client.query(`INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id) VALUES ($1,$2,$3,$4)`,
    [id, action, reason, actor.id]);
  return getTransfer(client, params, id);
}
