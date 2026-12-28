import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const roles = new Set(['transport_dispatcher', 'transport_receiver']);
const recordStatuses = new Set(['READY', 'DISPATCHED', 'DELIVERED']);
const recordLimit = 100;
const occurrences = new Set(['DELAY', 'DAMAGE', 'DELIVERY_ATTEMPT', 'OTHER']);
export function isTransportOccurrenceType(value) {
  return occurrences.has(value);
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const transitions = new Map([
  ['dispatch', { role: 'transport_dispatcher', from: 'READY', to: 'DISPATCHED' }],
  ['occurrence', { role: 'transport_receiver', from: 'DISPATCHED', to: 'DISPATCHED' }],
  ['deliver', { role: 'transport_receiver', from: 'DISPATCHED', to: 'DELIVERED' }],
]);

function authorize(actor, role) {
  if (!roles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso a esta operação de transporte.', 'TRANSPORT_ACCESS_DENIED');
  }
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_TRANSPORT_INPUT');
  }
  return value.trim();
}

function identifier(value, field) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(400, `Informe ${field} válido.`, 'INVALID_TRANSPORT_IDENTIFIER');
  return value;
}

function scoped(actor) {
  return [actor.companyId, actor.branchId];
}

function validateCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte do transporte no formato AAAA-MM-DD.', 'INVALID_TRANSPORT_CUTOFF');
  }
}

function transportSnapshot(cutoffParameter) {
  return `bounds AS (SELECT ((${cutoffParameter}::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at),
    snapshot AS NOT MATERIALIZED (
      SELECT t.id, t.company_id, t.branch_id, t.sale_id, t.shipment_id, t.shipped_at, t.promised_delivery_on,
        t.carrier_id, t.carrier_name, t.carrier_version, t.created_by, t.created_at,
        CASE WHEN ends_at IS NULL THEN t.status WHEN visibility.delivered THEN 'DELIVERED'
          WHEN visibility.dispatched THEN 'DISPATCHED' ELSE 'READY' END AS status,
        CASE WHEN visibility.dispatched THEN t.dispatched_by END AS dispatched_by,
        CASE WHEN visibility.dispatched THEN t.dispatched_at END AS dispatched_at,
        CASE WHEN visibility.delivered THEN t.delivered_by END AS delivered_by,
        CASE WHEN visibility.delivered THEN t.delivered_at END AS delivered_at,
        CASE WHEN ends_at IS NULL OR t.updated_at < ends_at THEN t.updated_at ELSE
          greatest(t.created_at, occurrence.last_at, CASE WHEN visibility.dispatched THEN t.dispatched_at END,
            CASE WHEN visibility.delivered THEN t.delivered_at END) END AS updated_at
      FROM erp_transport_record t CROSS JOIN bounds
      CROSS JOIN LATERAL (SELECT ends_at IS NULL OR t.dispatched_at < ends_at AS dispatched,
        ends_at IS NULL OR t.delivered_at < ends_at AS delivered) visibility
      LEFT JOIN LATERAL (
        SELECT max(e.occurred_at) AS last_at FROM erp_transport_event e
        WHERE e.transport_record_id = t.id AND e.action = 'occurrence' AND e.occurred_at < ends_at
      ) occurrence ON t.updated_at >= ends_at
      WHERE t.company_id = $1 AND t.branch_id = $2 AND (ends_at IS NULL OR t.created_at < ends_at)
    )`;
}

function record(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, saleId: row.sale_id, shipmentId: row.shipment_id,
    promisedDeliveryOn: row.promised_delivery_day,
    shippedAt: row.shipped_at, carrierId: row.carrier_id, carrierName: row.carrier_name, carrierVersion: row.carrier_version,
    status: row.status, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    dispatchedBy: row.dispatched_by, dispatchedAt: row.dispatched_at, deliveredBy: row.delivered_by, deliveredAt: row.delivered_at,
  };
}

async function recordEvent(client, id, action, actor, previous, next, reason = null, occurrenceType = null) {
  await client.query(
    `INSERT INTO erp_transport_event (transport_record_id, action, actor_id, previous_status, next_status, reason, occurrence_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, action, actor.id, previous, next, reason, occurrenceType],
  );
}

async function requireCarrier(client, actor, id) {
  const { rows: [row] } = await client.query(
    'SELECT id, name, version, kind, active FROM erp_partner WHERE company_id = $1 AND id = $2 FOR SHARE',
    [actor.companyId, identifier(id, 'um transportador')],
  );
  if (!row) fail(404, 'Transportador não encontrado nesta empresa.', 'TRANSPORT_CARRIER_NOT_FOUND');
  if (!row.active || !['supplier', 'both'].includes(row.kind)) {
    fail(409, 'O transportador deve ser um fornecedor ativo da empresa.', 'TRANSPORT_CARRIER_INELIGIBLE');
  }
  return row;
}

export async function listTransportCarriers(db, actor, { search } = {}) {
  authorize(actor, 'transport_dispatcher');
  if (search !== undefined && (typeof search !== 'string' || search.trim().length > 160)) {
    fail(400, 'Informe uma busca de até 160 caracteres.', 'INVALID_TRANSPORT_INPUT');
  }
  const { rows } = await db.query(
    `SELECT id, name FROM erp_partner WHERE company_id = $1 AND active AND kind IN ('supplier', 'both')
       AND ($2::text IS NULL OR strpos(lower(name), lower($2)) > 0)
     ORDER BY name, id LIMIT 100`, [actor.companyId, search?.trim() || null],
  );
  return rows;
}

export async function listEligibleShipments(db, actor) {
  authorize(actor);
  const { rows } = await db.query(
    `SELECT sale.id AS sale_id, shipment.value->>'id' AS shipment_id,
      jsonb_array_length(shipment.value->'items') AS item_count, (shipment.value->>'occurredAt')::timestamptz AS shipped_at
     FROM erp_sales_order sale CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'shipments') shipment(value)
     WHERE sale.company_id = $1 AND sale.branch_id = $2 AND sale.snapshot->>'status' IN ('SHIPPED', 'PARTIALLY_SHIPPED')
       AND NOT EXISTS (SELECT 1 FROM erp_transport_record record
         WHERE record.sale_id = sale.id AND record.shipment_id = shipment.value->>'id')
     ORDER BY shipped_at DESC, sale.id, shipment_id LIMIT 100`, scoped(actor),
  );
  return rows.map(row => ({ saleId: row.sale_id, shipmentId: row.shipment_id, itemCount: row.item_count, shippedAt: row.shipped_at }));
}

async function readTransportRecordRegistry(db, actor, {
  status, carrierId, saleId, limit, cursor, promisedFrom, promisedTo, promiseStatus, asOf,
  occurrenceType, occurrenceFrom, occurrenceTo,
} = {}) {
  authorize(actor);
  validateCutoff(asOf);
  if (status !== undefined && !recordStatuses.has(status)) {
    fail(400, 'Informe uma situação de transporte válida.', 'INVALID_TRANSPORT_RECORD_STATUS');
  }
  if (promiseStatus !== undefined && !['WITH_PROMISE', 'NO_PROMISE'].includes(promiseStatus)) {
    fail(400, 'Informe uma opção válida para o prazo de entrega.', 'INVALID_TRANSPORT_PROMISE_STATUS');
  }
  if ((promisedFrom !== undefined && !isBusinessDate(promisedFrom)) ||
      (promisedTo !== undefined && !isBusinessDate(promisedTo)) ||
      (promisedFrom !== undefined && promisedTo !== undefined && promisedFrom > promisedTo)) {
    fail(400, 'Informe um intervalo válido para a entrega prometida.', 'INVALID_TRANSPORT_PROMISE_RANGE');
  }
  if (promiseStatus === 'NO_PROMISE' && (promisedFrom !== undefined || promisedTo !== undefined)) {
    fail(400, 'O intervalo de datas exige prazo de entrega informado.', 'INVALID_TRANSPORT_PROMISE_RANGE');
  }
  if (occurrenceType !== undefined && !isTransportOccurrenceType(occurrenceType)) {
    fail(400, 'Informe um tipo válido de ocorrência.', 'INVALID_TRANSPORT_RECORD_OCCURRENCE_TYPE');
  }
  if ((occurrenceFrom !== undefined && !isBusinessDate(occurrenceFrom)) ||
      (occurrenceTo !== undefined && !isBusinessDate(occurrenceTo)) ||
      (occurrenceFrom !== undefined && occurrenceTo !== undefined && occurrenceFrom > occurrenceTo)) {
    fail(400, 'Informe um intervalo válido de ocorrências em UTC.', 'INVALID_TRANSPORT_RECORD_OCCURRENCE_RANGE');
  }
  const byOccurrence = occurrenceType !== undefined || occurrenceFrom !== undefined || occurrenceTo !== undefined;
  const carrier = carrierId === undefined ? undefined : identifier(carrierId, 'um transportador').toLowerCase();
  const sale = saleId === undefined ? undefined : identifier(saleId, 'um pedido de venda').toLowerCase();
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? recordLimit : limit;
  if (!Number.isInteger(size) || size < 1 || size > recordLimit) {
    fail(400, 'Informe um limite de 1 a 100 transportes.', 'INVALID_TRANSPORT_RECORD_LIMIT');
  }
  const after = cursor === undefined ? undefined : identifier(cursor, 'um cursor de transporte').toLowerCase();
  const paged = limit !== undefined || cursor !== undefined || asOf !== undefined || byOccurrence;
  const { rows } = await db.query(`WITH ${transportSnapshot('$12')}, filtered AS NOT MATERIALIZED (
      SELECT snapshot.* FROM snapshot CROSS JOIN bounds
      WHERE ($3::text IS NULL OR status = $3) AND ($4::uuid IS NULL OR carrier_id = $4)
        AND ($5::uuid IS NULL OR sale_id = $5)
        AND ($9::date IS NULL OR promised_delivery_on >= $9) AND ($10::date IS NULL OR promised_delivery_on <= $10)
        AND ($11::boolean IS NULL OR (promised_delivery_on IS NOT NULL) = $11)
        AND (NOT $16::boolean OR EXISTS (
          SELECT 1 FROM erp_transport_event event
          WHERE event.transport_record_id = snapshot.id AND event.action = 'occurrence'
            AND (ends_at IS NULL OR event.occurred_at < ends_at)
            AND ($13::text IS NULL OR event.occurrence_type = $13)
            AND ($14::date IS NULL OR event.occurred_at >= ($14::date::timestamp AT TIME ZONE 'UTC'))
            AND ($15::date IS NULL OR event.occurred_at < (($15::date + 1)::timestamp AT TIME ZONE 'UTC'))
        ))
    ), anchor AS (
      SELECT updated_at, id FROM ${byOccurrence ? 'filtered' : 'snapshot'} WHERE id = $7::uuid
    ), page AS (
      SELECT *, to_char(promised_delivery_on, 'YYYY-MM-DD') AS promised_delivery_day FROM filtered
      WHERE $7::uuid IS NULL OR (updated_at, id) < (SELECT updated_at, id FROM anchor)
      ORDER BY updated_at DESC, id DESC LIMIT $6
    ) SELECT page.*, meta.total, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
    LEFT JOIN page ON true ORDER BY updated_at DESC, id DESC`,
  [...scoped(actor), status ?? null, carrier ?? null, sale ?? null, size + 1, after ?? null, paged,
    promisedFrom ?? null, promisedTo ?? null, promiseStatus === undefined ? null : promiseStatus === 'WITH_PROMISE', asOf ?? null,
    occurrenceType ?? null, occurrenceFrom ?? null, occurrenceTo ?? null, byOccurrence]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de transporte desta filial.', 'INVALID_TRANSPORT_RECORD_CURSOR');
  const records = rows[0].id ? rows.slice(0, size).map(record) : [];
  const truncated = rows.length > size;
  const filters = { status: status ?? null, ...(carrier === undefined ? {} : { carrierId: carrier }),
    ...(sale === undefined ? {} : { saleId: sale }), ...(limit === undefined ? {} : { limit: size }),
    ...(after === undefined ? {} : { cursor: after }), ...(promisedFrom === undefined ? {} : { promisedFrom }),
    ...(promisedTo === undefined ? {} : { promisedTo }), ...(promiseStatus === undefined ? {} : { promiseStatus }),
    ...(asOf === undefined ? {} : { asOf }), ...(occurrenceType === undefined ? {} : { occurrenceType }),
    ...(occurrenceFrom === undefined ? {} : { occurrenceFrom }), ...(occurrenceTo === undefined ? {} : { occurrenceTo }) };
  return { filters, report: { records, truncated, ...(asOf === undefined ? {} : { asOf }), ...(paged ? { total: rows[0].total,
    nextCursor: truncated ? records.at(-1).id : null } : {}) } };
}

export async function listTransportRecords(db, actor, filters) {
  return (await readTransportRecordRegistry(db, actor, filters)).report.records;
}

export async function listTransportRecordPage(db, actor, filters) {
  const { report } = await readTransportRecordRegistry(db, actor, filters);
  return report.total === undefined ? { records: report.records } : report;
}

export async function exportTransportRecordRegistry(db, actor, selection) {
  const { filters, report } = await readTransportRecordRegistry(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function getTransportRecord(db, actor, id, { asOf } = {}) {
  authorize(actor);
  validateCutoff(asOf);
  const { rows: [row] } = await db.query(
    `WITH ${transportSnapshot('$4')} SELECT t.*, to_char(t.promised_delivery_on, 'YYYY-MM-DD') AS promised_delivery_day,
     coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
      'previousStatus', e.previous_status, 'nextStatus', e.next_status, 'reason', e.reason,
      'occurrenceType', e.occurrence_type, 'occurredAt', e.occurred_at) ORDER BY e.id)
      FROM erp_transport_event e WHERE e.transport_record_id = t.id AND (ends_at IS NULL OR e.occurred_at < ends_at)), '[]'::jsonb) AS history
     FROM snapshot t CROSS JOIN bounds WHERE t.id = $3`,
    [...scoped(actor), identifier(id, 'um transporte'), asOf ?? null],
  );
  if (!row) fail(404, 'Transporte não encontrado nesta filial.', 'TRANSPORT_RECORD_NOT_FOUND');
  return { ...record(row), history: row.history, ...(asOf === undefined ? {} : { asOf }) };
}

export async function createTransportRecord(client, actor, { saleId, shipmentId, carrierId, promisedDeliveryOn = null }) {
  authorize(actor, 'transport_dispatcher');
  if (promisedDeliveryOn !== null && !isBusinessDate(promisedDeliveryOn)) {
    fail(400, 'Informe a data prometida de entrega no formato AAAA-MM-DD.', 'INVALID_TRANSPORT_DELIVERY_PROMISE');
  }
  shipmentId = text(shipmentId, 'a referência da expedição', 120);
  const { rows: [sale] } = await client.query(
    `SELECT id, snapshot->>'status' AS status, snapshot->'shipments' AS shipments
     FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE`,
    [...scoped(actor), identifier(saleId, 'um pedido de venda')],
  );
  if (!sale) fail(404, 'Pedido de venda não encontrado nesta filial.', 'TRANSPORT_SALE_NOT_FOUND');
  const shipment = sale.shipments?.find(item => item.id === shipmentId);
  if (!shipment || !['SHIPPED', 'PARTIALLY_SHIPPED'].includes(sale.status)) {
    fail(409, 'A expedição informada ainda não está disponível na venda.', 'TRANSPORT_SHIPMENT_UNAVAILABLE');
  }
  const carrier = await requireCarrier(client, actor, carrierId);
  const id = randomUUID();
  const { rowCount } = await client.query(
    `INSERT INTO erp_transport_record (id, company_id, branch_id, sale_id, shipment_id, shipped_at,
      carrier_id, carrier_name, carrier_version, status, created_by, promised_delivery_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'READY', $10, $11)
     ON CONFLICT (sale_id, shipment_id) DO NOTHING`,
    [id, ...scoped(actor), sale.id, shipment.id, shipment.occurredAt, carrier.id, carrier.name, carrier.version, actor.id, promisedDeliveryOn],
  );
  if (rowCount === 0) fail(409, 'A expedição já está vinculada a um transporte.', 'TRANSPORT_SHIPMENT_DUPLICATE');
  await recordEvent(client, id, 'create', actor, null, 'READY');
  return getTransportRecord(client, actor, id);
}

export async function actOnTransportRecord(client, actor, id, action, { reason, occurrenceType }) {
  const transition = transitions.get(action);
  if (!transition) fail(400, 'Ação de transporte inválida.', 'INVALID_TRANSPORT_ACTION');
  authorize(actor, transition.role);
  const actionReason = text(reason, 'o motivo da ação', 400);
  if ((action === 'occurrence' && !isTransportOccurrenceType(occurrenceType)) || (action !== 'occurrence' && occurrenceType !== undefined)) {
    fail(400, 'Informe um tipo de ocorrência válido somente para uma ocorrência.', 'INVALID_TRANSPORT_OCCURRENCE');
  }
  const { rows: [row] } = await client.query(
    `SELECT * FROM erp_transport_record WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    [...scoped(actor), identifier(id, 'um transporte')],
  );
  if (!row) fail(404, 'Transporte não encontrado nesta filial.', 'TRANSPORT_RECORD_NOT_FOUND');
  if (row.status !== transition.from) fail(409, 'O transporte não está no estado esperado para a ação.', 'TRANSPORT_STATE_CONFLICT');
  if (action === 'dispatch') await requireCarrier(client, actor, row.carrier_id);
  if (transition.role === 'transport_receiver' && [row.created_by, row.dispatched_by].includes(actor.id)) {
    fail(403, 'O responsável pelo recebimento deve ser diferente de quem preparou ou despachou o transporte.', 'TRANSPORT_SEGREGATION_REQUIRED');
  }
  await client.query(
    `UPDATE erp_transport_record SET status = $2, updated_at = clock_timestamp(),
      dispatched_by = CASE WHEN $4 = 'dispatch' THEN $3 ELSE dispatched_by END,
      dispatched_at = CASE WHEN $4 = 'dispatch' THEN clock_timestamp() ELSE dispatched_at END,
      delivered_by = CASE WHEN $4 = 'deliver' THEN $3 ELSE delivered_by END,
      delivered_at = CASE WHEN $4 = 'deliver' THEN clock_timestamp() ELSE delivered_at END
     WHERE id = $1`, [id, transition.to, actor.id, action],
  );
  await recordEvent(client, id, action, actor, row.status, transition.to, actionReason, occurrenceType ?? null);
  return getTransportRecord(client, actor, id);
}
