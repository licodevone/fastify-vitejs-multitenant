import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const countStatuses = new Set(['OPEN', 'COUNTED', 'APPROVED', 'REJECTED']);
const countResults = new Set(['UNCOUNTED', 'MATCH', 'SHORTAGE', 'SURPLUS']);
const countLimit = 100;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta operação de inventário.', 'INVENTORY_ACCESS_DENIED');
}

function expose(row) {
  return {
    id: row.id, sku: row.sku, status: row.status,
    expectedOnHand: Number(row.expected_on_hand), expectedReserved: Number(row.expected_reserved),
    countedQuantity: row.counted_quantity === null ? null : Number(row.counted_quantity),
    openedBy: row.opened_by, openedAt: row.opened_at, countedBy: row.counted_by,
    countedAt: row.counted_at, decidedBy: row.decided_by, decidedAt: row.decided_at, reason: row.reason,
  };
}

async function readLockedPosition(client, actor, sku) {
  const scope = [actor.companyId, actor.branchId, sku];
  const { rows: [position] } = await client.query(
    'SELECT on_hand, reserved FROM erp_stock_position WHERE company_id = $1 AND branch_id = $2 AND sku = $3 FOR UPDATE',
    scope,
  );
  if (!position) fail(404, 'Posição de estoque não encontrada na filial.', 'INVENTORY_POSITION_NOT_FOUND');
  const { rows: [movement] } = await client.query(
    'SELECT id FROM erp_stock_movement WHERE company_id = $1 AND branch_id = $2 AND sku = $3 ORDER BY id DESC LIMIT 1',
    scope,
  );
  return { ...position, movementId: movement?.id ?? null };
}

async function readInventoryCounts(db, actor, { status, sku, countId, result, openedFrom, openedTo, cursor, limit } = {}) {
  authorize(actor, ['warehouse', 'controller']);
  if (status !== undefined && !countStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para filtrar as contagens.', 'INVALID_INVENTORY_COUNT_STATUS');
  }
  if (sku !== undefined && (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120 || sku.includes('\0'))) {
    fail(400, 'Informe o SKU completo da contagem.', 'INVALID_INVENTORY_SKU');
  }
  if (countId !== undefined && (typeof countId !== 'string' || countId.length !== 36 || !identifier.test(countId))) {
    fail(400, 'Informe o UUID completo da contagem.', 'INVALID_INVENTORY_COUNT_FILTER_ID');
  }
  if (result !== undefined && !countResults.has(result)) {
    fail(400, 'Informe um resultado válido para filtrar as contagens.', 'INVALID_INVENTORY_COUNT_RESULT');
  }
  if ((openedFrom !== undefined && !isBusinessDate(openedFrom)) || (openedTo !== undefined && !isBusinessDate(openedTo))
    || (openedFrom && openedTo && openedFrom > openedTo)) {
    fail(400, 'Informe um intervalo válido de datas de abertura em UTC.', 'INVALID_INVENTORY_COUNT_DATES');
  }
  const size = limit === undefined ? countLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > countLimit) {
    fail(400, 'Informe um limite de 1 a 100 contagens.', 'INVALID_INVENTORY_COUNT_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !identifier.test(cursor))) {
    fail(400, 'Use um cursor de contagem desta filial.', 'INVALID_INVENTORY_COUNT_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const product = sku?.trim();
  const id = countId?.toLowerCase();
  const { rows } = await db.query(
    `WITH anchor AS (
      SELECT opened_at, id FROM erp_inventory_count WHERE company_id = $1 AND branch_id = $2 AND id = $10::uuid
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM erp_inventory_count WHERE company_id = $1 AND branch_id = $2
      AND ($3::text IS NULL OR status = $3)
      AND ($5::text IS NULL OR sku = $5) AND ($6::uuid IS NULL OR id = $6)
      AND ($7::text IS NULL OR CASE WHEN counted_quantity IS NULL THEN 'UNCOUNTED'
        WHEN counted_quantity = expected_on_hand THEN 'MATCH'
        WHEN counted_quantity < expected_on_hand THEN 'SHORTAGE' ELSE 'SURPLUS' END = $7)
      AND ($8::date IS NULL OR opened_at >= ($8::date::timestamp AT TIME ZONE 'UTC'))
      AND ($9::date IS NULL OR opened_at < (($9::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), page AS (
      SELECT * FROM filtered WHERE $10::uuid IS NULL OR (opened_at, id) < (SELECT opened_at, id FROM anchor)
      ORDER BY opened_at DESC, id DESC LIMIT $4
    ) SELECT page.*, meta.total, ($10::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $11::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
    LEFT JOIN page ON true ORDER BY opened_at DESC, id DESC`,
    [actor.companyId, actor.branchId, status ?? null, size + 1, product ?? null, id ?? null, result ?? null,
      openedFrom ?? null, openedTo ?? null, cursor ?? null, paged],
  );
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de contagem desta filial.', 'INVALID_INVENTORY_COUNT_CURSOR');
  const counts = rows[0].id === null ? [] : rows.slice(0, size).map(expose);
  const truncated = rows.length > size;
  const filters = { status: status ?? null,
    ...Object.fromEntries(Object.entries({ sku: product, countId: id, result, openedFrom, openedTo,
      cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { counts, truncated, ...(paged ? { total: rows[0].total, nextCursor: truncated ? counts.at(-1).id : null } : {}) } };
}

export async function listInventoryCounts(db, actor, selection) {
  return (await readInventoryCounts(db, actor, selection)).report.counts;
}

export async function listInventoryCountPage(db, actor, selection) {
  const { report } = await readInventoryCounts(db, actor, selection);
  return report.total === undefined ? { counts: report.counts } : report;
}

export async function exportInventoryCounts(db, actor, selection) {
  const { filters, report } = await readInventoryCounts(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function openInventoryCount(client, actor, { sku }) {
  authorize(actor, ['warehouse']);
  if (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120) fail(400, 'Informe um SKU válido.', 'INVALID_INVENTORY_SKU');
  sku = sku.trim();
  const position = await readLockedPosition(client, actor, sku);
  const active = await client.query(
    `SELECT id FROM erp_inventory_count WHERE company_id = $1 AND branch_id = $2 AND sku = $3
     AND status IN ('OPEN', 'COUNTED')`, [actor.companyId, actor.branchId, sku],
  );
  if (active.rowCount) fail(409, 'Já existe contagem aberta para este SKU na filial.', 'INVENTORY_COUNT_ACTIVE');
  const { rows: [created] } = await client.query(
    `INSERT INTO erp_inventory_count (id, company_id, branch_id, sku, expected_on_hand, expected_reserved,
       expected_movement_id, status, opened_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'OPEN', $8)
     ON CONFLICT (company_id, branch_id, sku) WHERE status IN ('OPEN', 'COUNTED') DO NOTHING
     RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, sku, position.on_hand, position.reserved, position.movementId, actor.id],
  );
  if (!created) fail(409, 'Já existe contagem aberta para este SKU na filial.', 'INVENTORY_COUNT_ACTIVE');
  return expose(created);
}

export async function applyInventoryCountAction(client, actor, countId, action, { quantity, reason }) {
  if (!['submit', 'approve', 'reject'].includes(action)) fail(400, 'Ação de inventário inválida.', 'INVALID_INVENTORY_ACTION');
  authorize(actor, action === 'submit' ? ['warehouse'] : ['controller']);
  if (typeof countId !== 'string' || !identifier.test(countId)) fail(404, 'Contagem não encontrada.', 'INVENTORY_COUNT_NOT_FOUND');
  const scope = [actor.companyId, actor.branchId, countId];
  const { rows: [count] } = await client.query(
    'SELECT * FROM erp_inventory_count WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!count) fail(404, 'Contagem não encontrada.', 'INVENTORY_COUNT_NOT_FOUND');

  if (action === 'submit') {
    if (count.status !== 'OPEN') fail(409, 'A contagem precisa estar aberta.', 'INVENTORY_COUNT_STATE');
    if (!Number.isSafeInteger(quantity) || quantity < 0) fail(400, 'Informe uma quantidade inteira não negativa.', 'INVALID_INVENTORY_QUANTITY');
    const { rows: [submitted] } = await client.query(
      `UPDATE erp_inventory_count SET status = 'COUNTED', counted_quantity = $4, counted_by = $5, counted_at = clock_timestamp()
       WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *`, [...scope, quantity, actor.id],
    );
    return expose(submitted);
  }

  if (count.opened_by === actor.id || count.counted_by === actor.id) {
    fail(403, 'Quem abriu ou contou não pode decidir a contagem.', 'INVENTORY_SEGREGATION');
  }
  if (count.status !== 'COUNTED' && !(action === 'reject' && count.status === 'OPEN')) {
    fail(409, 'A contagem não está no estado exigido para esta decisão.', 'INVENTORY_COUNT_STATE');
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_INVENTORY_REASON');
  }
  if (action === 'approve') {
    const position = await readLockedPosition(client, actor, count.sku);
    if (position.on_hand !== count.expected_on_hand || position.reserved !== count.expected_reserved
        || position.movementId !== count.expected_movement_id) {
      fail(409, 'Houve movimentação desde a abertura. Rejeite a contagem e abra outra.', 'INVENTORY_STALE_COUNT');
    }
    if (BigInt(count.counted_quantity) < BigInt(position.reserved)) {
      fail(409, 'A quantidade contada é menor que o estoque reservado.', 'INVENTORY_BELOW_RESERVED');
    }
    const delta = Number(count.counted_quantity) - Number(position.on_hand);
    await moveStock(client, actor, 'inventory_count', count.id, new Map([[count.sku, { onHand: delta, reserved: 0 }]]));
  }

  const status = action === 'approve' ? 'APPROVED' : 'REJECTED';
  const { rows: [decided] } = await client.query(
    `UPDATE erp_inventory_count SET status = $4, decided_by = $5, reason = $6, decided_at = clock_timestamp()
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *`, [...scope, status, actor.id, reason.trim()],
  );
  return expose(decided);
}
