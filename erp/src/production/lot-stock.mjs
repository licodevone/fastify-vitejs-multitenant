import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock, stockPosition } from '../platform/stock.mjs';

const pattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const readers = ['controller', 'warehouse'];
const qualityReaders = [...readers, 'quality_inspector', 'quality_manager'];
const actionRoles = new Map([['initialize', 'controller'], ['issue', 'warehouse'], ['release', 'controller']]);
const pageSize = 100;
export const outputReversalEvidence = `CASE WHEN output_reversal.id IS NOT NULL THEN jsonb_build_object(
  'id', output_reversal.id, 'reversedAt', output_reversal.reversed_at,
  'reversedBy', output_reversal.reversed_by, 'reason', output_reversal.reason) END`;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso à operação por lote.', 'PRODUCTION_LOT_STOCK_ACCESS_DENIED');
}

export function canReadProductionLotStock(actor) {
  return readers.includes(actor?.role);
}

function identity({ sku, lotCode }) {
  if (typeof sku !== 'string' || typeof lotCode !== 'string' || !pattern.test(sku.trim()) || !pattern.test(lotCode.trim().toUpperCase())) {
    fail(400, 'Informe o SKU e o código do lote de fabricação.', 'INVALID_PRODUCTION_LOT_STOCK_FILTER');
  }
  return { sku: sku.trim(), lotCode: lotCode.trim().toUpperCase() };
}

async function snapshot(db, actor, sku, lotCode) {
  const { rows: [lot] } = await db.query(
    `SELECT report.id AS "reportId", report.order_id AS "productionOrderId", report.lot_sku AS sku, report.lot_code AS "lotCode",
            report.quantity::text AS "producedQuantity", tag.quantity::text, ${outputReversalEvidence} AS "outputReversal",
            tag.reserved::text AS "lotReserved",
            (CASE WHEN hold.id IS NULL AND NOT validity.expired THEN tag.quantity - tag.reserved ELSE 0 END)::text AS "lotAvailable",
            to_char(expiry.expires_on, 'YYYY-MM-DD') AS "expiresOn", validity.expired,
            to_char(branch_day.business_date, 'YYYY-MM-DD') AS "businessDate",
            CASE WHEN expiry.report_id IS NOT NULL THEN jsonb_build_object('recordedBy', expiry.recorded_by,
              'recordedAt', expiry.recorded_at, 'reason', expiry.reason) END AS "expiryEvidence",
            CASE WHEN hold.id IS NOT NULL THEN jsonb_build_object('id', hold.id, 'inspectionId', hold.inspection_id,
              'reason', hold.reason, 'heldBy', hold.held_by, 'heldAt', hold.held_at) END AS "qualityHold",
            COALESCE(stock.on_hand, 0)::text AS "onHand",
            COALESCE(stock.reserved, 0)::text AS reserved,
            (COALESCE(stock.on_hand, 0) - COALESCE(stock.reserved, 0) - COALESCE(protected.quantity, 0))::text AS "unassignedAvailable",
            ARRAY(SELECT jsonb_strip_nulls(jsonb_build_object('id', event.id, 'action', event.action, 'quantity', event.quantity::text,
                 'actorId', event.actor_id, 'reason', event.reason, 'occurredAt', event.occurred_at,
                 'saleOrderId', event.sale_order_id, 'saleStockEffectId', event.sale_stock_effect_id, 'transferId', event.transfer_id,
                 'productionOutputReportId', event.output_report_id))
              FROM (
                SELECT history.id, history.action, history.quantity, history.actor_id, history.reason, history.occurred_at,
                  history.sale_order_id, history.sale_stock_effect_id, history.transfer_id, NULL::uuid AS output_report_id
                FROM erp_production_lot_stock_event history WHERE history.report_id = report.id
                UNION ALL
                SELECT destination.id, 'production_consume', input.quantity, destination.reported_by, destination.reason, destination.reported_at,
                  NULL, NULL, NULL, destination.id
                FROM erp_production_input_lot input JOIN erp_production_report destination ON destination.id = input.output_report_id
                WHERE input.input_report_id = report.id
                UNION ALL
                SELECT reversal.id, 'production_input_return', input.quantity, reversal.reversed_by, reversal.reason, reversal.reversed_at,
                  NULL, NULL, NULL, input.output_report_id
                FROM erp_production_input_lot input
                JOIN erp_production_output_reversal reversal ON reversal.report_id = input.output_report_id
                WHERE input.input_report_id = report.id
              ) event
              ORDER BY event.occurred_at DESC, event.id DESC LIMIT $5) AS events
       FROM erp_production_report report
       LEFT JOIN erp_production_output_reversal output_reversal ON output_reversal.report_id = report.id
       LEFT JOIN erp_production_lot_stock tag ON tag.report_id = report.id
       LEFT JOIN erp_production_lot_expiry expiry ON expiry.report_id = tag.report_id
       CROSS JOIN LATERAL (SELECT erp_lot_business_date(report.company_id, report.lot_branch_id) AS business_date) branch_day
       CROSS JOIN LATERAL (SELECT coalesce(expiry.expires_on < branch_day.business_date, false) AS expired) validity
       LEFT JOIN LATERAL (SELECT * FROM erp_production_lot_active_quality_hold WHERE report_id = report.id
         ORDER BY held_at DESC, id DESC LIMIT 1) hold ON true
       LEFT JOIN erp_stock_position stock ON stock.company_id = report.company_id
         AND stock.branch_id = report.lot_branch_id AND stock.sku = report.lot_sku
       LEFT JOIN LATERAL (
         SELECT sum(other.quantity) AS quantity FROM erp_lot_protected_stock other
         WHERE other.company_id = report.company_id AND other.branch_id = report.lot_branch_id AND other.sku = report.lot_sku
           AND other.quantity > 0
       ) protected ON true
       WHERE report.company_id = $1 AND report.lot_branch_id = $2 AND report.lot_sku = $3 AND report.lot_code = $4`,
    [actor.companyId, actor.branchId, sku, lotCode, pageSize + 1],
  );
  if (!lot) fail(404, 'Lote de produção não encontrado nesta filial.', 'PRODUCTION_LOT_NOT_FOUND');
  const { events, ...values } = lot;
  return { ...values, status: lot.quantity === null ? 'UNVERIFIED' : 'TRACKED',
    events: events.slice(0, pageSize), truncated: events.length > pageSize };
}

export async function getProductionLotStock(db, actor, filter = {}) {
  authorize(actor, readers);
  const { sku, lotCode } = identity(filter);
  return snapshot(db, actor, sku, lotCode);
}

export async function getProductionLotReversalEvidence(db, actor, filter = {}) {
  const lot = await getProductionLotStock(db, actor, filter);
  const { rows: [evidence] } = await db.query(`WITH movements AS (
      SELECT action, sum(quantity)::text AS quantity, count(*)::text AS count
      FROM erp_production_lot_stock_event WHERE report_id = $1 GROUP BY action
      UNION ALL
      SELECT 'production_input_return', sum(input.quantity)::text, count(*)::text
      FROM erp_production_input_lot input JOIN erp_production_output_reversal reversal ON reversal.report_id = input.output_report_id
      WHERE input.input_report_id = $1 HAVING count(*) > 0
    ) SELECT (SELECT jsonb_build_object('quantity', coalesce(sum(quantity), 0)::text, 'reportCount', count(*)::text)
      FROM erp_production_input_lot WHERE input_report_id = $1) AS "productionConsumption",
      coalesce((SELECT jsonb_agg(to_jsonb(movements) ORDER BY action) FROM movements), '[]') AS movements`, [lot.reportId]);

  const blockers = [];
  if (lot.outputReversal) blockers.push('OUTPUT_ALREADY_REVERSED');
  let unreservedQuantity = null;
  if (lot.status === 'UNVERIFIED') blockers.push('UNVERIFIED_STOCK');
  else {
    const reserved = BigInt(lot.lotReserved);
    const unreserved = BigInt(lot.quantity) - reserved;
    unreservedQuantity = unreserved.toString();
    if (reserved > 0n) blockers.push('RESERVED_QUANTITY');
    if (unreserved < BigInt(lot.producedQuantity)) blockers.push('INSUFFICIENT_LOCAL_UNRESERVED');
  }
  if (evidence.productionConsumption.quantity !== '0') blockers.push('PRODUCTION_CONSUMPTION_RECORDED');
  if (lot.qualityHold) blockers.push('QUALITY_HOLD');

  return { sku: lot.sku, lotCode: lot.lotCode, reportId: lot.reportId, producedQuantity: lot.producedQuantity,
    lotStatus: lot.status, quantity: lot.quantity, lotReserved: lot.lotReserved, unreservedQuantity, ...evidence, blockers,
    status: blockers.length ? 'BLOCKING_EVIDENCE' : 'REQUIRES_REVIEW' };
}

export async function exportProductionLotReversalEvidence(db, actor, filter = {}) {
  const evidence = await getProductionLotReversalEvidence(db, actor, filter);
  return { schemaVersion: 1, ...evidence };
}

async function readProductionLotStockQueue(db, actor, {
  sku, lotCode, productionOrderId, status, reversalStatus, reportedFrom, reportedTo, limit = pageSize, cursor,
} = {}) {
  authorize(actor, readers);
  const product = typeof sku === 'string' ? sku.trim() : '';
  const lot = typeof lotCode === 'string' ? lotCode.trim().toUpperCase() : '';
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((sku !== undefined && !pattern.test(product)) || (lotCode !== undefined && !pattern.test(lot))
    || (productionOrderId !== undefined && (typeof productionOrderId !== 'string' || productionOrderId.length !== 36 || !uuid.test(productionOrderId)))
    || (status !== undefined && !['UNVERIFIED', 'TRACKED'].includes(status))
    || (reversalStatus !== undefined && !['REVERSED', 'NOT_REVERSED'].includes(reversalStatus))
    || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe filtros válidos de SKU, lote, ordem de produção, situação e limite de 1 a 100.', 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_FILTER');
  }
  if ((reportedFrom !== undefined && !isBusinessDate(reportedFrom))
    || (reportedTo !== undefined && !isBusinessDate(reportedTo))
    || (reportedFrom !== undefined && reportedTo !== undefined && reportedFrom > reportedTo)) {
    fail(400, 'Informe datas de apontamento válidas em ordem crescente (UTC).', 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_REPORT_DATES');
  }
  const position = typeof cursor === 'string' && cursor.length === 38 ? cursor.split('/') : [];
  const [cursorGroup, cursorId] = position;
  if (cursor !== undefined && (position.length !== 2 || !['0', '1'].includes(cursorGroup) || !uuid.test(cursorId))) {
    fail(400, 'Informe um cursor válido para a fila de lotes.', 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_CURSOR');
  }
  const { rows: [{ lots: rows, cursorFound }] } = await db.query(`WITH anchor AS (
    SELECT id, reported_at FROM erp_production_report
    WHERE id = $9::uuid AND company_id = $1 AND lot_branch_id = $2 AND lot_code IS NOT NULL
  ), page AS (
    SELECT report.id AS "reportId", report.order_id AS "productionOrderId",
      report.lot_sku AS sku, report.lot_code AS "lotCode", report.quantity::text AS "producedQuantity",
      tag.quantity::text, tag.reserved::text AS "lotReserved", ${outputReversalEvidence} AS "outputReversal",
      CASE WHEN tag.report_id IS NULL THEN 'UNVERIFIED' ELSE 'TRACKED' END AS status,
      (tag.report_id IS NOT NULL) AS tracked, report.reported_at
    FROM erp_production_report report
    LEFT JOIN erp_production_output_reversal output_reversal ON output_reversal.report_id = report.id
    LEFT JOIN erp_production_lot_stock tag ON tag.report_id = report.id
    WHERE report.company_id = $1 AND report.lot_branch_id = $2 AND report.lot_code IS NOT NULL
      AND ($3::text IS NULL OR report.lot_sku = $3)
      AND ($4::text IS NULL OR (tag.report_id IS NULL AND $4 = 'UNVERIFIED') OR (tag.report_id IS NOT NULL AND $4 = 'TRACKED'))
      AND ($6::text IS NULL OR (output_reversal.id IS NOT NULL) = ($6 = 'REVERSED'))
      AND ($7::text IS NULL OR report.lot_code = $7) AND ($8::uuid IS NULL OR report.order_id = $8)
      AND ($11::date IS NULL OR report.reported_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
      AND ($12::date IS NULL OR report.reported_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND ($9::uuid IS NULL OR (report.id <> $9 AND
        (tag.report_id IS NOT NULL, report.reported_at, report.id) >
        (SELECT $10::boolean, reported_at, id FROM anchor)))
    ORDER BY tracked, report.reported_at, report.id LIMIT $5
  )
  SELECT coalesce((SELECT jsonb_agg(to_jsonb(page) - 'tracked' - 'reported_at' ORDER BY tracked, reported_at, "reportId")
      FROM page), '[]') AS lots,
    ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"`,
  [actor.companyId, actor.branchId, product || null, status ?? null, size + 1, reversalStatus ?? null, lot || null,
    productionOrderId ?? null, cursorId ?? null, cursorGroup === '1', reportedFrom ?? null, reportedTo ?? null]);
  if (!cursorFound) fail(400, 'Informe um cursor da filial consultada.', 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_CURSOR');
  const lots = rows.slice(0, size);
  const truncated = rows.length > size;
  const last = lots.at(-1);
  return {
    filters: { sku: product || null, status: status ?? null, reversalStatus: reversalStatus ?? null, limit: size,
      ...(lotCode === undefined ? {} : { lotCode: lot }),
      ...(productionOrderId === undefined ? {} : { productionOrderId: productionOrderId.toLowerCase() }),
      ...(reportedFrom === undefined ? {} : { reportedFrom }), ...(reportedTo === undefined ? {} : { reportedTo }),
      ...(cursor === undefined ? {} : { cursor: `${cursorGroup}/${cursorId.toLowerCase()}` }) },
    lots,
    truncated,
    ...(truncated || cursor !== undefined ? { nextCursor: truncated ? `${last.status === 'TRACKED' ? 1 : 0}/${last.reportId}` : null } : {}),
  };
}

export async function listProductionLotStockQueue(db, actor, selection) {
  const { filters, ...result } = await readProductionLotStockQueue(db, actor, selection);
  return result;
}

export async function exportProductionLotStockQueue(db, actor, selection) {
  return { schemaVersion: 1, ...await readProductionLotStockQueue(db, actor, selection) };
}

export async function recordProductionLotExpiry(client, actor, input = {}) {
  authorize(actor, ['controller']);
  const { sku, lotCode } = identity(input);
  const { expiresOn, reason } = input;
  if (Object.keys(input).some(key => !['sku', 'lotCode', 'expiresOn', 'reason'].includes(key)) || !isBusinessDate(expiresOn)
    || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma data de validade e a justificativa do registro.', 'INVALID_PRODUCTION_LOT_EXPIRY');
  }
  await stockPosition(client, actor, sku);
  const lot = await snapshot(client, actor, sku, lotCode);
  if (lot.status !== 'TRACKED') fail(409, 'Registre a contagem física antes de definir a validade.', 'PRODUCTION_LOT_EXPIRY_UNTRACKED');
  if (lot.expiresOn !== null) fail(409, 'A validade deste lote já foi registrada.', 'PRODUCTION_LOT_EXPIRY_RECORDED');
  await client.query(`INSERT INTO erp_production_lot_expiry (report_id, expires_on, reason, recorded_by) VALUES ($1,$2,$3,$4)`,
    [lot.reportId, expiresOn, reason.trim(), actor.id]);
  return snapshot(client, actor, sku, lotCode);
}

export async function getProductionLotQuality(db, actor, filter = {}) {
  authorize(actor, qualityReaders);
  const { sku, lotCode } = identity(filter);
  const lot = await snapshot(db, actor, sku, lotCode);
  const { rows } = await db.query(`SELECT hold.id, hold.inspection_id AS "inspectionId", hold.reason,
      hold.held_by AS "heldBy", hold.held_at AS "heldAt", release.released_by AS "releasedBy",
      release.released_at AS "releasedAt", release.reason AS "releaseReason"
    FROM erp_production_lot_quality_hold hold LEFT JOIN erp_production_lot_quality_release release ON release.hold_id = hold.id
    WHERE hold.report_id = $1 ORDER BY hold.held_at DESC, hold.id DESC LIMIT $2`, [lot.reportId, pageSize + 1]);
  return { lot, holds: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function actOnProductionLotQuality(client, actor, input = {}) {
  authorize(actor, qualityReaders);
  const { sku, lotCode } = identity(input);
  const { action, reason, inspectionId, holdId } = input;
  const validId = value => typeof value === 'string' && uuid.test(value);
  if (!['hold', 'release'].includes(action) || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400
    || reason.includes('\0') || (action === 'hold' && (holdId !== undefined || (inspectionId !== undefined && !validId(inspectionId))))
    || (action === 'release' && (!validId(holdId) || inspectionId !== undefined))) {
    fail(400, 'Informe uma operação de qualidade válida, seu identificador quando necessário e a justificativa.', 'INVALID_PRODUCTION_LOT_QUALITY_INPUT');
  }
  authorize(actor, [action === 'hold' ? 'quality_inspector' : 'quality_manager']);
  await stockPosition(client, actor, sku);
  const lot = await snapshot(client, actor, sku, lotCode);
  if (lot.status !== 'TRACKED') fail(409, 'Registre a contagem física do lote antes de controlar sua qualidade.', 'PRODUCTION_LOT_QUALITY_UNTRACKED');

  if (action === 'hold') {
    if (lot.qualityHold) fail(409, 'O lote já está bloqueado pela qualidade.', 'PRODUCTION_LOT_ALREADY_HELD');
    if (inspectionId !== undefined) {
      const inspection = await client.query(`SELECT 1 FROM erp_quality_inspection inspection JOIN erp_production_report report
        ON report.company_id = inspection.company_id AND report.lot_branch_id = inspection.branch_id
          AND report.order_id = inspection.production_order_id AND report.lot_sku = inspection.sku
        WHERE report.id = $1 AND inspection.id = $2`, [lot.reportId, inspectionId]);
      if (!inspection.rowCount) fail(404, 'Inspeção não encontrada para a ordem que originou o lote.', 'PRODUCTION_LOT_INSPECTION_NOT_FOUND');
    }
    await client.query(`INSERT INTO erp_production_lot_quality_hold (id, report_id, inspection_id, held_by, reason)
      VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), lot.reportId, inspectionId ?? null, actor.id, reason.trim()]);
  } else {
    if (lot.qualityHold?.id !== holdId.toLowerCase()) fail(409, 'O bloqueio do lote mudou. Consulte o lote novamente.', 'PRODUCTION_LOT_HOLD_CHANGED');
    if (lot.qualityHold.heldBy === actor.id) fail(403, 'A liberação exige revisão independente.', 'PRODUCTION_LOT_QUALITY_SEGREGATION');
    if (lot.qualityHold.inspectionId) {
      const { rows: [inspection] } = await client.query(`SELECT inspection.result, treatment.status FROM erp_quality_inspection inspection
        LEFT JOIN erp_quality_treatment treatment ON treatment.inspection_id = inspection.id WHERE inspection.id = $1`, [lot.qualityHold.inspectionId]);
      if (inspection.result === 'FAIL' && inspection.status !== 'RESOLVED') {
        fail(409, 'Resolva o tratamento corretivo da inspeção antes de liberar o lote.', 'PRODUCTION_LOT_TREATMENT_PENDING');
      }
    }
    await client.query(`INSERT INTO erp_production_lot_quality_release (hold_id, released_by, reason)
      VALUES ($1,$2,$3)`, [holdId, actor.id, reason.trim()]);
  }
  return getProductionLotQuality(client, actor, { sku, lotCode });
}

export async function actOnProductionLotStock(client, actor, input = {}) {
  authorize(actor, readers);
  const { action, quantity, reason } = input;
  if (!actionRoles.has(action)) fail(400, 'Informe uma operação de lote válida.', 'INVALID_PRODUCTION_LOT_STOCK_ACTION');
  authorize(actor, [actionRoles.get(action)]);
  const { sku, lotCode } = identity(input);
  if (Object.keys(input).some(key => !['sku', 'lotCode', 'action', 'quantity', 'reason'].includes(key))
    || !Number.isSafeInteger(quantity) || quantity < (action === 'initialize' ? 0 : 1)
    || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe a quantidade inteira e a justificativa da operação.', 'INVALID_PRODUCTION_LOT_STOCK_INPUT');
  }

  // Aggregate stock is the serialization point for both tagged and unassigned units.
  await stockPosition(client, actor, sku);
  const lot = await snapshot(client, actor, sku, lotCode);
  if (action === 'initialize') {
    if (lot.status === 'TRACKED') fail(409, 'O lote já tem saldo reconciliado.', 'PRODUCTION_LOT_STOCK_ALREADY_TRACKED');
    if (BigInt(quantity) > BigInt(lot.producedQuantity) || BigInt(quantity) > BigInt(lot.unassignedAvailable)) {
      fail(409, 'A contagem excede a produção do lote ou o estoque disponível sem atribuição.', 'PRODUCTION_LOT_STOCK_LIMIT');
    }
    await client.query(
      'INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity) VALUES ($1,$2,$3,$4,$5)',
      [lot.reportId, actor.companyId, actor.branchId, sku, quantity],
    );
  } else {
    if (lot.qualityHold) fail(409, 'O lote está bloqueado pela qualidade.', 'PRODUCTION_LOT_QUALITY_HELD');
    if (lot.expired && action === 'release') fail(409, 'O lote vencido deve ser baixado de forma identificada.', 'PRODUCTION_LOT_EXPIRED');
    if (lot.status !== 'TRACKED' || BigInt(quantity) > BigInt(lot.quantity) - BigInt(lot.lotReserved)) {
      fail(409, 'O lote precisa ter saldo reconciliado e suficiente.', 'PRODUCTION_LOT_STOCK_INSUFFICIENT');
    }
    await client.query('UPDATE erp_production_lot_stock SET quantity = quantity - $2 WHERE report_id = $1', [lot.reportId, quantity]);
  }

  const eventId = randomUUID();
  if (action === 'issue') {
    await moveStock(client, actor, 'production_lot_issue', eventId, new Map([[sku, { onHand: -quantity, reserved: 0 }]]));
  }
  await client.query(
    'INSERT INTO erp_production_lot_stock_event (id, report_id, action, quantity, actor_id, reason) VALUES ($1,$2,$3,$4,$5,$6)',
    [eventId, lot.reportId, action, quantity, actor.id, reason.trim()],
  );
  return snapshot(client, actor, sku, lotCode);
}

export async function salesStockAvailability(client, actor, sku, lotCode, position) {
  const scope = [actor.companyId, actor.branchId, sku];
  if (lotCode) {
    const { rows: [lot] } = await client.query(
      `SELECT tag.quantity - tag.reserved AS available,
        expiry.expires_on < erp_lot_business_date(tag.company_id, tag.branch_id) AS expired,
        EXISTS (SELECT 1 FROM erp_production_lot_active_quality_hold WHERE report_id = tag.report_id) AS held
       FROM erp_production_report report JOIN erp_production_lot_stock tag ON tag.report_id = report.id
       LEFT JOIN erp_production_lot_expiry expiry ON expiry.report_id = tag.report_id
       WHERE report.company_id = $1 AND report.lot_branch_id = $2 AND report.lot_sku = $3 AND report.lot_code = $4`,
      [...scope, lotCode],
    );
    if (!lot) fail(409, 'Informe um lote com estoque reconciliado nesta filial.', 'SALES_LOT_STOCK_UNAVAILABLE');
    if (lot.held) fail(409, 'O lote está bloqueado pela qualidade.', 'PRODUCTION_LOT_QUALITY_HELD');
    if (lot.expired) fail(409, 'O lote está vencido.', 'PRODUCTION_LOT_EXPIRED');
    return Number(lot.available);
  }
  const { rows: [stock] } = await client.query(
    `SELECT coalesce(sum(quantity), 0) AS protected FROM erp_lot_protected_stock
     WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND quantity > 0`, scope,
  );
  return position.onHand - position.reserved - Number(stock.protected);
}

const saleEffects = new Map([
  ['RESERVE', { action: 'sale_reserve', onHand: 0, reserved: 1, reason: 'Reserva de estoque para venda' }],
  ['SHIP_RESERVED', { action: 'sale_ship', onHand: -1, reserved: -1, reason: 'Expedição de venda' }],
  ['RELEASE_RESERVED', { action: 'sale_release', onHand: 0, reserved: -1, reason: 'Liberação de reserva de venda' }],
  ['RETURN', { action: 'sale_return', onHand: 1, reserved: 0, reason: 'Devolução de venda com conferência física' }],
]);

// The caller locks every affected aggregate stock position before writing lot effects.
export async function recordSalesLotEffects(client, actor, orderId, effects) {
  for (const effect of effects) {
    const { sku, lotCode, kind, quantity, id } = effect;
    if (!lotCode) continue;
    const change = saleEffects.get(kind);
    if (!change) throw new Error(`Efeito de estoque por lote desconhecido: ${kind}`);
    const { rows: [lot] } = await client.query(
      `UPDATE erp_production_lot_stock tag SET quantity = tag.quantity + $5, reserved = tag.reserved + $6
       FROM erp_production_report report
       WHERE report.id = tag.report_id AND report.company_id = $1 AND report.lot_branch_id = $2
         AND report.lot_sku = $3 AND report.lot_code = $4
         AND tag.reserved + $6 BETWEEN 0 AND tag.quantity + $5
       RETURNING tag.report_id`,
      [actor.companyId, actor.branchId, sku, lotCode, change.onHand * quantity, change.reserved * quantity],
    ).catch(error => {
      if (error.code === 'P7101') fail(409, 'O lote está bloqueado pela qualidade.', 'PRODUCTION_LOT_QUALITY_HELD');
      if (error.code === 'P7501') fail(409, 'O lote está vencido.', 'PRODUCTION_LOT_EXPIRED');
      throw error;
    });
    if (!lot) fail(409, 'Saldo ou reserva insuficiente no lote de produção.', 'SALES_LOT_STOCK_CONFLICT');
    await client.query(
      `INSERT INTO erp_production_lot_stock_event
       (id, report_id, action, quantity, actor_id, reason, sale_order_id, sale_stock_effect_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), lot.report_id, change.action, quantity, actor.id, change.reason, orderId, id],
    );
  }
}
