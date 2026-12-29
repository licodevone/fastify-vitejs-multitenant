import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readers = ['transport_dispatcher', 'transport_receiver'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const statusByAction = new Map([['confirm', 'CONFIRMED'], ['reject', 'REJECTED'], ['cancel', 'CANCELLED']]);
const statuses = new Set(['PENDING', ...statusByAction.values()]);
const rowsLimit = 100;
const coverageStatuses = new Set(['CONFIRMED', 'PENDING', 'APPROVED_ESTIMATE', 'ESTIMATE_NOT_APPROVED', 'NO_ESTIMATE']);
const coveragePageSize = 50;
const utcCursor = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/;
const contractFields = `contract.id, contract.load_id AS "loadId", contract.estimate_id AS "estimateId",
  contract.reference, contract.currency, contract.total_minor::text AS "totalMinor", contract.estimate_snapshot AS "estimateSnapshot",
  contract.created_by AS "createdBy", contract.created_at AS "createdAt", contract.reason`;
const contractHistory = (cutoff = '') => `ARRAY(SELECT jsonb_build_object('action', event.action, 'status', event.status, 'actorId', event.actor_id,
    'reason', event.reason, 'occurredAt', event.occurred_at)
    FROM erp_transport_freight_contract_event event WHERE event.contract_id = contract.id ${cutoff} ORDER BY event.id) AS history`;
const selectContracts = `SELECT ${contractFields}, contract.status, ${contractHistory()} FROM erp_transport_freight_contract contract`;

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

async function shipmentBlocker(client, loadId, lock) {
  const { rows } = await client.query(
    `SELECT record.status FROM erp_transport_load_shipment shipment
     JOIN erp_transport_record record ON record.id = shipment.transport_record_id
     WHERE shipment.load_id = $1 AND shipment.cancelled_at IS NULL ORDER BY record.id${lock ? ' FOR UPDATE OF record' : ''}`, [loadId],
  );
  return !rows.length || rows.some(row => row.status !== 'READY') ? 'FREIGHT_CONTRACT_SHIPMENTS_NOT_READY' : null;
}

async function contractableLoadBlocker(client, scoped, loadId, load, lock) {
  if (load.status !== 'RELEASED') return 'FREIGHT_CONTRACT_LOAD_NOT_RELEASED';
  const shipmentIssue = await shipmentBlocker(client, loadId, lock);
  if (shipmentIssue) return shipmentIssue;
  const { rowCount } = await client.query(
    `SELECT id FROM erp_partner WHERE company_id = $1 AND id = $2 AND active AND kind IN ('supplier','both')${lock ? ' FOR SHARE' : ''}`,
    [scoped[0], load.carrier_id],
  );
  return rowCount ? null : 'FREIGHT_CONTRACT_CARRIER_UNAVAILABLE';
}

const actionErrors = {
  FREIGHT_CONTRACT_ACCESS_DENIED: [403, 'Seu perfil não tem acesso a esta operação de contratação.'],
  FREIGHT_CONTRACT_SEGREGATION: [403, 'A decisão exige uma identidade diferente da autoria.'],
  FREIGHT_CONTRACT_STATE_CONFLICT: [409, 'A contratação está em uma situação incompatível com esta ação.'],
  FREIGHT_CONTRACT_LOAD_NOT_RELEASED: [409, 'Libere a carga antes de contratar o frete.'],
  FREIGHT_CONTRACT_SHIPMENTS_NOT_READY: [409, 'Todas as expedições precisam estar aguardando despacho.'],
  FREIGHT_CONTRACT_CARRIER_UNAVAILABLE: [409, 'A transportadora não está ativa.'],
};

function requireActionAvailable(blocker) {
  if (blocker) fail(...actionErrors[blocker], blocker);
}

function contractActionBlocker(actor, contract, action) {
  if (action !== 'cancel' && actor.role !== 'transport_receiver') return 'FREIGHT_CONTRACT_ACCESS_DENIED';
  if (actor.role === 'transport_receiver' && contract.createdBy === actor.id) return 'FREIGHT_CONTRACT_SEGREGATION';
  if (contract.status === 'PENDING' || (action === 'cancel' && actor.role === 'transport_receiver' && contract.status === 'CONFIRMED')) return null;
  return 'FREIGHT_CONTRACT_STATE_CONFLICT';
}

async function describeContractActions(db, actor, scoped, loadId, load, contracts, asOf) {
  const decision = (contract, action) => asOf ? 'FREIGHT_CONTRACT_HISTORICAL_READ_ONLY' : contractActionBlocker(actor, contract, action);
  const needsConfirmation = contracts.some(contract => decision(contract, 'confirm') === null);
  const needsCancellation = contracts.some(contract => contract.status === 'CONFIRMED' && decision(contract, 'cancel') === null);
  const confirmation = needsConfirmation ? await contractableLoadBlocker(db, scoped, loadId, load, false) : null;
  const cancellation = needsCancellation ? await shipmentBlocker(db, loadId, false) : null;
  return contracts.map(contract => ({ ...contract, contractActions: Object.fromEntries([...statusByAction.keys()].map(action => {
    const blocker = decision(contract, action) ?? (action === 'confirm' ? confirmation
      : action === 'cancel' && contract.status === 'CONFIRMED' ? cancellation : null);
    return [action, { allowed: blocker === null, blocker }];
  })) }));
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

async function readFreightContracts(db, actor, loadId, { status, reference, limit, cursor, asOf, contractActions } = {}) {
  const scoped = scope(actor);
  if (contractActions !== undefined && contractActions !== '1') {
    fail(400, 'Use contractActions=1 para consultar a disponibilidade das ações.', 'INVALID_FREIGHT_CONTRACT_ACTION_DIAGNOSIS');
  }
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar as contratações de frete.', 'INVALID_FREIGHT_CONTRACT_STATUS');
  }
  const term = reference === undefined ? undefined : text(reference, 'um trecho da referência', 120);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? rowsLimit : limit;
  if (!Number.isInteger(size) || size < 1 || size > rowsLimit) {
    fail(400, 'Informe um limite entre 1 e 100 contratações.', 'INVALID_FREIGHT_CONTRACT_LIMIT');
  }
  if (cursor !== undefined && (!validId(cursor) || cursor.length !== 36)) {
    fail(400, 'Informe um cursor de contratação desta carga.', 'INVALID_FREIGHT_CONTRACT_CURSOR');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da contratação no formato AAAA-MM-DD.', 'INVALID_FREIGHT_CONTRACT_CUTOFF');
  }
  const after = cursor?.toLowerCase();
  const paged = limit !== undefined || after !== undefined || asOf !== undefined;
  const load = await loadRow(db, scoped, loadId);
  const { rows } = await db.query(`WITH cutoff AS (
      SELECT (($9::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), scoped AS NOT MATERIALIZED (
      SELECT contract.id, reference, created_at, ends_at,
        CASE WHEN ends_at IS NULL THEN contract.status ELSE coalesce(last_event.status, 'PENDING') END AS status
      FROM erp_transport_freight_contract contract CROSS JOIN cutoff
      LEFT JOIN LATERAL (
        SELECT event.status FROM erp_transport_freight_contract_event event
        WHERE event.contract_id = contract.id AND event.occurred_at < ends_at ORDER BY event.id DESC LIMIT 1
      ) last_event ON ends_at IS NOT NULL
      WHERE company_id = $1 AND branch_id = $2 AND load_id = $3
        AND (ends_at IS NULL OR created_at < ends_at)
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM scoped WHERE ($4::text IS NULL OR status = $4)
        AND ($6::text IS NULL OR strpos(lower(reference), lower($6)) > 0)
    ), anchor AS (
      SELECT id, created_at FROM scoped WHERE id = $7::uuid
    ), page AS (
      SELECT id, status, ends_at FROM filtered WHERE $7::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY (NOT $8::boolean AND status IN ('PENDING','CONFIRMED')) DESC, created_at DESC, id DESC LIMIT $5
    ), details AS (
      SELECT ${contractFields}, page.status, ${contractHistory('AND (page.ends_at IS NULL OR event.occurred_at < page.ends_at)')}
      FROM erp_transport_freight_contract contract JOIN page ON page.id = contract.id
    ) SELECT details.*, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
      CASE WHEN $8::boolean THEN EXISTS (SELECT 1 FROM scoped WHERE status IN ('PENDING','CONFIRMED')) END AS "activeContract"
    FROM (SELECT 1) meta LEFT JOIN details ON true
    ORDER BY (NOT $8::boolean AND details.status IN ('PENDING','CONFIRMED')) DESC, "createdAt" DESC, id DESC`,
    [...scoped, loadId, status ?? null, size + 1, term ?? null, after ?? null, paged, asOf ?? null],
  );
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor de contratação desta carga.', 'INVALID_FREIGHT_CONTRACT_CURSOR');
  let contracts = rows[0].id ? rows.slice(0, size).map(({ cursorFound, total, activeContract, ...row }) => row) : [];
  if (contractActions === '1') contracts = await describeContractActions(db, actor, scoped, loadId, load, contracts, asOf);
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status, reference: term, limit: limit === undefined ? undefined : size, cursor: after, asOf, contractActions })
    .filter(([, value]) => value !== undefined));
  return { filters, registry: { contracts, truncated, ...(asOf === undefined ? {} : { asOf }), ...(paged ? { total: rows[0].total,
    activeContract: rows[0].activeContract, nextCursor: truncated ? contracts.at(-1).id : null } : {}) } };
}

export async function listFreightContracts(db, actor, loadId, selection) {
  return (await readFreightContracts(db, actor, loadId, selection)).registry;
}

export async function exportFreightContracts(db, actor, loadId, selection) {
  const { filters, registry } = await readFreightContracts(db, actor, loadId, selection);
  return { schemaVersion: 1, loadId: loadId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...registry };
}

export async function readFreightContractCoverage(db, actor, {
  from, to, carrierId, coverage, minUncontractedHours, maxUncontractedHours, cursor, asOf,
} = {}) {
  const scoped = scope(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_FREIGHT_COVERAGE_CUTOFF');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)
      || (carrierId !== undefined && (!validId(carrierId) || carrierId.length !== 36))
      || (coverage !== undefined && !coverageStatuses.has(coverage))) {
    fail(400, 'Informe datas, transportadora e situação válidas para a cobertura do frete.', 'INVALID_FREIGHT_COVERAGE_FILTER');
  }
  const parseHours = value => typeof value === 'string' && value === String(Number(value)) ? Number(value) : value;
  const minimumHours = parseHours(minUncontractedHours);
  const maximumHours = parseHours(maxUncontractedHours);
  if ([minimumHours, maximumHours].some(bound => bound !== undefined && (!Number.isInteger(bound) || bound < 0 || bound > 87600))
      || (minimumHours !== undefined && maximumHours !== undefined && minimumHours > maximumHours)) {
    fail(400, 'Informe uma faixa válida de 0 a 87600 horas completas sem contratação.', 'INVALID_FREIGHT_COVERAGE_AGE');
  }
  const position = typeof cursor === 'string' ? cursor.split('|') : [];
  if (cursor !== undefined && (position.length !== 2 || position[0].length !== 27 || !utcCursor.test(position[0])
      || !isBusinessDate(position[0].slice(0, 10)) || position[1].length !== 36 || !validId(position[1]))) {
    fail(400, 'Informe um cursor válido para a cobertura do frete.', 'INVALID_FREIGHT_COVERAGE_CURSOR');
  }
  const carrier = carrierId?.toLowerCase() ?? null;
  const historical = asOf !== undefined;
  const { rows: [report] } = await db.query(`WITH clock AS (
    SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff,
      coalesce((($11::date + 1)::timestamp AT TIME ZONE 'UTC') - interval '1 microsecond', statement_timestamp()) AS observed_at
  ), released AS NOT MATERIALIZED (
    SELECT load.id, load.reference, load.carrier_id, load.carrier_name, load.company_id, load.branch_id, clock.cutoff, clock.observed_at,
      ${historical ? 'load_event.occurred_at' : 'load.decided_at'} AS decided_at
    FROM erp_transport_load load CROSS JOIN clock
    ${historical ? `JOIN LATERAL (
      SELECT event.action, event.occurred_at FROM erp_transport_load_event event
      WHERE event.load_id = load.id AND event.occurred_at < clock.cutoff ORDER BY event.id DESC LIMIT 1
    ) load_event ON load_event.action = 'release'` : ''}
    WHERE load.company_id = $1 AND load.branch_id = $2${historical ? '' : " AND load.status = 'RELEASED'"}
      AND ($5::uuid IS NULL OR load.carrier_id = $5)
  ), classified AS (
    SELECT load.id AS "loadId", load.reference, load.carrier_id AS "carrierId", load.carrier_name AS "carrierName",
      load.decided_at, load.observed_at, contract.id AS "contractId", contract.reference AS "contractReference",
      contract.currency AS "contractCurrency", contract.total_minor AS contract_minor,
      estimate.id AS "estimateId", estimate.revision AS "estimateRevision", estimate.currency AS "estimateCurrency",
      estimate.total_minor::text AS "estimateMinor",
      CASE WHEN estimate.id IS NOT NULL THEN coalesce(estimate.status, 'DRAFT') END AS "estimateStatus",
      CASE WHEN contract.id IS NOT NULL THEN contract.status
        WHEN estimate.status = 'APPROVED' THEN 'APPROVED_ESTIMATE'
        WHEN estimate.id IS NOT NULL THEN 'ESTIMATE_NOT_APPROVED' ELSE 'NO_ESTIMATE' END AS coverage
    FROM released load
    ${historical ? `LEFT JOIN LATERAL (
      SELECT record.id, record.reference, record.currency, record.total_minor, coalesce(last_event.status, 'PENDING') AS status
      FROM erp_transport_freight_contract record
      LEFT JOIN LATERAL (
        SELECT event.status FROM erp_transport_freight_contract_event event
        WHERE event.contract_id = record.id AND event.occurred_at < load.cutoff ORDER BY event.id DESC LIMIT 1
      ) last_event ON true
      WHERE (record.company_id, record.branch_id, record.load_id) = (load.company_id, load.branch_id, load.id)
        AND record.created_at < load.cutoff AND coalesce(last_event.status, 'PENDING') IN ('PENDING', 'CONFIRMED')
      ORDER BY record.created_at DESC, record.id DESC LIMIT 1
    ) contract ON true` : `LEFT JOIN erp_transport_freight_contract contract
      ON (contract.company_id, contract.branch_id, contract.load_id) = (load.company_id, load.branch_id, load.id)
        AND contract.status IN ('PENDING', 'CONFIRMED')`}
    LEFT JOIN LATERAL (
      SELECT current.id, current.revision, current.currency, current.total_minor, review.status
      FROM erp_transport_freight_estimate current LEFT JOIN erp_transport_freight_review review ON review.estimate_id = current.id
        AND (load.cutoff IS NULL OR review.reviewed_at < load.cutoff)
      WHERE current.load_id = load.id AND (load.cutoff IS NULL OR current.created_at < load.cutoff)
      ORDER BY current.revision DESC LIMIT 1
    ) estimate ON true
    WHERE ($3::date IS NULL OR load.decided_at >= ($3::date::timestamp AT TIME ZONE 'UTC'))
      AND ($4::date IS NULL OR load.decided_at < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND (($10::integer IS NULL AND $12::integer IS NULL) OR (contract.id IS NULL
        AND load.decided_at <= load.observed_at - make_interval(hours => coalesce($10, 0))
        AND ($12::integer IS NULL OR load.decided_at > load.observed_at - make_interval(hours => $12 + 1))))
  ), selected AS (
    SELECT * FROM classified WHERE ($6::text IS NULL OR coverage = $6)
  ), status_totals AS (
    SELECT coverage, count(*)::text AS "loadCount" FROM selected GROUP BY coverage
  ), contract_totals AS (
    SELECT coverage AS status, "contractCurrency" AS currency, count(*)::text AS "contractCount",
      sum(contract_minor)::text AS "totalMinor"
    FROM selected WHERE "contractId" IS NOT NULL GROUP BY coverage, "contractCurrency"
  ), page AS (
    SELECT *, to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "releasedAt",
      contract_minor::text AS "contractMinor",
      CASE WHEN $10::integer IS NOT NULL OR $12::integer IS NOT NULL
        THEN floor(extract(epoch FROM observed_at - decided_at) / 3600)::text END AS "uncontractedHours"
    FROM selected WHERE ($7::timestamptz IS NULL OR (decided_at, "loadId") < ($7, $8::uuid))
    ORDER BY decided_at DESC, "loadId" DESC LIMIT $9
  )
  SELECT ARRAY(SELECT to_jsonb(status_totals) FROM status_totals ORDER BY coverage) AS summary,
    ARRAY(SELECT to_jsonb(contract_totals) FROM contract_totals ORDER BY status, currency) AS "contractTotals",
    ARRAY(SELECT to_jsonb(page) - 'decided_at' - 'contract_minor' - 'observed_at'
      - (CASE WHEN $10::integer IS NULL AND $12::integer IS NULL THEN ARRAY['uncontractedHours'] ELSE ARRAY[]::text[] END)
      FROM page ORDER BY decided_at DESC, "loadId" DESC) AS loads`,
  [...scoped, from ?? null, to ?? null, carrier, coverage ?? null, position[0] ?? null, position[1] ?? null, coveragePageSize + 1,
    minimumHours ?? null, asOf ?? null, maximumHours ?? null]);
  const loads = report.loads.slice(0, coveragePageSize);
  const truncated = report.loads.length > coveragePageSize;
  const last = loads.at(-1);
  return { schemaVersion: 1, filters: { from: from ?? null, to: to ?? null, carrierId: carrier, coverage: coverage ?? null,
    ...(minimumHours === undefined ? {} : { minUncontractedHours: minimumHours }),
    ...(maximumHours === undefined ? {} : { maxUncontractedHours: maximumHours }),
    ...(historical ? { asOf } : {}),
    cursor: cursor ?? null }, summary: report.summary, contractTotals: report.contractTotals, loads, truncated,
  nextCursor: truncated ? `${last.releasedAt}|${last.loadId}` : null };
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
  requireActionAvailable(await contractableLoadBlocker(client, scoped, loadId, load, true));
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
  requireActionAvailable(contractActionBlocker(actor, current, action));
  if (action === 'confirm') requireActionAvailable(await contractableLoadBlocker(client, scoped, loadId, load, true));
  if (action === 'cancel' && current.status === 'CONFIRMED') requireActionAvailable(await shipmentBlocker(client, loadId, true));
  await client.query('UPDATE erp_transport_freight_contract SET status = $2 WHERE id = $1', [contractId, nextStatus]);
  await recordEvent(client, actor, contractId, action, nextStatus, reason);
  return findContract(client, scoped, loadId, contractId);
}
