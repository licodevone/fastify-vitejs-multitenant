import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const readers = ['manufacturing_planner', 'manufacturing_manager', 'production_operator', 'warehouse', 'controller'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const worklistStatuses = new Set(['NO_RECORDED_TIME', 'WITH_RECORDED_TIME']);
const lifecycleStatuses = new Set(['NOT_STARTED', 'IN_PROGRESS', 'FINISHED']);
const readinessStatuses = new Set(['READY_TO_START', 'WAITING_FOR_PREDECESSOR']);
const timingStatuses = new Set(['NO_RECORDED_TIME', 'UNFINISHED', 'OVER_PLAN', 'AT_PLAN', 'UNDER_PLAN']);
const pageSize = 50;
const columns = `id::text AS id, step_sequence AS "stepSequence", actual_minutes AS "actualMinutes", reference, reason,
  recorded_by AS "recordedBy", recorded_at AS "recordedAt"`;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso aos tempos de fabricação.', 'ROUTE_EXECUTION_ACCESS_DENIED');
}

function scope(actor, orderId, roles) {
  authorize(actor, roles);
  if (typeof orderId !== 'string' || !uuid.test(orderId)) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  return [actor.companyId, actor.branchId, orderId];
}

function isText(value, max) {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= max && !value.includes('\0');
}

function lifecycle(events, stepSequence) {
  const start = events.find(event => event.stepSequence === stepSequence && event.action === 'start');
  const finish = events.find(event => event.stepSequence === stepSequence && event.action === 'finish');
  return {
    lifecycleStatus: finish ? 'FINISHED' : start ? 'IN_PROGRESS' : 'NOT_STARTED',
    startedAt: start ? new Date(start.occurredAt).toISOString() : null, startedBy: start?.actorId ?? null, startReason: start?.reason ?? null,
    finishedAt: finish ? new Date(finish.occurredAt).toISOString() : null, finishedBy: finish?.actorId ?? null, finishReason: finish?.reason ?? null,
  };
}

const lifecycleColumns = `step_sequence AS "stepSequence", action, actor_id AS "actorId", reason, occurred_at AS "occurredAt"`;

function completionGate(routing, events) {
  const required = events.length > 0;
  const finished = new Set(events.filter(event => event.action === 'finish').map(event => event.stepSequence));
  const pendingStepSequences = required ? (routing?.steps ?? []).map(step => step.sequence)
    .filter(sequence => !finished.has(sequence)).sort((left, right) => left - right) : [];
  return { required, ready: pendingStepSequences.length === 0, pendingStepSequences };
}

export async function requireFinishedRouteSteps(client, order) {
  // Production actions and route-step transitions serialize on the same order row.
  const { rows: events } = await client.query(`SELECT step_sequence AS "stepSequence", action
    FROM erp_production_route_step_event WHERE order_id = $1`, [order.id]);
  const gate = completionGate(order.routing_snapshot, events);
  if (!gate.ready) fail(409, 'Encerre todas as etapas do roteiro antes de concluir a ordem.', 'PRODUCTION_ROUTE_STEPS_PENDING');
}

function routeOrderBlocker(actor, order) {
  if (actor.role !== 'production_operator') return 'ROUTE_EXECUTION_ACCESS_DENIED';
  if (order.status !== 'RELEASED') return 'ROUTE_EXECUTION_ORDER_NOT_RELEASED';
  if ([order.created_by, order.released_by].includes(actor.id)) return 'PRODUCTION_SEGREGATION';
  return null;
}

function predecessorSequence(steps, sequence) {
  return steps.reduce((previous, candidate) => candidate.sequence < sequence ? Math.max(previous, candidate.sequence) : previous, 0);
}

function routeStepBlocker(action, currentStatus, predecessor, predecessorStatus) {
  if (action === 'start' ? currentStatus !== 'NOT_STARTED' : currentStatus !== 'IN_PROGRESS') return 'ROUTE_STEP_INVALID_TRANSITION';
  if (action === 'start' && predecessor && predecessorStatus !== 'FINISHED') return 'ROUTE_STEP_PREDECESSOR_PENDING';
  return null;
}

function actionAvailability(blocker) {
  return { allowed: blocker === null, blocker };
}

export async function getRouteExecution(db, actor, orderId, { cursor, stepActions } = {}) {
  const parameters = scope(actor, orderId, readers);
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Cursor dos apontamentos inválido.', 'INVALID_ROUTE_EXECUTION_CURSOR');
  }
  if (stepActions !== undefined && stepActions !== '1') {
    fail(400, 'Use stepActions=1 para consultar as ações das etapas.', 'INVALID_ROUTE_STEP_ACTIONS');
  }
  const { rows: [record] } = await db.query(
    `WITH scoped_order AS (
       SELECT id, routing_snapshot, status, created_by, released_by FROM erp_production_order WHERE company_id = $1 AND branch_id = $2 AND id = $3
     ), execution AS (
       SELECT event.* FROM erp_production_route_execution event JOIN scoped_order ON scoped_order.id = event.order_id
     ), totals AS (
       SELECT step_sequence AS "sequence", sum(actual_minutes)::text AS "actualMinutes", count(*)::text AS "entryCount"
       FROM execution GROUP BY step_sequence
     ), page AS (
       SELECT ${columns}, id AS sort_id FROM execution WHERE ($4::bigint IS NULL OR id < $4) ORDER BY sort_id DESC LIMIT $5
     )
     SELECT order_row.routing_snapshot AS routing, order_row.status, order_row.created_by, order_row.released_by,
       coalesce((SELECT jsonb_agg(to_jsonb(totals)) FROM totals), '[]') AS totals,
       coalesce((SELECT jsonb_agg(to_jsonb(page) - 'sort_id' ORDER BY sort_id DESC) FROM page), '[]') AS entries,
       ARRAY(SELECT to_jsonb(step_event) FROM (
         SELECT ${lifecycleColumns} FROM erp_production_route_step_event WHERE order_id = order_row.id
       ) step_event) AS lifecycle_events
     FROM scoped_order order_row`, [...parameters, cursor ?? null, pageSize + 1],
  );
  if (!record) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  const totals = new Map(record.totals.map(item => [item.sequence, item]));
  const steps = (record.routing?.steps ?? []).map(step => ({
    ...step, actualMinutes: '0', entryCount: '0', ...totals.get(step.sequence), ...lifecycle(record.lifecycle_events, step.sequence),
  }));
  if (stepActions === '1') {
    const orderBlocker = routeOrderBlocker(actor, record);
    const statuses = new Map(steps.map(step => [step.sequence, step.lifecycleStatus]));
    for (const step of steps) {
      const predecessor = predecessorSequence(steps, step.sequence);
      const blockerFor = action => orderBlocker ?? routeStepBlocker(action, step.lifecycleStatus, predecessor, statuses.get(predecessor));
      step.actions = { start: actionAvailability(blockerFor('start')), finish: actionAvailability(blockerFor('finish')),
        recordTime: actionAvailability(orderBlocker) };
    }
  }
  const entries = record.entries.slice(0, pageSize);
  return { routingRevision: record.routing?.revision ?? null, steps, entries, completionGate: completionGate(record.routing, record.lifecycle_events),
    nextCursor: record.entries.length > pageSize ? entries.at(-1).id : null };
}

export async function exportRouteExecution(db, actor, orderId, { cursor, stepActions } = {}) {
  const report = await getRouteExecution(db, actor, orderId, { cursor, stepActions });
  return { schemaVersion: 1, orderId: orderId.toLowerCase(),
    filters: { cursor: cursor ?? null, ...(stepActions === undefined ? {} : { stepActions }) }, ...report };
}

async function readRouteExecutionWorklist(db, actor, {
  sku, orderId, stepSequence, status, lifecycleStatus, readiness, timingStatus, minReadyMinutes, minRunningMinutes, limit = pageSize, cursor,
  minCompletedMinutes, maxCompletedMinutes, finishedFrom, finishedTo,
} = {}) {
  authorize(actor, readers);
  const sequence = typeof stepSequence === 'string' && /^[1-9]\d?$/.test(stepSequence) ? Number(stepSequence) : stepSequence;
  const size = typeof limit === 'string' && /^[1-9]\d?$/.test(limit) ? Number(limit) : limit;
  const minimumWait = typeof minReadyMinutes === 'string' && /^(0|[1-9]\d{0,7})$/.test(minReadyMinutes)
    ? Number(minReadyMinutes) : minReadyMinutes;
  if (minimumWait !== undefined && (!Number.isInteger(minimumWait) || minimumWait < 0 || minimumWait > 5256000)) {
    fail(400, 'Informe de zero a 5256000 minutos completos de espera para início.', 'INVALID_ROUTE_EXECUTION_READY_MINUTES');
  }
  const minimumRun = typeof minRunningMinutes === 'string' && /^(0|[1-9]\d{0,7})$/.test(minRunningMinutes)
    ? Number(minRunningMinutes) : minRunningMinutes;
  if (minimumRun !== undefined && (!Number.isInteger(minimumRun) || minimumRun < 0 || minimumRun > 5256000)) {
    fail(400, 'Informe de zero a 5256000 minutos completos em execução.', 'INVALID_ROUTE_EXECUTION_RUNNING_MINUTES');
  }
  const [minimumCompleted, maximumCompleted] = [minCompletedMinutes, maxCompletedMinutes].map(value =>
    typeof value === 'string' && /^(0|[1-9]\d{0,7})$/.test(value) ? Number(value) : value);
  if ([minimumCompleted, maximumCompleted].some(value => value !== undefined
    && (!Number.isInteger(value) || value < 0 || value > 5256000))
      || (minimumCompleted !== undefined && maximumCompleted !== undefined && minimumCompleted > maximumCompleted)) {
    fail(400, 'Informe limites válidos de duração, em minutos completos, na ordem crescente.', 'INVALID_ROUTE_EXECUTION_COMPLETED_MINUTES');
  }
  if ((finishedFrom !== undefined && !isBusinessDate(finishedFrom))
    || (finishedTo !== undefined && !isBusinessDate(finishedTo)) || (finishedFrom && finishedTo && finishedFrom > finishedTo)) {
    fail(400, 'Informe um intervalo válido de encerramento em UTC.', 'INVALID_ROUTE_EXECUTION_FINISH_WINDOW');
  }
  const position = typeof cursor === 'string' && cursor.trim() === cursor ? cursor.split('/') : [];
  const [cursorOrder, cursorStep] = position;
  if (cursor !== undefined && (position.length !== 2 || !uuid.test(cursorOrder)
    || !/^(?:[1-4]\d|50|[1-9])$/.test(cursorStep))) {
    fail(400, 'Informe um cursor válido para a fila de etapas.', 'INVALID_ROUTE_EXECUTION_WORKLIST_CURSOR');
  }
  if ((sku !== undefined && (typeof sku !== 'string' || !skuPattern.test(sku)))
      || (orderId !== undefined && (typeof orderId !== 'string' || !uuid.test(orderId)))
      || (sequence !== undefined && (!Number.isInteger(sequence) || sequence < 1 || sequence > 50))
      || (status !== undefined && !worklistStatuses.has(status))
      || (lifecycleStatus !== undefined && !lifecycleStatuses.has(lifecycleStatus))
      || (readiness !== undefined && !readinessStatuses.has(readiness))
      || (timingStatus !== undefined && !timingStatuses.has(timingStatus))
      || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe filtros válidos. A sequência da etapa e o limite devem estar entre 1 e 50.', 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER');
  }
  const { rows: [{ steps, timingSummary, cursorFound }] } = await db.query(`
    WITH released AS (
      SELECT id, sku, released_at, routing_snapshot FROM erp_production_order
      WHERE company_id = $1 AND branch_id = $2 AND status = 'RELEASED' AND routing_snapshot IS NOT NULL
        AND ($3::text IS NULL OR sku = $3) AND ($4::uuid IS NULL OR id = $4)
    ), totals AS (
      SELECT event.order_id, event.step_sequence, sum(event.actual_minutes) AS minutes, count(*)::text AS entries
      FROM released JOIN erp_production_route_execution event ON event.order_id = released.id
      GROUP BY event.order_id, event.step_sequence
    ), frozen_steps AS (
      SELECT released.*, step.sequence, step.description, step."durationMinutes",
        lag(step.sequence) OVER (PARTITION BY released.id ORDER BY step.sequence) AS predecessor
      FROM released CROSS JOIN LATERAL jsonb_to_recordset(released.routing_snapshot->'steps')
        AS step(sequence int, description text, "durationMinutes" int)
    ), candidates AS (
      SELECT released.id AS "orderId", released.sku, released.released_at,
        (released.routing_snapshot->>'revision')::int AS "routingRevision",
        released.sequence AS "stepSequence", released.description, released."durationMinutes" AS "plannedMinutes",
        coalesce(totals.minutes, 0) AS "actualMinutes", coalesce(totals.entries, '0') AS "entryCount",
        CASE WHEN totals.entries IS NULL THEN 'NO_RECORDED_TIME' ELSE 'WITH_RECORDED_TIME' END AS status,
        CASE WHEN finished.order_id IS NOT NULL THEN 'FINISHED' WHEN started.order_id IS NOT NULL THEN 'IN_PROGRESS' ELSE 'NOT_STARTED' END AS "lifecycleStatus",
        (started.order_id IS NULL AND finished.order_id IS NULL
          AND (released.predecessor IS NULL OR previous.order_id IS NOT NULL)) AS "canStart",
        coalesce(previous.occurred_at, released.released_at) AS "readySince", started.occurred_at AS "startedAt",
        finished.occurred_at AS "finishedAt"
      FROM frozen_steps released
      LEFT JOIN totals ON totals.order_id = released.id AND totals.step_sequence = released.sequence
      LEFT JOIN erp_production_route_step_event started ON started.order_id = released.id AND started.step_sequence = released.sequence AND started.action = 'start'
      LEFT JOIN erp_production_route_step_event finished ON finished.order_id = released.id AND finished.step_sequence = released.sequence AND finished.action = 'finish'
      LEFT JOIN erp_production_route_step_event previous ON previous.order_id = released.id AND previous.step_sequence = released.predecessor AND previous.action = 'finish'
    ), classified AS (
      SELECT *, CASE
        WHEN status = 'NO_RECORDED_TIME' THEN 'NO_RECORDED_TIME'
        WHEN "actualMinutes" > "plannedMinutes" THEN 'OVER_PLAN'
        WHEN "lifecycleStatus" <> 'FINISHED' THEN 'UNFINISHED'
        WHEN "actualMinutes" = "plannedMinutes" THEN 'AT_PLAN'
        ELSE 'UNDER_PLAN' END AS "timingStatus",
        CASE WHEN $13::integer IS NOT NULL AND "canStart"
          THEN greatest(0, floor(extract(epoch FROM statement_timestamp() - "readySince") / 60)) END AS "readyMinutes",
        CASE WHEN $14::integer IS NOT NULL AND "lifecycleStatus" = 'IN_PROGRESS'
          THEN greatest(0, floor(extract(epoch FROM statement_timestamp() - "startedAt") / 60)) END AS "runningMinutes",
        CASE WHEN ($15::integer IS NOT NULL OR $16::integer IS NOT NULL OR $17::date IS NOT NULL OR $18::date IS NOT NULL)
          AND "finishedAt" >= "startedAt"
          THEN floor(extract(epoch FROM "finishedAt" - "startedAt") / 60) END AS "completedMinutes"
      FROM candidates WHERE ($5::int IS NULL OR "stepSequence" = $5)
        AND ($6::text IS NULL OR status = $6) AND ($7::text IS NULL OR "lifecycleStatus" = $7)
        AND ($9::boolean IS NULL OR ("lifecycleStatus" = 'NOT_STARTED' AND "canStart" = $9))
    ), selected AS (
      SELECT * FROM classified WHERE ($10::text IS NULL OR "timingStatus" = $10)
        AND ($13::integer IS NULL OR "readyMinutes" >= $13)
        AND ($14::integer IS NULL OR "runningMinutes" >= $14)
        AND ($15::integer IS NULL OR "completedMinutes" >= $15)
        AND ($16::integer IS NULL OR "completedMinutes" <= $16)
        AND ($17::date IS NULL OR "finishedAt" >= ($17::date::timestamp AT TIME ZONE 'UTC'))
        AND ($18::date IS NULL OR "finishedAt" < (($18::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), anchor AS (
      SELECT id, released_at FROM erp_production_order
      WHERE company_id = $1 AND branch_id = $2 AND id = $11::uuid AND released_at IS NOT NULL
    ), page AS (
      SELECT released_at, "orderId", sku, "routingRevision", "stepSequence", description, "plannedMinutes",
        "actualMinutes"::text AS "actualMinutes", "entryCount", status, "lifecycleStatus", "canStart", "timingStatus",
        "readySince", "readyMinutes"::text AS "readyMinutes",
        "startedAt", "runningMinutes"::text AS "runningMinutes", "finishedAt", "completedMinutes"::text AS "completedMinutes",
        CASE WHEN "timingStatus" IN ('OVER_PLAN', 'AT_PLAN', 'UNDER_PLAN')
          THEN ("actualMinutes" - "plannedMinutes")::text END AS "varianceMinutes"
      FROM selected
      WHERE $11::uuid IS NULL OR (released_at, "orderId", "stepSequence") >
        (SELECT released_at, id, $12::integer FROM anchor)
      ORDER BY released_at, "orderId", "stepSequence" LIMIT $8
    ), summary AS (
      SELECT "timingStatus", count(*)::text AS "stepCount", sum("plannedMinutes")::text AS "plannedMinutes",
        sum("actualMinutes")::text AS "actualMinutes",
        sum(greatest("actualMinutes" - "plannedMinutes", 0))::text AS "excessMinutes"
      FROM selected GROUP BY "timingStatus"
    )
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(page) - (ARRAY['released_at']
      || CASE WHEN $13::integer IS NULL THEN ARRAY['readySince', 'readyMinutes'] ELSE ARRAY[]::text[] END
      || CASE WHEN $14::integer IS NULL THEN ARRAY['runningMinutes'] ELSE ARRAY[]::text[] END
      || CASE WHEN $14 IS NULL AND $15 IS NULL AND $16 IS NULL AND $17 IS NULL AND $18 IS NULL
          THEN ARRAY['startedAt'] ELSE ARRAY[]::text[] END
      || CASE WHEN $15 IS NULL AND $16 IS NULL AND $17 IS NULL AND $18 IS NULL
          THEN ARRAY['finishedAt', 'completedMinutes'] ELSE ARRAY[]::text[] END)
      ORDER BY released_at, "orderId", "stepSequence") FROM page), '[]') AS steps,
      coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY "timingStatus") FROM summary), '[]') AS "timingSummary",
      ($11::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"`,
  [actor.companyId, actor.branchId, sku ?? null, orderId ?? null, sequence ?? null, status ?? null, lifecycleStatus ?? null, size + 1,
    readiness === undefined ? null : readiness === 'READY_TO_START', timingStatus ?? null, cursorOrder ?? null, cursorStep ?? null,
    minimumWait ?? null, minimumRun ?? null, minimumCompleted ?? null, maximumCompleted ?? null, finishedFrom ?? null, finishedTo ?? null]);
  if (!cursorFound) fail(400, 'Informe um cursor da filial consultada.', 'INVALID_ROUTE_EXECUTION_WORKLIST_CURSOR');
  const truncated = steps.length > size;
  const last = steps[size - 1];
  return {
    filters: { sku: sku ?? null, orderId: orderId?.toLowerCase() ?? null, stepSequence: sequence ?? null,
      status: status ?? null, lifecycleStatus: lifecycleStatus ?? null, limit: size,
      ...(readiness === undefined ? {} : { readiness }), ...(timingStatus === undefined ? {} : { timingStatus }),
      ...(minimumWait === undefined ? {} : { minReadyMinutes: minimumWait }),
      ...(minimumRun === undefined ? {} : { minRunningMinutes: minimumRun }),
      ...(minimumCompleted === undefined ? {} : { minCompletedMinutes: minimumCompleted }),
      ...(maximumCompleted === undefined ? {} : { maxCompletedMinutes: maximumCompleted }),
      ...(finishedFrom === undefined ? {} : { finishedFrom }), ...(finishedTo === undefined ? {} : { finishedTo }),
      ...(cursor === undefined ? {} : { cursor: `${cursorOrder.toLowerCase()}/${cursorStep}` }) },
    steps: steps.slice(0, size), truncated, timingSummary,
    ...(truncated || cursor !== undefined ? { nextCursor: truncated ? `${last.orderId}/${last.stepSequence}` : null } : {}),
  };
}

export async function listRouteExecutionWorklist(db, actor, selection) {
  const { filters, ...report } = await readRouteExecutionWorklist(db, actor, selection);
  return report;
}

export async function exportRouteExecutionWorklist(db, actor, selection) {
  const report = await readRouteExecutionWorklist(db, actor, selection);
  return { schemaVersion: 1, ...report };
}

export async function actOnRouteStep(client, actor, orderId, stepSequence, action, { reason } = {}) {
  const parameters = scope(actor, orderId, ['production_operator']);
  if (!Number.isInteger(stepSequence) || stepSequence < 1 || stepSequence > 50
      || !['start', 'finish'].includes(action) || !isText(reason, 400)) {
    fail(400, 'Informe uma etapa, uma ação e uma justificativa válidas.', 'INVALID_ROUTE_STEP_ACTION');
  }
  const { rows: [order] } = await client.query(
    `SELECT status, created_by, released_by, routing_snapshot FROM erp_production_order
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, parameters);
  if (!order) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  const orderBlocker = routeOrderBlocker(actor, order);
  if (orderBlocker === 'ROUTE_EXECUTION_ORDER_NOT_RELEASED') {
    fail(409, 'A ordem precisa estar liberada para registrar o ciclo da etapa.', orderBlocker);
  }
  if (orderBlocker === 'PRODUCTION_SEGREGATION') {
    fail(403, 'A etapa exige operador distinto do criador e de quem liberou a ordem.', orderBlocker);
  }
  const steps = order.routing_snapshot?.steps ?? [];
  const step = steps.find(candidate => candidate.sequence === stepSequence);
  if (!step) fail(409, 'A etapa precisa constar no roteiro congelado da ordem.', 'ROUTE_EXECUTION_STEP_UNAVAILABLE');
  const predecessor = predecessorSequence(steps, stepSequence);
  const { rows: events } = await client.query(
    `SELECT ${lifecycleColumns} FROM erp_production_route_step_event
     WHERE order_id = $1 AND step_sequence IN ($2, $3)`, [orderId, stepSequence, predecessor]);
  const blocker = routeStepBlocker(action, lifecycle(events, stepSequence).lifecycleStatus, predecessor, lifecycle(events, predecessor).lifecycleStatus);
  if (blocker === 'ROUTE_STEP_INVALID_TRANSITION') {
    fail(409, 'A ação não está disponível na situação atual da etapa.', blocker);
  }
  if (blocker === 'ROUTE_STEP_PREDECESSOR_PENDING') {
    fail(409, 'Encerre a etapa anterior antes de iniciar a próxima.', blocker);
  }
  const { rows: [event] } = await client.query(`
    INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason)
    VALUES ($1, $2, $3, $4, $5) RETURNING ${lifecycleColumns}`,
  [orderId, stepSequence, action, actor.id, reason.trim()]);
  return { ...step, ...lifecycle([...events, event], stepSequence) };
}

export async function recordRouteExecution(client, actor, orderId, { stepSequence, actualMinutes, reference, reason } = {}) {
  const parameters = scope(actor, orderId, ['production_operator']);
  if (!Number.isInteger(stepSequence) || stepSequence < 1 || stepSequence > 50 ||
      !Number.isInteger(actualMinutes) || actualMinutes < 1 || actualMinutes > 10080 ||
      !isText(reference, 100) || !isText(reason, 400)) {
    fail(400, 'Informe etapa, minutos inteiros entre 1 e 10080, referência e justificativa.', 'INVALID_ROUTE_EXECUTION');
  }
  const { rows: [order] } = await client.query(
    `SELECT status, created_by, released_by, routing_snapshot FROM erp_production_order
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, parameters,
  );
  if (!order) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  const blocker = routeOrderBlocker(actor, order);
  if (blocker === 'ROUTE_EXECUTION_ORDER_NOT_RELEASED') fail(409, 'A ordem precisa estar liberada para apontar tempos.', blocker);
  if (blocker === 'PRODUCTION_SEGREGATION') {
    fail(403, 'O apontamento exige operador distinto do criador e de quem liberou a ordem.', blocker);
  }
  if (!order.routing_snapshot?.steps.some(step => step.sequence === stepSequence)) {
    fail(409, 'A etapa precisa constar no roteiro congelado da ordem.', 'ROUTE_EXECUTION_STEP_UNAVAILABLE');
  }
  const { rows: [entry] } = await client.query(
    `INSERT INTO erp_production_route_execution (order_id, step_sequence, actual_minutes, reference, reason, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (order_id, lower(reference)) DO NOTHING RETURNING ${columns}`,
    [orderId, stepSequence, actualMinutes, reference.trim(), reason.trim(), actor.id],
  );
  if (!entry) fail(409, 'A referência já foi usada nesta ordem.', 'DUPLICATE_ROUTE_EXECUTION_REFERENCE');
  return { ...entry, recordedAt: entry.recordedAt.toISOString() };
}
