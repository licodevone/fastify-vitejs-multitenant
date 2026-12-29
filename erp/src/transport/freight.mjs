import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { getTransportLoad } from './loads.mjs';

const pageSize = 100;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const unsignedAmount = /^(?:0|[1-9][0-9]{0,17})$/;
const estimateStatus = "coalesce(review.status, 'DRAFT')";
const estimateProjection = (historical = false) => `SELECT estimate.id, estimate.load_id AS "loadId", estimate.revision, estimate.currency,
  estimate.base_minor::text AS "baseMinor", estimate.distance_km AS "distanceKm", estimate.per_km_minor::text AS "perKmMinor",
  estimate.distance_minor::text AS "distanceMinor", estimate.tolls_minor::text AS "tollsMinor",
  estimate.surcharge_minor::text AS "surchargeMinor", estimate.total_minor::text AS "totalMinor",
  estimate.load_snapshot AS "loadSnapshot", estimate.created_by AS "createdBy", estimate.created_at AS "createdAt", estimate.reason,
  ${estimateStatus} AS status, review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt",
  review.reason AS "reviewReason"
  FROM erp_transport_freight_estimate estimate ${historical ? 'CROSS JOIN cutoff' : ''}
  LEFT JOIN erp_transport_freight_review review ON review.estimate_id = estimate.id
    ${historical ? 'AND (ends_at IS NULL OR review.reviewed_at < ends_at)' : ''}`;
const selectEstimates = estimateProjection();
const historicalEstimates = `WITH cutoff AS (SELECT (($6::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
  ${estimateProjection(true)}
  WHERE estimate.company_id = $1 AND estimate.branch_id = $2 AND estimate.load_id = $3
    AND (ends_at IS NULL OR estimate.created_at < ends_at)`;

function validateCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da estimativa no formato AAAA-MM-DD.', 'INVALID_TRANSPORT_FREIGHT_CUTOFF');
  }
}

function scoped(actor, roles) {
  if (!roles.includes(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso a esta operação de frete.', 'TRANSPORT_FREIGHT_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function id(value, kind) {
  if (typeof value !== 'string' || !uuid.test(value)) {
    fail(404, kind === 'load' ? 'Carga não encontrada nesta filial.' : 'Estimativa de frete não encontrada nesta carga.',
      kind === 'load' ? 'TRANSPORT_LOAD_NOT_FOUND' : 'TRANSPORT_FREIGHT_NOT_FOUND');
  }
  return value;
}

function reasonText(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400 || value.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_TRANSPORT_FREIGHT_INPUT');
  }
  return value.trim();
}

function amountText(value) {
  const exact = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof exact !== 'string' || !unsignedAmount.test(exact)) {
    fail(400, 'Informe valores inteiros não negativos em unidades monetárias mínimas.', 'INVALID_TRANSPORT_FREIGHT_AMOUNT');
  }
  return exact;
}

async function loadRow(db, scope, loadId, lock = false) {
  const { rows: [load] } = await db.query(
    `SELECT status, carrier_id FROM erp_transport_load WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [...scope, id(loadId, 'load')],
  );
  if (!load) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  return load;
}

async function findEstimate(db, scope, loadId, estimateId) {
  const { rows: [estimate] } = await db.query(
    `${selectEstimates} WHERE estimate.company_id = $1 AND estimate.branch_id = $2 AND estimate.load_id = $3 AND estimate.id = $4`,
    [...scope, loadId, id(estimateId, 'estimate')],
  );
  if (!estimate) fail(404, 'Estimativa de frete não encontrada nesta carga.', 'TRANSPORT_FREIGHT_NOT_FOUND');
  return estimate;
}

export async function listFreightEstimates(db, actor, loadId, { status, asOf, reviewedFrom, reviewedTo } = {}) {
  const scope = scoped(actor, ['transport_dispatcher', 'transport_receiver']);
  await loadRow(db, scope, loadId);
  if (status !== undefined && !['DRAFT', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as estimativas.', 'INVALID_TRANSPORT_FREIGHT_STATUS');
  }
  validateCutoff(asOf);
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido para a data UTC do parecer.', 'INVALID_TRANSPORT_FREIGHT_REVIEW_RANGE');
  }
  const { rows } = await db.query(
    `${historicalEstimates} AND ($4::text IS NULL OR ${estimateStatus} = $4)
      AND ($7::date IS NULL OR review.reviewed_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
      AND ($8::date IS NULL OR review.reviewed_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
      ORDER BY estimate.revision DESC LIMIT $5`,
    [...scope, loadId, status ?? null, pageSize + 1, asOf ?? null, reviewedFrom ?? null, reviewedTo ?? null],
  );
  return { estimates: rows.slice(0, pageSize), truncated: rows.length > pageSize, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportFreightEstimates(db, actor, loadId, { status, asOf, reviewedFrom, reviewedTo } = {}) {
  const selection = { status, asOf, reviewedFrom, reviewedTo };
  const report = await listFreightEstimates(db, actor, loadId, selection);
  const filters = Object.fromEntries(Object.entries(selection).filter(([, value]) => value !== undefined));
  return { schemaVersion: 1, loadId: loadId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

function revisionNumber(value) {
  const number = typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && value === String(Number(value))
    ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > 2147483647) {
    fail(400, 'Informe os números das revisões da estimativa.', 'INVALID_TRANSPORT_FREIGHT_REVISION_RANGE');
  }
  return number;
}

export async function compareFreightEstimates(db, actor, value, { fromRevision, toRevision, asOf } = {}) {
  const scope = scoped(actor, ['transport_dispatcher', 'transport_receiver']);
  const loadId = id(value, 'load').toLowerCase();
  const from = revisionNumber(fromRevision);
  const to = revisionNumber(toRevision);
  if (from >= to) fail(400, 'A revisão final deve ser posterior à inicial.', 'INVALID_TRANSPORT_FREIGHT_REVISION_RANGE');
  validateCutoff(asOf);
  const { rows: [before, after] } = await db.query(
    `${historicalEstimates} AND estimate.revision IN ($4, $5) ORDER BY estimate.revision`, [...scope, loadId, from, to, asOf ?? null],
  );
  if (!before || !after) fail(404, 'Revisão da estimativa não encontrada nesta carga.', 'TRANSPORT_FREIGHT_NOT_FOUND');
  const parts = ['baseMinor', 'distanceMinor', 'perKmMinor', 'tollsMinor', 'surchargeMinor', 'totalMinor'];
  const variation = before.currency === after.currency
    ? Object.fromEntries(parts.map(key => [key, String(BigInt(after[key]) - BigInt(before[key]))])) : null;
  return { schemaVersion: 1, loadId, before, after, variation, distanceChangeKm: after.distanceKm - before.distanceKm,
    ...(asOf === undefined ? {} : { asOf }) };
}

export async function createFreightEstimate(client, actor, loadId, payload = {}) {
  const scope = scoped(actor, ['transport_dispatcher']);
  const { currency, distanceKm } = payload;
  if (Object.keys(payload).some(key => !['currency', 'baseMinor', 'distanceKm', 'perKmMinor', 'tollsMinor', 'surchargeMinor', 'reason'].includes(key)) ||
    typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
    !Number.isInteger(distanceKm) || distanceKm < 0 || distanceKm > 1_000_000) {
    fail(400, 'Informe a moeda e uma distância inteira de até 1.000.000 km.', 'INVALID_TRANSPORT_FREIGHT_INPUT');
  }
  const amounts = ['baseMinor', 'perKmMinor', 'tollsMinor', 'surchargeMinor'].map(key => amountText(payload[key]));
  const [base, perKm, tolls, surcharge] = amounts.map(BigInt);
  if (base + BigInt(distanceKm) * perKm + tolls + surcharge === 0n) {
    fail(400, 'Informe uma estimativa de frete com total positivo.', 'INVALID_TRANSPORT_FREIGHT_AMOUNT');
  }
  const reason = reasonText(payload.reason);
  const load = await loadRow(client, scope, loadId, true);
  if (load.status === 'CANCELLED') fail(409, 'A carga está cancelada.', 'TRANSPORT_FREIGHT_LOAD_CANCELLED');
  const { rows: [latest] } = await client.query(
    `${selectEstimates} WHERE estimate.load_id = $1 ORDER BY estimate.revision DESC LIMIT 1`, [loadId],
  );
  if (latest?.status === 'DRAFT') {
    fail(409, 'A carga já tem uma estimativa aguardando revisão.', 'TRANSPORT_FREIGHT_PENDING');
  }
  const { reference, carrierId, carrierName, shipments, status } = await getTransportLoad(client, actor, loadId);
  const estimateId = randomUUID();
  await client.query(
    `INSERT INTO erp_transport_freight_estimate
      (id, company_id, branch_id, carrier_id, load_id, revision, currency, base_minor, distance_km, per_km_minor,
       tolls_minor, surcharge_minor, load_snapshot, created_by, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [estimateId, ...scope, load.carrier_id, loadId, (latest?.revision ?? 0) + 1, currency, amounts[0], distanceKm,
      amounts[1], amounts[2], amounts[3], { reference, carrierId, carrierName, shipments, status }, actor.id, reason],
  );
  return findEstimate(client, scope, loadId, estimateId);
}

export async function reviewFreightEstimate(client, actor, loadId, estimateId, payload = {}) {
  const scope = scoped(actor, ['transport_receiver']);
  const { decision } = payload;
  if (Object.keys(payload).some(key => !['decision', 'reason'].includes(key)) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Selecione aprovação ou rejeição da estimativa.', 'INVALID_TRANSPORT_FREIGHT_INPUT');
  }
  const reason = reasonText(payload.reason);
  const load = await loadRow(client, scope, loadId, true);
  const estimate = await findEstimate(client, scope, loadId, estimateId);
  if (estimate.createdBy === actor.id) fail(403, 'A revisão exige uma identidade diferente da autoria.', 'TRANSPORT_FREIGHT_SEGREGATION');
  if (estimate.status !== 'DRAFT') fail(409, 'A estimativa já foi revisada.', 'TRANSPORT_FREIGHT_REVIEWED');
  if (decision === 'approve' && load.status === 'CANCELLED') fail(409, 'A carga está cancelada.', 'TRANSPORT_FREIGHT_LOAD_CANCELLED');
  await client.query(
    'INSERT INTO erp_transport_freight_review (estimate_id, status, reviewed_by, reason) VALUES ($1,$2,$3,$4)',
    [estimate.id, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, reason],
  );
  return findEstimate(client, scope, loadId, estimateId);
}
