import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maximumCount = 9223372036854775807n;
const requiredDays = 2;
const maximumPageSize = 100;
const blockingDaySampleSize = 25;
const observationFields = `o.id, to_char(o.business_date, 'YYYY-MM-DD') AS "businessDate", o.revision,
  o.legacy_reference AS "legacyReference", o.erp_reference AS "erpReference", o.checks,
  coalesce(r.status, 'PENDING') AS status, o.created_by AS "createdBy", o.created_at AS "createdAt",
  o.reason, r.reviewed_by AS "reviewedBy", r.reviewed_at AS "reviewedAt", r.reason AS "reviewReason"`;
const cutoverFields = `id, observation_ids AS "observationIds", reason, authorized_by AS "authorizedBy", authorized_at AS "authorizedAt"`;

function scope(actor, role) {
  if (!actor?.id || !actor.companyId || !actor.branchId ||
      !(role ? actor.role === role : ['rollout_planner', 'rollout_approver'].includes(actor.role))) {
    fail(403, 'O perfil não tem autorização para a operação paralela.', 'PARALLEL_RUN_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) {
    fail(400, 'Informe um identificador válido da operação paralela.', 'INVALID_PARALLEL_RUN_IDENTIFIER');
  }
  return value;
}

function text(value, field, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_PARALLEL_RUN_INPUT');
  }
  return value.trim();
}

function exactCount(value) {
  const raw = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(raw) || BigInt(raw) > maximumCount) {
    fail(400, 'Informe totais inteiros não negativos em unidades equivalentes.', 'INVALID_PARALLEL_RUN_COUNT');
  }
  return BigInt(raw);
}

function formatChecks(checks) {
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > 30) {
    fail(400, 'Informe de 1 a 30 comparações para a data declarada.', 'INVALID_PARALLEL_RUN_CHECKS');
  }
  const metrics = new Set();
  return checks.map(item => {
    const metric = text(item?.metric, 'a métrica e sua unidade', 120);
    const key = metricKey(metric);
    if (metrics.has(key)) fail(400, 'Cada métrica deve aparecer uma única vez por observação.', 'PARALLEL_RUN_DUPLICATE_METRIC');
    metrics.add(key);
    const legacyCount = exactCount(item.legacyCount);
    const erpCount = exactCount(item.erpCount);
    return { metric, legacyCount: String(legacyCount), erpCount: String(erpCount), difference: String(erpCount - legacyCount) };
  });
}

function metricKey(metric) {
  return metric.toLocaleLowerCase('pt-BR').normalize('NFC');
}

export async function compareParallelObservation(db, actor, waveId, observationId) {
  const params = [...scope(actor), identifier(waveId), identifier(observationId)];
  const { rows: [current, previous] } = await db.query(
    `WITH selected AS (
       SELECT o.* FROM erp_rollout_parallel_observation o
       JOIN erp_rollout_wave wave ON wave.id = o.wave_id AND wave.company_id = $1 AND wave.branch_id = $2
       WHERE wave.id = $3 AND o.id = $4
     ), revisions AS (
       SELECT * FROM selected
       UNION ALL
       (SELECT prior.* FROM erp_rollout_parallel_observation prior JOIN selected
         ON prior.wave_id = selected.wave_id AND prior.business_date = selected.business_date
        WHERE prior.revision < selected.revision ORDER BY prior.revision DESC LIMIT 1)
     )
     SELECT ${observationFields} FROM revisions o
     LEFT JOIN erp_rollout_parallel_review r ON r.observation_id = o.id
     ORDER BY o.revision DESC`, params);
  if (!current) fail(404, 'Observação da operação paralela não encontrada.', 'PARALLEL_RUN_OBSERVATION_NOT_FOUND');
  const metrics = [];
  const references = [];
  if (previous) {
    const earlier = new Map(previous.checks.map(row => [metricKey(row.metric), row]));
    for (const after of current.checks) {
      const key = metricKey(after.metric);
      const before = earlier.get(key);
      earlier.delete(key);
      if (!before) metrics.push({ metric: after.metric, status: 'ADDED', before: null, after, variation: null });
      else if (before.legacyCount !== after.legacyCount || before.erpCount !== after.erpCount) {
        const variation = Object.fromEntries(['legacyCount', 'erpCount', 'difference']
          .map(field => [field, String(BigInt(after[field]) - BigInt(before[field]))]));
        metrics.push({ metric: after.metric, status: 'CHANGED', before, after, variation });
      }
    }
    for (const before of earlier.values()) metrics.push({ metric: before.metric, status: 'REMOVED', before, after: null, variation: null });
    for (const field of ['legacyReference', 'erpReference']) {
      if (previous[field] !== current[field]) references.push({ field, before: previous[field], after: current[field] });
    }
  }
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), current, previous: previous ?? null, metrics, references };
}

const runSnapshot = `
WITH wave AS (
  SELECT id, status FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3
), revisions AS (
  SELECT ${observationFields}, o.has_difference,
         row_number() OVER (PARTITION BY o.business_date ORDER BY o.revision DESC) AS priority
    FROM wave JOIN erp_rollout_parallel_observation o ON o.wave_id = wave.id
    LEFT JOIN erp_rollout_parallel_review r ON r.observation_id = o.id
), daily AS (
  SELECT * FROM revisions WHERE priority = 1
), summary AS (
  SELECT count(*) FILTER (WHERE status = 'APPROVED' AND NOT has_difference)::integer AS "reviewedDays",
    coalesce(array_agg(id ORDER BY "businessDate") FILTER (WHERE status = 'APPROVED' AND NOT has_difference), '{}') AS "observationIds",
    jsonb_build_object('total', count(*)::text,
      'pending', count(*) FILTER (WHERE status = 'PENDING')::text,
      'rejected', count(*) FILTER (WHERE status = 'REJECTED')::text,
      'divergent', count(*) FILTER (WHERE has_difference)::text,
      'blocked', count(*) FILTER (WHERE status <> 'APPROVED' OR has_difference)::text) AS "dayCounts"
  FROM daily
), filtered AS (
  SELECT * FROM revisions
   WHERE ($4::text IS NULL OR "businessDate" >= $4) AND ($5::text IS NULL OR "businessDate" <= $5)
     AND ($13::date IS NULL OR "createdAt" >= ($13::date::timestamp AT TIME ZONE 'UTC'))
     AND ($14::date IS NULL OR "createdAt" < (($14::date + 1)::timestamp AT TIME ZONE 'UTC'))
     AND ($15::date IS NULL OR "reviewedAt" >= ($15::date::timestamp AT TIME ZONE 'UTC'))
     AND ($16::date IS NULL OR "reviewedAt" < (($16::date + 1)::timestamp AT TIME ZONE 'UTC'))
     AND ($6::text IS NULL OR status = $6)
     AND ($7::text IS NULL OR ($7 = 'LATEST' AND priority = 1) OR ($7 = 'SUPERSEDED' AND priority > 1))
     AND ($8::boolean IS NULL OR has_difference = $8)
     AND (($11::text IS NULL AND $12::boolean IS NULL) OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(checks) AS entry(value)
       WHERE ($11::text IS NULL OR strpos(lower(entry.value->>'metric'), lower($11)) > 0)
         AND ($12::boolean IS NULL OR (entry.value->>'difference' <> '0') = $12)
     ))
), anchor AS (
  SELECT "businessDate", revision FROM revisions WHERE id = $9::uuid
), displayed AS (
  SELECT * FROM filtered
  WHERE $9::uuid IS NULL OR ("businessDate", revision) < (SELECT "businessDate", revision FROM anchor)
  ORDER BY "businessDate" DESC, revision DESC LIMIT $10
), filtered_summary AS (
  SELECT jsonb_build_object('total', count(*)::text,
    'pending', count(*) FILTER (WHERE status = 'PENDING')::text,
    'approved', count(*) FILTER (WHERE status = 'APPROVED')::text,
    'rejected', count(*) FILTER (WHERE status = 'REJECTED')::text,
    'matched', count(*) FILTER (WHERE NOT has_difference)::text,
    'divergent', count(*) FILTER (WHERE has_difference)::text) AS totals
  FROM filtered
)
SELECT wave.status AS "waveStatus", summary.*,
  NOT EXISTS(SELECT 1 FROM erp_rollout_criterion WHERE wave_id = wave.id AND evidence_reference IS NULL)
    AND (SELECT count(*) FROM erp_rollout_criterion WHERE wave_id = wave.id) = 4 AS "checklistComplete",
  (SELECT to_jsonb(cutover) FROM (SELECT ${cutoverFields} FROM erp_rollout_parallel_cutover WHERE wave_id = $3) cutover) AS cutover,
  ARRAY(SELECT to_jsonb(displayed) - 'priority' - 'has_difference' FROM displayed ORDER BY "businessDate" DESC, revision DESC) AS observations,
  ARRAY(SELECT jsonb_build_object('observationId', id, 'businessDate', "businessDate", 'revision', revision,
      'status', status, 'hasDifference', has_difference)
    FROM daily WHERE status <> 'APPROVED' OR has_difference
    ORDER BY "businessDate" DESC LIMIT ${blockingDaySampleSize}) AS "blockingDays",
  filtered_summary.totals AS "filteredSummary", ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
FROM wave CROSS JOIN summary CROSS JOIN filtered_summary
`;

function waveNotFound() {
  fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
}

export async function auditParallelCutover(db, actor, waveId) {
  const keys = [...scope(actor), identifier(waveId)];
  const { rows: [result] } = await db.query(`
    WITH wave AS (
      SELECT id FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), cutover AS (
      SELECT c.* FROM wave JOIN erp_rollout_parallel_cutover c ON c.wave_id = wave.id
    ), latest AS (
      SELECT DISTINCT ON (o.business_date) o.id, o.business_date,
        coalesce(r.status = 'APPROVED', false) AND NOT o.has_difference AS eligible
      FROM cutover c JOIN erp_rollout_parallel_observation o ON o.wave_id = c.wave_id AND o.created_at <= c.authorized_at
      LEFT JOIN erp_rollout_parallel_review r ON r.observation_id = o.id AND r.reviewed_at <= c.authorized_at
      ORDER BY o.business_date, o.revision DESC
    ), recorded AS (
      SELECT item.id, count(*) AS occurrences
      FROM cutover CROSS JOIN LATERAL unnest(observation_ids) item(id)
      GROUP BY item.id
    ), discrepancies AS (
      SELECT 'MISSING' AS kind, l.id, l.business_date, 1::bigint AS occurrences
      FROM latest l WHERE l.eligible AND NOT EXISTS (SELECT 1 FROM recorded r WHERE r.id = l.id)
      UNION ALL
      SELECT 'UNEXPECTED', r.id, l.business_date, r.occurrences
      FROM recorded r LEFT JOIN latest l ON l.id = r.id WHERE l.eligible IS DISTINCT FROM true
      UNION ALL
      SELECT 'DUPLICATE', r.id, l.business_date, r.occurrences - 1
      FROM recorded r LEFT JOIN latest l ON l.id = r.id WHERE r.occurrences > 1
    ), sample AS (
      SELECT * FROM discrepancies ORDER BY kind, business_date NULLS LAST, id NULLS LAST LIMIT $4
    )
    SELECT wave.id AS "waveId", c.id AS "cutoverId", c.authorized_at AS "authorizedAt",
      cardinality(c.observation_ids)::text AS "recordedCount",
      (SELECT count(*)::text FROM latest WHERE eligible) AS "eligibleDays",
      (SELECT count(*)::text FROM latest WHERE NOT eligible) AS "blockedDays",
      (SELECT count(*)::text FROM discrepancies) AS "issueCount",
      ARRAY(SELECT jsonb_build_object('kind', kind, 'observationId', id,
        'businessDate', to_char(business_date, 'YYYY-MM-DD'), 'occurrences', occurrences::text)
        FROM sample ORDER BY kind, business_date NULLS LAST, id NULLS LAST) AS issues
    FROM wave LEFT JOIN cutover c ON c.wave_id = wave.id`, [...keys, blockingDaySampleSize + 1]);
  if (!result) waveNotFound();
  const { cutoverId, eligibleDays, blockedDays, issueCount, issues } = result;
  const status = !cutoverId ? 'NOT_AUTHORIZED'
    : issueCount === '0' && blockedDays === '0' && BigInt(eligibleDays) >= BigInt(requiredDays) ? 'CONSISTENT' : 'DIVERGENT';
  return { schemaVersion: 1, ...result, status, requiredDays, issues: issues.slice(0, blockingDaySampleSize),
    truncated: issues.length > blockingDaySampleSize };
}

async function snapshot(db, params, {
  from, to, registeredFrom, registeredTo, status, revision, reconciliation, metric, metricResult, cursor, limit = maximumPageSize,
  reviewedFrom, reviewedTo,
} = {}) {
  const { rows: [result] } = await db.query(runSnapshot, [
    ...params, from ?? null, to ?? null, status ?? null, revision ?? null,
    reconciliation === undefined ? null : reconciliation === 'DIVERGENT', cursor ?? null, limit + 1,
    metric ?? null, metricResult === undefined ? null : metricResult === 'DIVERGENT',
    registeredFrom ?? null, registeredTo ?? null, reviewedFrom ?? null, reviewedTo ?? null,
  ]);
  if (!result) waveNotFound();
  if (!result.cursorFound) fail(400, 'Informe um cursor do histórico desta onda.', 'INVALID_PARALLEL_RUN_CURSOR');
  const blockingCodes = [];
  if (result.waveStatus !== 'IN_PROGRESS') blockingCodes.push('WAVE_NOT_IN_PROGRESS');
  if (!result.checklistComplete) blockingCodes.push('CHECKLIST_INCOMPLETE');
  if (result.reviewedDays < requiredDays) blockingCodes.push('INSUFFICIENT_REVIEWED_DAYS');
  const { dayCounts, blockingDays } = result;
  if (dayCounts.pending !== '0' || dayCounts.rejected !== '0') blockingCodes.push('LATEST_REVISIONS_NOT_APPROVED');
  if (dayCounts.divergent !== '0') blockingCodes.push('UNRESOLVED_DIFFERENCES');
  if (result.cutover) blockingCodes.push('CUTOVER_ALREADY_AUTHORIZED');
  const observations = result.observations.slice(0, limit);
  const truncated = result.observations.length > limit;
  return {
    observations, truncated, nextCursor: truncated ? observations.at(-1).id : null, summary: result.filteredSummary,
    cutover: result.cutover, readiness: { ready: blockingCodes.length === 0, requiredDays, reviewedDays: result.reviewedDays,
      blockingCodes, dayCounts, blockingDays, blockingDaysTruncated: dayCounts.blocked !== String(blockingDays.length) },
    observationIds: result.observationIds,
  };
}

function pagination({ cursor, limit }) {
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a operação paralela.', 'INVALID_PARALLEL_RUN_CURSOR');
  }
  const size = limit === undefined ? maximumPageSize : typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > maximumPageSize) {
    fail(400, 'Informe um limite de 1 a 100 comparações.', 'INVALID_PARALLEL_RUN_LIMIT');
  }
  return { cursor: cursor?.toLowerCase(), limit: size };
}

export async function getParallelRun(db, actor, waveId, {
  from, to, registeredFrom, registeredTo, reviewedFrom, reviewedTo, status, revision, reconciliation, metric, metricResult, cursor, limit,
} = {}) {
  const keys = [...scope(actor), identifier(waveId)];
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))
    || (from !== undefined && to !== undefined && from > to)
    || (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status))) {
    fail(400, 'Informe datas de negócio em ordem e uma situação válida para a revisão.', 'INVALID_PARALLEL_RUN_FILTERS');
  }
  if ((registeredFrom !== undefined && !isBusinessDate(registeredFrom)) || (registeredTo !== undefined && !isBusinessDate(registeredTo))
    || (registeredFrom !== undefined && registeredTo !== undefined && registeredFrom > registeredTo)) {
    fail(400, 'Informe datas de registro em UTC no formato AAAA-MM-DD e em ordem.', 'INVALID_PARALLEL_RUN_FILTERS');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom !== undefined && reviewedTo !== undefined && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe datas de parecer em UTC no formato AAAA-MM-DD e em ordem.', 'INVALID_PARALLEL_RUN_FILTERS');
  }
  if (revision !== undefined && !['LATEST', 'SUPERSEDED'].includes(revision)) {
    fail(400, 'Informe LATEST ou SUPERSEDED para filtrar a revisão por data de negócio.', 'INVALID_PARALLEL_RUN_FILTERS');
  }
  if (reconciliation !== undefined && !['MATCHED', 'DIVERGENT'].includes(reconciliation)) {
    fail(400, 'Informe um resultado válido para a conciliação da comparação.', 'INVALID_PARALLEL_RUN_FILTERS');
  }
  if (metricResult !== undefined && !['MATCHED', 'DIVERGENT'].includes(metricResult)) {
    fail(400, 'Informe um resultado válido para filtrar as métricas.', 'INVALID_PARALLEL_RUN_FILTERS');
  }
  const term = metric === undefined ? undefined : text(metric, 'o trecho da métrica', 120);
  const page = pagination({ cursor, limit });
  const { observationIds, ...result } = await snapshot(db, keys, {
    from, to, registeredFrom, registeredTo, reviewedFrom, reviewedTo, status, revision, reconciliation, metric: term, metricResult, ...page,
  });
  return result;
}

export async function exportParallelRun(db, actor, waveId, filters = {}) {
  const result = await getParallelRun(db, actor, waveId, filters);
  const { from, to, registeredFrom, registeredTo, reviewedFrom, reviewedTo, status, revision,
    reconciliation, metric, metricResult, cursor, limit } = filters;
  return {
    schemaVersion: 1, waveId: waveId.toLowerCase(),
    filters: { from: from ?? null, to: to ?? null, status: status ?? null, ...(revision === undefined ? {} : { revision }),
      ...(registeredFrom === undefined ? {} : { registeredFrom }), ...(registeredTo === undefined ? {} : { registeredTo }),
      ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }),
      ...(reconciliation === undefined ? {} : { reconciliation }),
      ...(metric === undefined ? {} : { metric: metric.trim() }), ...(metricResult === undefined ? {} : { metricResult }),
      ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }), ...(limit === undefined ? {} : { limit: Number(limit) }) },
    ...result,
  };
}

async function lockWave(client, params) {
  const { rows: [wave] } = await client.query(
    'SELECT id, status, created_by FROM erp_rollout_wave WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE',
    params,
  );
  if (!wave) waveNotFound();
  return wave;
}

async function requireEditable(client, wave) {
  if (!['IN_PROGRESS', 'PAUSED'].includes(wave.status)) {
    fail(409, 'A onda deve estar em andamento ou pausada para registrar a operação paralela.', 'PARALLEL_RUN_WAVE_STATE');
  }
  const saved = await client.query('SELECT 1 FROM erp_rollout_parallel_cutover WHERE wave_id = $1', [wave.id]);
  if (saved.rowCount) fail(409, 'A autorização de virada já foi registrada para esta onda.', 'PARALLEL_RUN_AUTHORIZED');
}

async function listObservation(client, waveId, id) {
  const { rows: [observation] } = await client.query(
    `SELECT ${observationFields} FROM erp_rollout_parallel_observation o
     LEFT JOIN erp_rollout_parallel_review r ON r.observation_id = o.id
     WHERE o.wave_id = $1 AND o.id = $2`, [waveId, id],
  );
  return observation;
}

export async function createParallelObservation(client, actor, waveId, payload) {
  const params = [...scope(actor, 'rollout_planner'), identifier(waveId)];
  const { businessDate, legacyReference, erpReference, checks, reason } = payload;
  if (!isBusinessDate(businessDate)) fail(400, 'Informe a data observada no formato AAAA-MM-DD.', 'INVALID_PARALLEL_RUN_DATE');
  const comparison = formatChecks(checks);
  const values = [text(legacyReference, 'a referência do legado', 160), text(erpReference, 'a referência do ERP', 160),
    JSON.stringify(comparison), comparison.some(item => item.difference !== '0'), text(reason, 'o motivo do registro', 400)];
  const wave = await lockWave(client, params);
  await requireEditable(client, wave);
  const { rows: [calendar] } = await client.query(`SELECT $3::date <= (clock_timestamp() AT TIME ZONE
    CASE WHEN jurisdiction = 'PT' OR jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
      ELSE coalesce(policy.time_zone, CASE WHEN jurisdiction = 'BR' OR jurisdiction LIKE 'BR-%' THEN 'America/Sao_Paulo' ELSE 'UTC' END) END
    )::date AS "valid" FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
    WHERE branch.company_id = $1 AND branch.id = $2`, [...params.slice(0, 2), businessDate]);
  if (!calendar?.valid) fail(400, 'A data observada não pode estar no futuro no calendário da filial.', 'INVALID_PARALLEL_RUN_DATE');
  const { rows: [latest] } = await client.query(
    `SELECT o.revision, r.status FROM erp_rollout_parallel_observation o
     LEFT JOIN erp_rollout_parallel_review r ON r.observation_id = o.id
     WHERE o.wave_id = $1 AND o.business_date = $2 ORDER BY o.revision DESC LIMIT 1`, [wave.id, businessDate],
  );
  if (latest && !latest.status) fail(409, 'Conclua a revisão pendente desta data antes de criar outra.', 'PARALLEL_RUN_REVIEW_PENDING');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_rollout_parallel_observation
    (id, wave_id, business_date, revision, legacy_reference, erp_reference, checks, has_difference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, wave.id, businessDate, (latest?.revision ?? 0) + 1, ...values, actor.id]);
  return listObservation(client, wave.id, id);
}

export async function reviewParallelObservation(client, actor, waveId, observationId, { decision, reason }) {
  const params = [...scope(actor, 'rollout_approver'), identifier(waveId)];
  const id = identifier(observationId);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição da comparação.', 'INVALID_PARALLEL_RUN_DECISION');
  const reviewReason = text(reason, 'a justificativa da revisão', 400);
  const wave = await lockWave(client, params);
  await requireEditable(client, wave);
  const observation = await listObservation(client, wave.id, id);
  if (!observation) fail(404, 'Observação da operação paralela não encontrada.', 'PARALLEL_RUN_OBSERVATION_NOT_FOUND');
  if (observation.createdBy === actor.id || wave.created_by === actor.id) {
    fail(403, 'A observação exige revisão independente.', 'PARALLEL_RUN_SEGREGATION_REQUIRED');
  }
  if (observation.status !== 'PENDING') fail(409, 'A observação já foi revisada.', 'PARALLEL_RUN_ALREADY_REVIEWED');
  await client.query('INSERT INTO erp_rollout_parallel_review (observation_id, status, reason, reviewed_by) VALUES ($1,$2,$3,$4)',
    [id, decision === 'approve' ? 'APPROVED' : 'REJECTED', reviewReason, actor.id]);
  return listObservation(client, wave.id, id);
}

export async function authorizeParallelCutover(client, actor, waveId, { reason }) {
  const params = [...scope(actor, 'rollout_approver'), identifier(waveId)];
  const authorizationReason = text(reason, 'a justificativa da autorização', 400);
  const wave = await lockWave(client, params);
  const contributor = await client.query(`SELECT 1 FROM erp_rollout_parallel_observation WHERE wave_id = $1 AND created_by = $2
    UNION ALL SELECT 1 FROM erp_rollout_event WHERE wave_id = $1 AND actor_id = $2 AND action IN ('create', 'record_evidence', 'clear_evidence')
    LIMIT 1`, [wave.id, actor.id]);
  if (contributor.rowCount || wave.created_by === actor.id) {
    fail(403, 'A autorização deve ser independente de quem preparou as evidências.', 'PARALLEL_RUN_SEGREGATION_REQUIRED');
  }
  const current = await snapshot(client, params);
  if (!current.readiness.ready) {
    fail(409, 'A autorização exige onda ativa, checklist completo e as últimas observações reconciliadas e revisadas.', 'PARALLEL_RUN_CUTOVER_NOT_READY');
  }
  const { rows: [cutover] } = await client.query(
    `INSERT INTO erp_rollout_parallel_cutover (id, wave_id, observation_ids, reason, authorized_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING ${cutoverFields}`,
    [randomUUID(), wave.id, current.observationIds, authorizationReason, actor.id],
  );
  return cutover;
}
