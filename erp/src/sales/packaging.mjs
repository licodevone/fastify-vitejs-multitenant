import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { readSalesLotCode } from './index.mjs';

const readers = ['warehouse', 'sales', 'sales_manager', 'controller', 'transport_dispatcher'];
const kinds = ['BOX', 'PALLET', 'BAG', 'OTHER'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pageSize = 100;
const projection = `id, sale_id AS "saleId", shipment_id AS "shipmentId", reference,
  kind, items, reason, created_by AS "createdBy", created_at AS "createdAt"`;

function scope(actor, saleId, shipmentId, roles) {
  if (!roles.includes(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Seu perfil não tem acesso a volumes de expedição.', 'SHIPMENT_PACKAGE_ACCESS_DENIED');
  }
  if (typeof saleId !== 'string' || !uuid.test(saleId)) {
    fail(400, 'Informe um identificador válido para a venda.', 'INVALID_SHIPMENT_PACKAGE');
  }
  return [actor.companyId, actor.branchId, saleId, requiredText(shipmentId, 'a expedição', 120)];
}

function requiredText(value, field, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${limit} caracteres.`, 'INVALID_SHIPMENT_PACKAGE');
  }
  return value.trim();
}

function lineKey({ sku, lotCode }) {
  return JSON.stringify([sku, lotCode ?? null]);
}

function readItems(items) {
  if (!Array.isArray(items) || !items.length || items.length > 100) {
    fail(400, 'Informe de 1 a 100 itens do volume.', 'INVALID_SHIPMENT_PACKAGE');
  }
  const keys = new Set();
  return items.map(raw => {
    const sku = requiredText(raw?.sku, 'o SKU', 120);
    const lotCode = readSalesLotCode(raw.lotCode);
    const quantity = raw.quantity;
    const item = { sku, quantity, ...(lotCode && { lotCode }) };
    const key = lineKey(item);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || keys.has(key)) {
      fail(400, 'Informe quantidade inteira positiva e use cada SKU e lote uma única vez por volume.', 'INVALID_SHIPMENT_PACKAGE');
    }
    keys.add(key);
    return item;
  });
}

async function findShipment(db, params, lock = false) {
  const { rows: [sale] } = await db.query(`SELECT snapshot->'shipments' AS shipments FROM erp_sales_order
    WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, params.slice(0, 3));
  const shipment = sale?.shipments?.find(item => item.id === params[3]);
  if (!shipment) fail(404, 'Expedição não encontrada nesta filial.', 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND');
  return shipment;
}

async function registry(db, params) {
  const { rows: [result] } = await db.query(`WITH packages AS MATERIALIZED (
      SELECT ${projection} FROM erp_shipment_package WHERE company_id = $1 AND branch_id = $2 AND sale_id = $3 AND shipment_id = $4
    )
    SELECT ARRAY(SELECT row_to_json(recent) FROM packages recent ORDER BY "createdAt" DESC, id DESC LIMIT $5) AS packages,
      ARRAY(SELECT jsonb_strip_nulls(jsonb_build_object('sku', item->>'sku', 'lotCode', item->>'lotCode',
        'quantity', sum((item->>'quantity')::numeric))) FROM packages CROSS JOIN LATERAL jsonb_array_elements(items) item
        GROUP BY item->>'sku', item->>'lotCode') AS packed`, [...params, pageSize + 1]);
  return result;
}

function remaining(shipment, packed) {
  const shipped = new Map();
  for (const { sku, lotCode, quantity } of shipment.items) {
    const key = lineKey({ sku, lotCode });
    const record = shipped.get(key) ?? { sku, ...(lotCode && { lotCode }), quantity: 0 };
    record.quantity += quantity;
    shipped.set(key, record);
  }
  for (const item of packed) shipped.get(lineKey(item)).quantity -= item.quantity;
  return shipped;
}

async function readShipmentPackages(db, params, shipment) {
  const { packages, packed } = await registry(db, params);
  return { packages: packages.slice(0, pageSize), truncated: packages.length > pageSize,
    remainingItems: [...remaining(shipment, packed).values()].filter(item => item.quantity > 0) };
}

export async function listShipmentPackages(db, actor, saleId, shipmentId) {
  const params = scope(actor, saleId, shipmentId, readers);
  return readShipmentPackages(db, params, await findShipment(db, params));
}

export async function exportShipmentPackages(db, actor, saleId, shipmentId) {
  const report = await listShipmentPackages(db, actor, saleId, shipmentId);
  return { schemaVersion: 1, saleId: saleId.toLowerCase(), shipmentId: shipmentId.trim(), ...report };
}

export async function exportShipmentDossier(db, actor, saleId, shipmentId) {
  const params = scope(actor, saleId, shipmentId, readers);
  const { id, items, occurredAt, dispatchPackingId } = await findShipment(db, params);
  const { rows: [dispatch] } = await db.query(`SELECT event->>'actorId' AS "actorId", event->>'role' AS role,
      event->>'occurredAt' AS "occurredAt"
    FROM erp_sales_order CROSS JOIN LATERAL jsonb_array_elements(snapshot->'timeline') event
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND event->>'action' = 'ship' AND event->>'targetId' = $4
    LIMIT 1`, params);
  const packaging = await readShipmentPackages(db, params, { items });
  return { schemaVersion: 1, saleId: saleId.toLowerCase(),
    shipment: { id, items, occurredAt: occurredAt ?? null, dispatchPackingId: dispatchPackingId ?? null, dispatch: dispatch ?? null }, packaging };
}

export async function createShipmentPackage(client, actor, saleId, shipmentId, payload = {}) {
  const params = scope(actor, saleId, shipmentId, ['warehouse']);
  const reference = requiredText(payload.reference, 'a referência do volume', 120);
  const reason = requiredText(payload.reason, 'a justificativa', 400);
  const { kind } = payload;
  if (!kinds.includes(kind)) fail(400, 'Informe o tipo do volume.', 'INVALID_SHIPMENT_PACKAGE');
  const items = readItems(payload.items);
  const shipment = await findShipment(client, params, true);
  const { packed } = await registry(client, params);
  const balance = remaining(shipment, packed);
  if (items.some(item => item.quantity > (balance.get(lineKey(item))?.quantity ?? 0))) {
    fail(409, 'Os itens do volume devem corresponder ao saldo expedido por SKU e lote.', 'SHIPMENT_PACKAGE_EXCEEDS_SHIPPED');
  }
  const { rows: [created] } = await client.query(`INSERT INTO erp_shipment_package
    (id, company_id, branch_id, sale_id, shipment_id, reference, kind, items, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (company_id, branch_id, sale_id, shipment_id, lower(reference)) DO NOTHING RETURNING ${projection}`,
  [randomUUID(), ...params, reference, kind, JSON.stringify(items), reason, actor.id]);
  if (!created) fail(409, 'Já existe um volume com esta referência na expedição.', 'SHIPMENT_PACKAGE_DUPLICATE_REFERENCE');
  return created;
}
