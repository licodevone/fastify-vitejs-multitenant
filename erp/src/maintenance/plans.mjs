import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { createWorkOrder } from './index.mjs';

const planner = 'maintenance_planner';
const technician = 'maintenance_technician';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const assetCodeFormat = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const todayLocal = '(clock_timestamp() AT TIME ZONE time_zone)::date';
const fields = `id, asset_code AS "assetCode", summary, interval_days AS "intervalDays",
  to_char(first_due_on, 'YYYY-MM-DD') AS "firstDueOn", to_char(next_due_on, 'YYYY-MM-DD') AS "nextDueOn",
  status, version, time_zone AS "timeZone", created_by AS "createdBy", created_at AS "createdAt",
  (status = 'ACTIVE' AND next_due_on <= ${todayLocal}) AS due`;
const pageSize = 100;

function allow(actor, write = false) {
  if (actor?.role !== planner && (write || actor?.role !== technician)) {
    fail(403, 'Perfil sem acesso a esta operação de manutenção preventiva.', 'MAINTENANCE_ACCESS_DENIED');
  }
}

function checkPlanId(id) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(404, 'Plano de manutenção não encontrado.', 'MAINTENANCE_PLAN_NOT_FOUND');
}

function scoped(actor, id) {
  return [actor.companyId, actor.branchId, id];
}

function boundedText(value, name) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > 400 || normalized.includes('\0')) {
    fail(400, `Informe ${name} com até 400 caracteres.`, 'INVALID_MAINTENANCE_PLAN');
  }
  return normalized;
}

async function writeEvent(client, actor, plan, action, reason, dueOn, orderId = null) {
  await client.query(
    `INSERT INTO erp_maintenance_plan_event (company_id, branch_id, plan_id, version, action, actor_id, reason, due_on, order_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [...scoped(actor, plan.id), plan.version, action, actor.id, reason, dueOn, orderId],
  );
}

async function readMaintenancePlans(db, actor, { cursor = null, status, assetCode, dueFrom, dueTo } = {}) {
  allow(actor);
  if (cursor !== null && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) fail(400, 'Cursor inválido.', 'INVALID_CURSOR');
  if (status !== undefined && !['ACTIVE', 'PAUSED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar os planos preventivos.', 'INVALID_MAINTENANCE_PLAN_STATUS');
  }
  const asset = assetCode === undefined ? undefined : boundedText(assetCode, 'o código do ativo').toUpperCase();
  if (asset !== undefined && !assetCodeFormat.test(asset)) fail(400, 'Informe um código de ativo válido.', 'INVALID_MAINTENANCE_PLAN_ASSET');
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo))
      || (dueFrom && dueTo && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo válido para o próximo vencimento.', 'INVALID_MAINTENANCE_PLAN_DUE_RANGE');
  }
  const { rows } = await db.query(
    `SELECT ${fields} FROM erp_maintenance_plan
     WHERE company_id = $1 AND branch_id = $2 AND ($3::uuid IS NULL OR id > $3)
       AND ($4::text IS NULL OR status = $4)
       AND ($6::text IS NULL OR asset_code = $6)
       AND ($7::date IS NULL OR next_due_on >= $7) AND ($8::date IS NULL OR next_due_on <= $8)
     ORDER BY id LIMIT $5`, [...scoped(actor, cursor), status ?? null, pageSize + 1, asset ?? null, dueFrom ?? null, dueTo ?? null],
  );
  const plans = rows.slice(0, pageSize);
  const filters = { cursor, ...Object.fromEntries(Object.entries({ status, assetCode: asset, dueFrom, dueTo }).filter(([, value]) => value !== undefined)) };
  return { filters, page: { plans, nextCursor: rows.length > pageSize ? plans.at(-1).id : null } };
}

export async function listMaintenancePlans(db, actor, selection) {
  return (await readMaintenancePlans(db, actor, selection)).page;
}

export async function exportMaintenancePlans(db, actor, selection) {
  const { filters, page } = await readMaintenancePlans(db, actor, selection);
  return { schemaVersion: 1, filters, ...page };
}

async function readMaintenancePlanDeadlines(db, actor, {
  days = 30, assetCode, deadlineStatus, orderStatus, minOverdueDays, limit, cursor,
} = {}) {
  allow(actor);
  const window = typeof days === 'string' && /^[0-9]{1,2}$/.test(days) ? Number(days) : days;
  if (!Number.isInteger(window) || window < 1 || window > 90) {
    fail(400, 'Informe uma janela de 1 a 90 dias.', 'INVALID_MAINTENANCE_DEADLINE_WINDOW');
  }
  const asset = assetCode === undefined ? undefined : boundedText(assetCode, 'o código do ativo').toUpperCase();
  if (asset !== undefined && !assetCodeFormat.test(asset)) fail(400, 'Informe um código de ativo válido.', 'INVALID_MAINTENANCE_PLAN_ASSET');
  if ((deadlineStatus !== undefined && !['OVERDUE', 'DUE_TODAY', 'UPCOMING'].includes(deadlineStatus))
      || (orderStatus !== undefined && !['TO_GENERATE', 'REQUESTED', 'IN_PROGRESS'].includes(orderStatus))) {
    fail(400, 'Informe uma situação de prazo ou de ordem válida.', 'INVALID_MAINTENANCE_DEADLINE_STATUS');
  }
  const minimumOverdue = typeof minOverdueDays === 'string' && /^[1-9][0-9]{0,4}$/.test(minOverdueDays)
    ? Number(minOverdueDays) : minOverdueDays;
  if (minimumOverdue !== undefined && (!Number.isInteger(minimumOverdue) || minimumOverdue < 1 || minimumOverdue > 36500)) {
    fail(400, 'Informe um atraso mínimo de 1 a 36500 dias corridos.', 'INVALID_MAINTENANCE_DEADLINE_OVERDUE_DAYS');
  }
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 ocorrências.', 'INVALID_MAINTENANCE_DEADLINE_LIMIT');
  }
  const parts = typeof cursor === 'string' && cursor.length <= 84 ? cursor.split('/') : [];
  const [dueAfter, planAfter, orderAfter] = parts;
  if (cursor !== undefined && (parts.length !== 3 || !isBusinessDate(dueAfter)
    || planAfter.length !== 36 || !uuid.test(planAfter)
    || (orderAfter !== 'none' && (orderAfter.length !== 36 || !uuid.test(orderAfter))))) {
    fail(400, 'Informe um cursor válido da fila preventiva.', 'INVALID_MAINTENANCE_DEADLINE_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows: [result] } = await db.query(
    `WITH scoped_plans AS (
       SELECT plan.id, plan.company_id, plan.branch_id, plan.asset_code, asset.name AS asset_name, plan.summary,
              plan.status, plan.version, plan.time_zone, plan.next_due_on, plan.interval_days,
              (statement_timestamp() AT TIME ZONE plan.time_zone)::date AS local_date
       FROM erp_maintenance_plan plan JOIN erp_maintenance_asset asset
         ON asset.company_id = plan.company_id AND asset.branch_id = plan.branch_id AND asset.code = plan.asset_code
       WHERE plan.company_id = $1 AND plan.branch_id = $2 AND ($5::text IS NULL OR plan.asset_code = $5)
     ), occurrences AS (
       SELECT plan.*, plan.next_due_on AS due_on, NULL::uuid AS order_id, NULL::text AS order_status
       FROM scoped_plans plan WHERE plan.status = 'ACTIVE' AND plan.next_due_on <= plan.local_date + $3::int
       UNION ALL
       SELECT plan.*, event.due_on, work_order.id, work_order.status
       FROM scoped_plans plan JOIN erp_maintenance_plan_event event
         ON event.company_id = plan.company_id AND event.branch_id = plan.branch_id AND event.plan_id = plan.id
       JOIN erp_maintenance_order work_order
         ON work_order.company_id = event.company_id AND work_order.branch_id = event.branch_id AND work_order.id = event.order_id
       WHERE event.action = 'generate' AND work_order.status IN ('REQUESTED', 'IN_PROGRESS')
         AND event.due_on <= plan.local_date + $3::int
     ), classified AS (
       SELECT *, CASE WHEN due_on < local_date THEN 'OVERDUE'
         WHEN due_on = local_date THEN 'DUE_TODAY' ELSE 'UPCOMING' END AS deadline_status
       FROM occurrences
     ), filtered AS (
       SELECT id AS "planId", asset_code AS "assetCode", asset_name AS "assetName", summary,
              to_char(due_on, 'YYYY-MM-DD') AS "dueOn", to_char(local_date, 'YYYY-MM-DD') AS "localDate",
              time_zone AS "timeZone", due_on - local_date AS "daysUntilDue",
              deadline_status AS "deadlineStatus",
              version AS "planVersion", order_id AS "orderId", order_status AS "orderStatus",
              CASE WHEN order_id IS NULL AND due_on <= local_date
                THEN 1 + (local_date - due_on) / interval_days ELSE 0 END AS "dueToGenerate",
              CASE WHEN order_id IS NULL
                THEN 1 + (local_date + $3::int - due_on) / interval_days ELSE 0 END AS "toGenerateThrough"
       FROM classified
       WHERE ($6::text IS NULL OR deadline_status = $6)
         AND ($7::text IS NULL OR coalesce(order_status, 'TO_GENERATE') = $7)
         AND ($12::int IS NULL OR local_date - due_on >= $12)
     ), page AS (
       SELECT * FROM filtered
       WHERE $8::text IS NULL OR ("dueOn", "planId", coalesce("orderId"::text, '~') COLLATE "C")
         > ($8, $9::uuid, $10::text COLLATE "C")
       ORDER BY CASE WHEN $11::boolean THEN 0 ELSE "daysUntilDue" END, "dueOn", "planId", "orderId" LIMIT $4
     )
     SELECT jsonb_build_object(
       'rows', count(*)::text,
       'dueToGenerate', coalesce(sum("dueToGenerate"), 0)::text,
       'toGenerateThrough', coalesce(sum("toGenerateThrough"), 0)::text,
       'requestedOrders', count(*) FILTER (WHERE "orderStatus" = 'REQUESTED')::text,
       'inProgressOrders', count(*) FILTER (WHERE "orderStatus" = 'IN_PROGRESS')::text
     ) AS totals,
       coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY CASE WHEN $11::boolean THEN 0 ELSE "daysUntilDue" END,
         "dueOn", "planId", "orderId") FROM page), '[]') AS deadlines
     FROM filtered`,
    [actor.companyId, actor.branchId, window, size + 1, asset ?? null, deadlineStatus ?? null, orderStatus ?? null,
      dueAfter ?? null, planAfter ?? null, orderAfter === 'none' ? '~' : orderAfter?.toLowerCase() ?? null, paged, minimumOverdue ?? null],
  );
  const filters = Object.fromEntries(Object.entries({ assetCode: asset, deadlineStatus, orderStatus,
    minOverdueDays: minimumOverdue, cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size })
    .filter(([, value]) => value !== undefined));
  const deadlines = result.deadlines.slice(0, size);
  const truncated = result.deadlines.length > size;
  const last = deadlines.at(-1);
  return { filters, report: { days: window, deadlines, truncated, totals: result.totals,
    ...(paged ? { nextCursor: truncated ? `${last.dueOn}/${last.planId}/${last.orderId ?? 'none'}` : null } : {}) } };
}

export async function listMaintenancePlanDeadlines(db, actor, selection) {
  return (await readMaintenancePlanDeadlines(db, actor, selection)).report;
}

export async function exportMaintenancePlanDeadlines(db, actor, selection) {
  const { filters, report } = await readMaintenancePlanDeadlines(db, actor, selection);
  return { schemaVersion: 1, ...report, ...(Object.keys(filters).length ? { filters } : {}) };
}

export async function getMaintenancePlanCoverage(db, actor, { status, limit = pageSize, cursor, dueOnly, dueWithinDays } = {}) {
  allow(actor);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((status !== undefined && !['ACTIVE_PLAN', 'PAUSED_ONLY', 'NO_PLAN'].includes(status))
      || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe uma situação de cobertura e um limite de 1 a 100 válidos.', 'INVALID_MAINTENANCE_COVERAGE_FILTER');
  }
  if (dueOnly !== undefined && dueOnly !== '1') fail(400, 'Use dueOnly=1 para consultar ativos com ordem a gerar.', 'INVALID_MAINTENANCE_COVERAGE_FILTER');
  const horizon = typeof dueWithinDays === 'string' && /^(0|[1-9]\d{0,2})$/.test(dueWithinDays) ? Number(dueWithinDays) : dueWithinDays;
  if (horizon !== undefined && (!Number.isInteger(horizon) || horizon < 0 || horizon > 365)) {
    fail(400, 'Informe um horizonte de 0 a 365 dias.', 'INVALID_MAINTENANCE_COVERAGE_HORIZON');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.trim() !== cursor || !assetCodeFormat.test(cursor))) {
    fail(400, 'Informe um código de ativo válido para avançar.', 'INVALID_MAINTENANCE_COVERAGE_CURSOR');
  }
  const { rows: [report] } = await db.query(`
    WITH scoped_plans AS (
      SELECT asset_code,
             count(*) FILTER (WHERE status = 'ACTIVE') AS active,
             count(*) FILTER (WHERE status = 'PAUSED') AS paused,
             min(next_due_on) FILTER (WHERE status = 'ACTIVE') AS next_due_on,
             bool_or(status = 'ACTIVE' AND next_due_on <= (statement_timestamp() AT TIME ZONE time_zone)::date) AS due,
             count(*) FILTER (WHERE status = 'ACTIVE' AND
               next_due_on <= (statement_timestamp() AT TIME ZONE time_zone)::date + $7::integer) AS horizon_plans
      FROM erp_maintenance_plan WHERE company_id = $1 AND branch_id = $2 GROUP BY asset_code
    ), coverage AS (
      SELECT asset.code AS "assetCode", asset.name AS "assetName",
             CASE WHEN plan.active > 0 THEN 'ACTIVE_PLAN' WHEN plan.paused > 0 THEN 'PAUSED_ONLY' ELSE 'NO_PLAN' END AS status,
             coalesce(plan.active, 0)::text AS "activePlans", coalesce(plan.paused, 0)::text AS "pausedPlans",
             to_char(plan.next_due_on, 'YYYY-MM-DD') AS "nextDueOn", coalesce(plan.due, false) AS "hasDueActivePlan",
             coalesce(plan.horizon_plans, 0)::text AS "horizonPlanCount"
      FROM erp_maintenance_asset asset LEFT JOIN scoped_plans plan ON plan.asset_code = asset.code
      WHERE asset.company_id = $1 AND asset.branch_id = $2
    ), eligible AS (
      SELECT * FROM coverage WHERE ($3::text IS NULL OR status = $3) AND (NOT $6::boolean OR "hasDueActivePlan")
        AND ($7::integer IS NULL OR "horizonPlanCount" <> '0')
    ), page AS (
      SELECT * FROM eligible WHERE $5::text IS NULL OR "assetCode" COLLATE "C" > $5
      ORDER BY "assetCode" COLLATE "C" LIMIT $4
    )
    SELECT (SELECT jsonb_build_object(
      'total', count(*)::text,
      'activePlan', count(*) FILTER (WHERE status = 'ACTIVE_PLAN')::text,
      'pausedOnly', count(*) FILTER (WHERE status = 'PAUSED_ONLY')::text,
      'noPlan', count(*) FILTER (WHERE status = 'NO_PLAN')::text) FROM coverage) AS summary,
      (SELECT count(*)::text FROM eligible) AS "filteredCount",
      coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY "assetCode" COLLATE "C") FROM page), '[]'::jsonb) AS assets`,
    [actor.companyId, actor.branchId, status ?? null, size + 1, cursor ?? null, dueOnly === '1', horizon ?? null],
  );
  const assets = report.assets.slice(0, size).map(({ horizonPlanCount, ...asset }) =>
    ({ ...asset, ...(horizon === undefined ? {} : { horizonPlanCount }) }));
  const truncated = report.assets.length > size;
  return { summary: report.summary, filteredCount: report.filteredCount, assets, truncated,
    ...(horizon === undefined ? {} : { dueWithinDays: horizon }),
    ...(truncated ? { nextCursor: assets.at(-1).assetCode } : {}) };
}

export async function exportMaintenancePlanCoverage(db, actor, { status, limit = pageSize, cursor, dueOnly, dueWithinDays } = {}) {
  const report = await getMaintenancePlanCoverage(db, actor, { status, limit, cursor, dueOnly, dueWithinDays });
  return { schemaVersion: 1, ...report, filters: { status: status ?? null, limit: Number(limit),
    ...(cursor !== undefined ? { cursor } : {}), ...(dueOnly !== undefined ? { dueOnly } : {}),
    ...(report.dueWithinDays === undefined ? {} : { dueWithinDays: report.dueWithinDays }) } };
}

export async function getMaintenancePlan(db, actor, id) {
  allow(actor);
  checkPlanId(id);
  const { rows: [plan] } = await db.query(
    `SELECT ${fields}, (
       SELECT coalesce(jsonb_agg(to_jsonb(event) ORDER BY event.version DESC), '[]')
       FROM (
         SELECT version, action, actor_id AS "actorId", reason, to_char(due_on, 'YYYY-MM-DD') AS "dueOn",
                order_id AS "orderId", occurred_at AS "occurredAt"
         FROM erp_maintenance_plan_event WHERE company_id = plan.company_id AND branch_id = plan.branch_id AND plan_id = plan.id
         ORDER BY version DESC LIMIT 100
       ) event
     ) AS history FROM erp_maintenance_plan plan WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    scoped(actor, id),
  );
  if (!plan) fail(404, 'Plano de manutenção não encontrado.', 'MAINTENANCE_PLAN_NOT_FOUND');
  return { ...plan, historyTruncated: plan.version > plan.history.length };
}

export async function exportMaintenancePlan(db, actor, id) {
  return { schemaVersion: 1, plan: await getMaintenancePlan(db, actor, id) };
}

export async function createMaintenancePlan(client, actor, input) {
  allow(actor, true);
  const { firstDueOn, intervalDays } = input;
  const assetCode = typeof input.assetCode === 'string' ? input.assetCode.trim() : '';
  const summary = boundedText(input.summary, 'o resumo da manutenção');
  if (!assetCodeFormat.test(assetCode) || !isBusinessDate(firstDueOn) || firstDueOn < '1000-01-01'
    || !Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 3650) {
    fail(400, 'Informe ativo, primeira data e intervalo inteiro de 1 a 3650 dias.', 'INVALID_MAINTENANCE_PLAN');
  }
  const { rows: [plan] } = await client.query(
    `INSERT INTO erp_maintenance_plan
       (company_id, branch_id, id, asset_code, summary, interval_days, time_zone, first_due_on, next_due_on, created_by)
     SELECT asset.company_id, asset.branch_id, $3, asset.code, $5, $6,
            CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
                 ELSE COALESCE(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                                                    THEN 'America/Sao_Paulo' ELSE 'UTC' END) END, $7, $7, $8
     FROM erp_maintenance_asset asset
     JOIN erp_branch branch ON branch.company_id = asset.company_id AND branch.id = asset.branch_id
     LEFT JOIN erp_accounting_policy policy ON policy.company_id = asset.company_id
     WHERE asset.company_id = $1 AND asset.branch_id = $2 AND asset.code = $4 RETURNING ${fields}`,
    [...scoped(actor, randomUUID()), assetCode, summary, intervalDays, firstDueOn, actor.id],
  );
  if (!plan) fail(404, 'Ativo não encontrado na filial.', 'MAINTENANCE_ASSET_NOT_FOUND');
  await writeEvent(client, actor, plan, 'create', null, plan.firstDueOn);
  return plan;
}

export async function applyMaintenancePlanAction(client, actor, id, action, input) {
  allow(actor, true);
  checkPlanId(id);
  if (!['generate', 'pause', 'resume'].includes(action)) fail(404, 'Ação do plano não encontrada.', 'INVALID_MAINTENANCE_PLAN_ACTION');
  const { version } = input;
  const reason = boundedText(input.reason, 'a justificativa');
  if (!Number.isSafeInteger(version) || version < 1) fail(400, 'Informe a versão do plano.', 'INVALID_MAINTENANCE_PLAN');
  const scope = scoped(actor, id);
  const { rows: [current] } = await client.query(
    `SELECT ${fields}, next_due_on + interval_days <= DATE '9999-12-31' AS "canAdvance",
            (next_due_on::timestamp AT TIME ZONE time_zone) AS "scheduledAt"
     FROM erp_maintenance_plan WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, scope,
  );
  if (!current) fail(404, 'Plano de manutenção não encontrado.', 'MAINTENANCE_PLAN_NOT_FOUND');
  if (current.version !== version) fail(409, 'A versão do plano mudou. Atualize a consulta.', 'MAINTENANCE_PLAN_VERSION_CONFLICT');
  if (current.status !== (action === 'resume' ? 'PAUSED' : 'ACTIVE')) {
    fail(409, 'A situação atual do plano não permite esta ação.', 'MAINTENANCE_PLAN_INVALID_STATE');
  }

  let workOrder = null;
  const generate = action === 'generate';
  if (generate) {
    if (!current.due) fail(409, 'A próxima ocorrência ainda não está vencida.', 'MAINTENANCE_PLAN_NOT_DUE');
    if (!current.canAdvance) fail(409, 'O próximo vencimento excede a data máxima suportada.', 'MAINTENANCE_PLAN_DATE_LIMIT');
    workOrder = await createWorkOrder(client, actor, {
      assetCode: current.assetCode, summary: current.summary, type: 'preventive', dueAt: current.scheduledAt.toISOString(),
    });
  }
  const { rows: [plan] } = await client.query(
    `UPDATE erp_maintenance_plan SET version = version + 1, status = $4,
       next_due_on = CASE WHEN $5 THEN next_due_on + interval_days ELSE next_due_on END
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${fields}`,
    [...scope, action === 'pause' ? 'PAUSED' : 'ACTIVE', generate],
  );
  await writeEvent(client, actor, plan, action, reason, current.nextDueOn, workOrder?.id);
  return { plan, workOrder };
}
