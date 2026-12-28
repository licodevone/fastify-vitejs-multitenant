import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { previewShipment, readSalesLotCode } from './index.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const readers = ['warehouse', 'sales', 'sales_manager', 'controller', 'transport_dispatcher'];
const pageLimit = 100;
const scopeCondition = 'company_id = $1 AND branch_id = $2 AND sale_id = $3';
const packingFields = `id, sale_id AS "saleId", shipment_id AS "shipmentId", reference, reason, items,
  created_by AS "createdBy", created_at AS "createdAt"`;
const projection = `${packingFields}, cancelled_by AS "cancelledBy", cancelled_at AS "cancelledAt", cancel_reason AS "cancelReason"`;

function scope(actor, saleId, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à conferência de embalagem.', 'DISPATCH_PACKING_ACCESS_DENIED');
  }
  if (typeof saleId !== 'string' || !uuid.test(saleId)) fail(400, 'Informe uma venda válida.', 'INVALID_DISPATCH_PACKING_ID');
  return [actor.companyId, actor.branchId, saleId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_DISPATCH_PACKING');
  }
  return value.trim();
}

async function getSale(db, params, lock = false) {
  const { rows: [sale] } = await db.query(`SELECT snapshot FROM erp_sales_order
    WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, params);
  if (!sale) fail(404, 'Venda não encontrada nesta filial.', 'DISPATCH_PACKING_SALE_NOT_FOUND');
  return sale.snapshot;
}

function view(plan, sale) {
  const shipped = sale.shipments.some(shipment => shipment.dispatchPackingId === plan.id);
  return { ...plan, status: shipped ? 'SHIPPED' : plan.cancelledAt ? 'CANCELLED' : 'VERIFIED' };
}

async function readDispatchPacking(db, actor, saleId, { status, shipmentId, reference, sku, lotCode, limit, cursor, asOf } = {}) {
  const params = scope(actor, saleId);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_DISPATCH_PACKING_CUTOFF');
  }
  if (status !== undefined && !['SHIPPED', 'CANCELLED', 'VERIFIED'].includes(status)) {
    fail(400, 'Informe uma situação válida da conferência de embalagem.', 'INVALID_DISPATCH_PACKING_STATUS');
  }
  const shipment = shipmentId === undefined ? undefined : requiredText(shipmentId, 'o identificador da expedição', 120);
  const term = reference === undefined ? undefined : requiredText(reference, 'o trecho da referência da conferência', 120);
  const product = sku === undefined ? undefined : requiredText(sku, 'o SKU completo', 120);
  const lot = readSalesLotCode(lotCode);
  const size = limit === undefined ? pageLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageLimit) {
    fail(400, 'Informe um limite de 1 a 100 conferências.', 'INVALID_DISPATCH_PACKING_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a conferência de embalagem.', 'INVALID_DISPATCH_PACKING_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const sale = await getSale(db, params);
  const cutoffEnd = asOf === undefined ? null : Date.parse(`${asOf}T00:00:00Z`) + 86_400_000;
  const shippedIds = sale.shipments.filter(shipment => shipment.dispatchPackingId &&
    (cutoffEnd === null || Date.parse(shipment.occurredAt) < cutoffEnd)).map(shipment => shipment.dispatchPackingId);
  const { rows } = await db.query(`WITH boundary AS (
    SELECT (($13::date + 1)::timestamp AT TIME ZONE 'UTC') AS end_at
  ), scoped AS (
    SELECT ${packingFields},
      CASE WHEN cancellation.visible THEN cancelled_by END AS "cancelledBy",
      CASE WHEN cancellation.visible THEN cancelled_at END AS "cancelledAt",
      CASE WHEN cancellation.visible THEN cancel_reason END AS "cancelReason",
      CASE WHEN id = ANY($4::uuid[]) THEN 'SHIPPED'
      WHEN cancellation.visible THEN 'CANCELLED' ELSE 'VERIFIED' END AS status
    FROM erp_dispatch_packing CROSS JOIN boundary
    CROSS JOIN LATERAL (SELECT cancelled_at IS NOT NULL AND (end_at IS NULL OR cancelled_at < end_at) AS visible) cancellation
    WHERE ${scopeCondition} AND ($5::text IS NULL OR shipment_id = $5)
      AND (end_at IS NULL OR created_at < end_at)
      AND ($6::text IS NULL OR strpos(lower(reference), lower($6)) > 0)
      AND (($11::text IS NULL AND $12::text IS NULL)
        OR items @> jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('sku', $11::text, 'lotCode', $12::text))))
  ), anchor AS (
    SELECT "createdAt", id FROM scoped WHERE id = $9
  ), filtered AS (
    SELECT * FROM scoped WHERE ($7::text IS NULL OR status = $7)
  ), page AS (
    SELECT * FROM filtered WHERE ($9::uuid IS NULL OR ("createdAt", id) < (SELECT "createdAt", id FROM anchor))
    ORDER BY "createdAt" DESC, id DESC LIMIT $8
  ) SELECT page.*, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
    CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount"
    FROM (SELECT 1) report LEFT JOIN page ON true ORDER BY "createdAt" DESC, id DESC`,
  [...params, shippedIds, shipment ?? null, term ?? null, status ?? null, size + 1, cursor ?? null, paged, product ?? null, lot ?? null, asOf ?? null]);
  const { cursorFound, filteredCount } = rows[0];
  if (!cursorFound) fail(400, 'Use um cursor da venda e da expedição consultadas.', 'INVALID_DISPATCH_PACKING_CURSOR');
  const plans = rows[0].id ? rows.slice(0, size).map(({ cursorFound, filteredCount, ...plan }) => plan) : [];
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status, shipmentId: shipment, reference: term, sku: product, lotCode: lot, asOf, cursor: cursor?.toLowerCase(),
    limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined));
  return { filters, registry: { plans, truncated, ...(paged ? { filteredCount } : {}),
    ...(paged || truncated ? { nextCursor: truncated ? plans.at(-1).id : null } : {}) } };
}

export async function listDispatchPacking(db, actor, saleId, selection) {
  return (await readDispatchPacking(db, actor, saleId, selection)).registry;
}

export async function exportDispatchPacking(db, actor, saleId, selection) {
  const { filters, registry } = await readDispatchPacking(db, actor, saleId, selection);
  return { schemaVersion: 1, saleId: saleId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...registry };
}

export async function createDispatchPacking(client, actor, saleId, payload = {}) {
  const params = scope(actor, saleId, ['warehouse']);
  const shipmentId = requiredText(payload.shipmentId, 'a identificação proposta da expedição', 120);
  const reference = requiredText(payload.reference, 'a referência da conferência', 120);
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  if (!Array.isArray(payload.items) || payload.items.some(item => item?.positionId !== 'principal')) {
    fail(400, 'Use a posição principal da filial.', 'INVALID_DISPATCH_PACKING');
  }
  const sale = await getSale(client, params, true);
  const shipment = previewShipment({ ...sale, releases: sale.releases ?? [] }, { ...payload, shipmentId });
  const { rows: [plan] } = await client.query(`INSERT INTO erp_dispatch_packing
    (id, company_id, branch_id, sale_id, shipment_id, reference, reason, items, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${projection}`,
  [randomUUID(), ...params, shipment.id, reference, reason, JSON.stringify(shipment.items), actor.id]);
  if (!plan) fail(409, 'A referência já foi usada ou esta expedição já tem conferência ativa.', 'DISPATCH_PACKING_DUPLICATE');
  return view(plan, sale);
}

export async function cancelDispatchPacking(client, actor, saleId, planId, { reason } = {}) {
  const params = scope(actor, saleId, ['warehouse']);
  if (typeof planId !== 'string' || !uuid.test(planId)) fail(400, 'Informe uma conferência válida.', 'INVALID_DISPATCH_PACKING_ID');
  const justification = requiredText(reason, 'a justificativa do cancelamento', 400);
  const sale = await getSale(client, params, true);
  const { rows: [current] } = await client.query(`SELECT ${projection} FROM erp_dispatch_packing WHERE ${scopeCondition} AND id = $4`, [...params, planId]);
  if (!current) fail(404, 'Conferência não encontrada nesta filial.', 'DISPATCH_PACKING_NOT_FOUND');
  if (view(current, sale).status !== 'VERIFIED') fail(409, 'Esta conferência já foi encerrada.', 'DISPATCH_PACKING_CLOSED');
  const { rows: [plan] } = await client.query(`UPDATE erp_dispatch_packing SET cancelled_by = $5, cancelled_at = clock_timestamp(),
    cancel_reason = $6 WHERE ${scopeCondition} AND id = $4 RETURNING ${projection}`, [...params, planId, actor.id, justification]);
  return view(plan, sale);
}

function lineKey(item) { return JSON.stringify([item.allocationId, item.sku, item.positionId, item.lotCode ?? null]); }

export async function matchDispatchPacking(client, actor, saleId, shipment) {
  const params = scope(actor, saleId, ['warehouse']);
  const { rows: [plan] } = await client.query(`SELECT ${projection} FROM erp_dispatch_packing WHERE ${scopeCondition} AND shipment_id = $4
    ORDER BY cancelled_at ASC NULLS FIRST, created_at DESC LIMIT 1`, [...params, shipment.id]);
  if (!plan) return;
  if (plan.cancelledAt) fail(409, 'Registre uma nova conferência para esta expedição.', 'DISPATCH_PACKING_REVERIFY_REQUIRED');
  const confirmed = new Map(plan.items.map(item => [lineKey(item), item.quantity]));
  if (confirmed.size !== shipment.items.length || shipment.items.some(item => confirmed.get(lineKey(item)) !== item.quantity)) {
    fail(409, 'Os itens da expedição divergem da conferência de embalagem.', 'DISPATCH_PACKING_MISMATCH');
  }
  return plan.id;
}
