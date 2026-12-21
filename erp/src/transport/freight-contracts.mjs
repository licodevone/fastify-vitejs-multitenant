import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const readers = ['transport_dispatcher', 'transport_receiver'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const statusByAction = new Map([['confirm', 'CONFIRMED'], ['reject', 'REJECTED'], ['cancel', 'CANCELLED']]);
const statuses = new Set(['PENDING', ...statusByAction.values()]);
const rowsLimit = 100;
const selectContracts = `SELECT contract.id, contract.load_id AS "loadId", contract.estimate_id AS "estimateId",
  contract.reference, contract.currency, contract.total_minor::text AS "totalMinor", contract.estimate_snapshot AS "estimateSnapshot",
  contract.status, contract.created_by AS "createdBy", contract.created_at AS "createdAt", contract.reason,
  ARRAY(SELECT jsonb_build_object('action', event.action, 'status', event.status, 'actorId', event.actor_id,
    'reason', event.reason, 'occurredAt', event.occurred_at)
    FROM erp_transport_freight_contract_event event WHERE event.contract_id = contract.id ORDER BY event.id) AS history
  FROM erp_transport_freight_contract contract`;

function scope(actor, roles = readers) {
  if (!roles.includes(actor?.role) || !actor.companyId || !actor.branchId || !actor.id) {
    fail(403, 'Seu perfil não tem acesso a esta operação de contratação.', 'FREIGHT_CONTRACT_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function text(value, field, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${limit} caracteres.`, 'INVALID_FREIGHT_CONTRACT_INPUT');
  }
  return value.trim();
}

function validId(value) {
  return typeof value === 'string' && uuid.test(value);
}

async function loadRow(db, scoped, loadId, lock = false) {
  if (!validId(loadId)) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  const { rows: [load] } = await db.query(
    `SELECT carrier_id, status FROM erp_transport_load WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [...scoped, loadId],
  );
  if (!load) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  return load;
}

async function requireReadyShipments(client, loadId) {
  const { rows } = await client.query(
    `SELECT record.status FROM erp_transport_load_shipment shipment
     JOIN erp_transport_record record ON record.id = shipment.transport_record_id
     WHERE shipment.load_id = $1 AND shipment.cancelled_at IS NULL ORDER BY record.id FOR UPDATE OF record`, [loadId],
  );
  if (!rows.length || rows.some(row => row.status !== 'READY')) {
    fail(409, 'Todas as expedições precisam estar aguardando despacho.', 'FREIGHT_CONTRACT_SHIPMENTS_NOT_READY');
  }
}

async function requireContractableLoad(client, scoped, loadId, load) {
  if (load.status !== 'RELEASED') fail(409, 'Libere a carga antes de contratar o frete.', 'FREIGHT_CONTRACT_LOAD_NOT_RELEASED');
  await requireReadyShipments(client, loadId);
  const { rowCount } = await client.query(
    `SELECT id FROM erp_partner WHERE company_id = $1 AND id = $2 AND active AND kind IN ('supplier','both') FOR SHARE`,
    [scoped[0], load.carrier_id],
  );
  if (!rowCount) fail(409, 'A transportadora não está ativa.', 'FREIGHT_CONTRACT_CARRIER_UNAVAILABLE');
}

async function findContract(db, scoped, loadId, contractId) {
  const { rows: [contract] } = await db.query(
    `${selectContracts} WHERE contract.company_id = $1 AND contract.branch_id = $2 AND contract.load_id = $3 AND contract.id = $4`,
    [...scoped, loadId, contractId],
  );
  if (!contract) fail(404, 'Contratação de frete não encontrada nesta carga.', 'FREIGHT_CONTRACT_NOT_FOUND');
  return contract;
}

async function recordEvent(client, actor, id, action, status, reason) {
  await client.query(
    'INSERT INTO erp_transport_freight_contract_event (contract_id, action, status, actor_id, reason) VALUES ($1,$2,$3,$4,$5)',
    [id, action, status, actor.id, reason],
  );
}

export async function listFreightContracts(db, actor, loadId, { status } = {}) {
  const scoped = scope(actor);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar as contratações de frete.', 'INVALID_FREIGHT_CONTRACT_STATUS');
  }
  await loadRow(db, scoped, loadId);
  const { rows } = await db.query(
    `${selectContracts} WHERE contract.company_id = $1 AND contract.branch_id = $2 AND contract.load_id = $3
      AND ($4::text IS NULL OR contract.status = $4)
      ORDER BY (status IN ('PENDING','CONFIRMED')) DESC, created_at DESC, id DESC LIMIT $5`,
    [...scoped, loadId, status ?? null, rowsLimit + 1],
  );
  return { contracts: rows.slice(0, rowsLimit), truncated: rows.length > rowsLimit };
}

export async function exportFreightContracts(db, actor, loadId, { status } = {}) {
  const registry = await listFreightContracts(db, actor, loadId, { status });
  return { schemaVersion: 1, loadId: loadId.toLowerCase(), ...(status ? { filters: { status } } : {}), ...registry };
}

export async function createFreightContract(client, actor, loadId, payload = {}) {
  const scoped = scope(actor, ['transport_dispatcher']);
  const { estimateId } = payload;
  if (Object.keys(payload).some(key => !['estimateId', 'reference', 'reason'].includes(key)) || !validId(estimateId)) {
    fail(400, 'Informe a estimativa aprovada da carga.', 'INVALID_FREIGHT_CONTRACT_INPUT');
  }
  const reference = text(payload.reference, 'a referência interna', 100);
  const reason = text(payload.reason, 'a justificativa', 400);
  const load = await loadRow(client, scoped, loadId, true);
  await requireContractableLoad(client, scoped, loadId, load);
  const { rows: [estimate] } = await client.query(
    `SELECT estimate.id, estimate.revision, estimate.currency, estimate.total_minor::text AS "totalMinor",
       estimate.base_minor::text AS "baseMinor", estimate.distance_km AS "distanceKm", estimate.per_km_minor::text AS "perKmMinor",
       estimate.distance_minor::text AS "distanceMinor", estimate.tolls_minor::text AS "tollsMinor", estimate.surcharge_minor::text AS "surchargeMinor",
       estimate.load_snapshot AS "loadSnapshot", review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt",
       review.status
     FROM erp_transport_freight_estimate estimate LEFT JOIN erp_transport_freight_review review ON review.estimate_id = estimate.id
     WHERE estimate.load_id = $1 ORDER BY estimate.revision DESC LIMIT 1`, [loadId],
  );
  if (estimate?.id !== estimateId || estimate.status !== 'APPROVED') {
    fail(409, 'Selecione a revisão mais recente da estimativa, já aprovada.', 'FREIGHT_CONTRACT_ESTIMATE_UNAVAILABLE');
  }
  const contractId = randomUUID();
  const inserted = await client.query(
    `INSERT INTO erp_transport_freight_contract
      (id, company_id, branch_id, carrier_id, load_id, estimate_id, reference, currency, total_minor, estimate_snapshot, created_by, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
    [contractId, ...scoped, load.carrier_id, loadId, estimateId, reference, estimate.currency, estimate.totalMinor, estimate, actor.id, reason],
  );
  if (!inserted.rowCount) fail(409, 'A referência já existe ou a carga já tem contratação em andamento.', 'FREIGHT_CONTRACT_CONFLICT');
  await recordEvent(client, actor, contractId, 'create', 'PENDING', reason);
  return findContract(client, scoped, loadId, contractId);
}

export async function actOnFreightContract(client, actor, loadId, contractId, action, payload = {}) {
  const scoped = scope(actor, action === 'cancel' ? readers : ['transport_receiver']);
  const nextStatus = statusByAction.get(action);
  if (!nextStatus || Object.keys(payload).some(key => key !== 'reason')) {
    fail(400, 'Informe uma ação de contratação válida e sua justificativa.', 'INVALID_FREIGHT_CONTRACT_INPUT');
  }
  if (!validId(contractId)) fail(404, 'Contratação de frete não encontrada nesta carga.', 'FREIGHT_CONTRACT_NOT_FOUND');
  const reason = text(payload.reason, 'a justificativa', 400);
  const load = await loadRow(client, scoped, loadId, true);
  const current = await findContract(client, scoped, loadId, contractId);
  if (actor.role === 'transport_receiver' && current.createdBy === actor.id) {
    fail(403, 'A decisão exige uma identidade diferente da autoria.', 'FREIGHT_CONTRACT_SEGREGATION');
  }
  if (current.status !== 'PENDING' && !(action === 'cancel' && actor.role === 'transport_receiver' && current.status === 'CONFIRMED')) {
    fail(409, 'A contratação está em uma situação incompatível com esta ação.', 'FREIGHT_CONTRACT_STATE_CONFLICT');
  }
  if (action === 'confirm') await requireContractableLoad(client, scoped, loadId, load);
  if (action === 'cancel' && current.status === 'CONFIRMED') await requireReadyShipments(client, loadId);
  await client.query('UPDATE erp_transport_freight_contract SET status = $2 WHERE id = $1', [contractId, nextStatus]);
  await recordEvent(client, actor, contractId, action, nextStatus, reason);
  return findContract(client, scoped, loadId, contractId);
}
