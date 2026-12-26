import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const pageSize = 100;
const loadStatuses = new Set(['DRAFT', 'RELEASED', 'CANCELLED']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const withShipments = `SELECT load.id, load.reference, load.status, load.carrier_id AS "carrierId",
  load.carrier_name AS "carrierName", load.created_by AS "createdBy", load.created_at AS "createdAt",
  load.decided_by AS "decidedBy", load.decided_at AS "decidedAt", load.decision_reason AS "decisionReason",
  coalesce((SELECT jsonb_agg(jsonb_build_object('transportId', record.id, 'shipmentId', record.shipment_id,
    'saleId', record.sale_id) ORDER BY shipment.position)
    FROM erp_transport_load_shipment shipment JOIN erp_transport_record record ON record.id = shipment.transport_record_id
    WHERE shipment.load_id = load.id), '[]'::jsonb) AS shipments`;

function scope(actor, mutate = false) {
  const roles = mutate ? ['transport_dispatcher'] : ['transport_dispatcher', 'transport_receiver'];
  if (!roles.includes(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso a esta operação de carga.', 'TRANSPORT_LOAD_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function boundedText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_TRANSPORT_LOAD_INPUT');
  }
  return value.trim();
}

function validId(value) {
  return typeof value === 'string' && uuid.test(value);
}

async function lockRecords(client, scopeValues, ids) {
  const { rows } = await client.query(
    `SELECT id, carrier_id, status FROM erp_transport_record
      WHERE company_id = $1 AND branch_id = $2 AND id = ANY($3::uuid[]) ORDER BY id FOR UPDATE`,
    [...scopeValues, ids],
  );
  if (rows.length !== ids.length) fail(404, 'Um dos transportes não foi encontrado nesta filial.', 'TRANSPORT_LOAD_RECORD_NOT_FOUND');
  return rows;
}

function requireReady(records) {
  if (records.some(record => record.status !== 'READY')) {
    fail(409, 'Todos os transportes precisam estar prontos e ainda sem despacho.', 'TRANSPORT_LOAD_RECORD_NOT_READY');
  }
}

async function requireActiveCarrier(client, companyId, carrierId) {
  const { rows: [carrier] } = await client.query(
    `SELECT name FROM erp_partner WHERE company_id = $1 AND id = $2
      AND active AND kind IN ('supplier', 'both') FOR SHARE`, [companyId, carrierId],
  );
  if (!carrier) fail(409, 'A transportadora deve ser um fornecedor ativo da empresa.', 'TRANSPORT_LOAD_CARRIER_INACTIVE');
  return carrier;
}

async function writeEvent(client, actor, id, action, reason) {
  await client.query(
    'INSERT INTO erp_transport_load_event (load_id, action, actor_id, reason) VALUES ($1, $2, $3, $4)',
    [id, action, actor.id, reason],
  );
}

async function readTransportLoadRegistry(db, actor, { status, search, shipmentId } = {}) {
  const scoped = scope(actor);
  if (status !== undefined && !loadStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar as cargas.', 'INVALID_TRANSPORT_LOAD_STATUS');
  }
  const term = search === undefined ? undefined : boundedText(search, 'um trecho da referência ou transportadora', 120);
  const shipment = shipmentId === undefined ? undefined : boundedText(shipmentId, 'o identificador da expedição', 120);
  const { rows } = await db.query(
    `${withShipments} FROM erp_transport_load load WHERE load.company_id = $1 AND load.branch_id = $2
      AND ($3::text IS NULL OR load.status = $3)
      AND ($4::text IS NULL OR strpos(lower(load.reference), lower($4)) > 0 OR strpos(lower(load.carrier_name), lower($4)) > 0)
      AND ($5::text IS NULL OR EXISTS (
        SELECT 1 FROM erp_transport_load_shipment member
        JOIN erp_transport_record record ON record.id = member.transport_record_id
        WHERE member.load_id = load.id AND record.shipment_id = $5
      ))
      ORDER BY load.created_at DESC, load.id DESC LIMIT $6`, [...scoped, status ?? null, term ?? null, shipment ?? null, pageSize + 1],
  );
  const filters = { status: status ?? null,
    ...(term === undefined ? {} : { search: term }), ...(shipment === undefined ? {} : { shipmentId: shipment }) };
  return { filters, registry: { loads: rows.slice(0, pageSize), truncated: rows.length > pageSize } };
}

export async function listTransportLoads(db, actor, selection) {
  return (await readTransportLoadRegistry(db, actor, selection)).registry;
}

export async function exportTransportLoadRegistry(db, actor, selection) {
  const { filters, registry } = await readTransportLoadRegistry(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

export async function getTransportLoad(db, actor, id) {
  const scoped = scope(actor);
  if (!validId(id)) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  const { rows: [load] } = await db.query(
    `${withShipments}, coalesce((SELECT jsonb_agg(jsonb_build_object('action', event.action, 'actorId', event.actor_id,
      'reason', event.reason, 'occurredAt', event.occurred_at) ORDER BY event.id)
      FROM erp_transport_load_event event WHERE event.load_id = load.id), '[]'::jsonb) AS history
      FROM erp_transport_load load WHERE load.company_id = $1 AND load.branch_id = $2 AND load.id = $3`, [...scoped, id],
  );
  if (!load) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  return load;
}

export async function listEligibleTransportLoadRecords(db, actor) {
  const { rows } = await db.query(
    `SELECT record.id, record.carrier_id AS "carrierId", partner.name AS "carrierName", record.shipment_id AS "shipmentId",
       record.sale_id AS "saleId", record.shipped_at AS "shippedAt"
      FROM erp_transport_record record JOIN erp_partner partner ON partner.company_id = record.company_id AND partner.id = record.carrier_id
      WHERE record.company_id = $1 AND record.branch_id = $2 AND record.status = 'READY'
        AND partner.active AND partner.kind IN ('supplier', 'both')
        AND NOT EXISTS (SELECT 1 FROM erp_transport_load_shipment shipment
          WHERE shipment.transport_record_id = record.id AND shipment.cancelled_at IS NULL)
      ORDER BY record.shipped_at DESC, record.id DESC LIMIT $3`, [...scope(actor, true), pageSize + 1],
  );
  return { records: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createTransportLoad(client, actor, { reference, transportIds, reason } = {}) {
  const scoped = scope(actor, true);
  if (!Array.isArray(transportIds) || transportIds.length < 2 || transportIds.length > 30 || !transportIds.every(validId)) {
    fail(400, 'Selecione entre 2 e 30 transportes válidos.', 'INVALID_TRANSPORT_LOAD_RECORDS');
  }
  const ids = transportIds.map(id => id.toLowerCase());
  if (new Set(ids).size !== ids.length) fail(400, 'Selecione transportes distintos.', 'INVALID_TRANSPORT_LOAD_RECORDS');
  const loadReference = boundedText(reference, 'a referência da carga', 120);
  const creationReason = boundedText(reason, 'o motivo da criação', 400);
  const records = await lockRecords(client, scoped, ids);
  requireReady(records);
  const carrierId = records[0].carrier_id;
  if (records.some(record => record.carrier_id !== carrierId)) {
    fail(409, 'Selecione transportes da mesma transportadora.', 'TRANSPORT_LOAD_MIXED_CARRIERS');
  }
  const carrier = await requireActiveCarrier(client, scoped[0], carrierId);
  const id = randomUUID();
  const result = await client.query(
    `INSERT INTO erp_transport_load (id, company_id, branch_id, carrier_id, carrier_name, reference, status, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', $7)
      ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING`,
    [id, ...scoped, carrierId, carrier.name, loadReference, actor.id],
  );
  if (!result.rowCount) fail(409, 'Já existe uma carga com essa referência na filial.', 'TRANSPORT_LOAD_DUPLICATE_REFERENCE');
  const claims = await client.query(
    `INSERT INTO erp_transport_load_shipment (company_id, branch_id, carrier_id, load_id, transport_record_id, position)
      SELECT $1, $2, $3, $4, transport.id, transport.position::integer
      FROM unnest($5::uuid[]) WITH ORDINALITY AS transport(id, position)
      ON CONFLICT (transport_record_id) WHERE cancelled_at IS NULL DO NOTHING`, [...scoped, carrierId, id, ids],
  );
  if (claims.rowCount !== ids.length) fail(409, 'Um dos transportes já integra outra carga ativa.', 'TRANSPORT_LOAD_SHIPMENT_CLAIMED');
  await writeEvent(client, actor, id, 'create', creationReason);
  return getTransportLoad(client, actor, id);
}

export async function actOnTransportLoad(client, actor, id, action, { reason } = {}) {
  const scoped = scope(actor, true);
  if (!['release', 'cancel'].includes(action)) fail(400, 'Ação de carga inválida.', 'INVALID_TRANSPORT_LOAD_ACTION');
  if (!validId(id)) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  const decisionReason = boundedText(reason, 'o motivo da decisão', 400);
  const { rows: [load] } = await client.query(
    `SELECT load.status, load.carrier_id, ARRAY(SELECT transport_record_id FROM erp_transport_load_shipment shipment
        WHERE shipment.load_id = load.id AND shipment.cancelled_at IS NULL) AS transport_ids
      FROM erp_transport_load load WHERE load.company_id = $1 AND load.branch_id = $2 AND load.id = $3 FOR UPDATE`,
    [...scoped, id],
  );
  if (!load) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  if (load.status === 'CANCELLED' || (action === 'release' && load.status !== 'DRAFT')) {
    fail(409, 'A carga não está no estado esperado para a ação.', 'TRANSPORT_LOAD_STATE_CONFLICT');
  }
  if (action === 'release' || load.status === 'RELEASED') requireReady(await lockRecords(client, scoped, load.transport_ids));
  if (action === 'release') await requireActiveCarrier(client, scoped[0], load.carrier_id);
  if (action === 'cancel') {
    const { rowCount } = await client.query(
      "SELECT 1 FROM erp_transport_freight_contract WHERE load_id = $1 AND status IN ('PENDING','CONFIRMED')", [id],
    );
    if (rowCount) fail(409, 'Encerre a contratação de frete antes de cancelar a carga.', 'TRANSPORT_LOAD_HAS_FREIGHT_CONTRACT');
    await client.query('UPDATE erp_transport_load_shipment SET cancelled_at = clock_timestamp() WHERE load_id = $1', [id]);
  }
  await client.query(
    `UPDATE erp_transport_load SET status = $2, decided_by = $3, decided_at = clock_timestamp(), decision_reason = $4 WHERE id = $1`,
    [id, action === 'release' ? 'RELEASED' : 'CANCELLED', actor.id, decisionReason],
  );
  await writeEvent(client, actor, id, action, decisionReason);
  return getTransportLoad(client, actor, id);
}
