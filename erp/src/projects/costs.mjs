import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const month = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const maxRate = BigInt(Number.MAX_SAFE_INTEGER);
const sourceLimit = 10000;
const pageSize = 100;
const columns = `id, project_id AS "projectId", to_char(period, 'YYYY-MM') AS period, currency,
  hourly_rate_minor::text AS "hourlyRateMinor", cardinality(entry_ids)::text AS "entryCount",
  approved_minutes::text AS "approvedMinutes", cost_minor::text AS "costMinor", reason, status,
  created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function scope(actor, projectId, roles = ['project_manager', 'controller']) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à apuração de custo do projeto.', 'PROJECT_LABOR_COST_ACCESS_DENIED');
  }
  if (typeof projectId !== 'string' || !uuid.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, projectId];
}

function explanation(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400 || value.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'PROJECT_LABOR_COST_INVALID_INPUT');
  }
  return value.trim();
}

function exactRate(value) {
  const raw = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,15}$/.test(raw) || BigInt(raw) > maxRate) {
    fail(400, 'Informe um custo por hora inteiro e positivo em unidades monetárias mínimas.', 'PROJECT_LABOR_COST_INVALID_RATE');
  }
  return BigInt(raw);
}

function periodStart(period) {
  if (typeof period !== 'string' || !month.test(period)) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'PROJECT_LABOR_COST_INVALID_PERIOD');
  }
  return `${period}-01`;
}

async function getProject(db, keys) {
  const { rows: [project] } = await db.query('SELECT currency FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3', keys);
  if (!project) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return project;
}

export async function listProjectLaborCosts(db, actor, projectId, { status, period, periodFrom, periodTo, cursor, asOf } = {}) {
  const keys = scope(actor, projectId);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'PROJECT_LABOR_COST_INVALID_CUTOFF');
  }
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para a apuração de custo do projeto.', 'PROJECT_LABOR_COST_INVALID_STATUS');
  }
  const date = period === undefined ? null : periodStart(period);
  const start = periodFrom === undefined ? null : periodStart(periodFrom);
  const end = periodTo === undefined ? null : periodStart(periodTo);
  const range = start !== null || end !== null;
  if ((date !== null && range) || (start !== null && end !== null && start > end)) {
    fail(400, 'Informe uma competência exata ou os limites do intervalo em ordem crescente.', 'PROJECT_LABOR_COST_INVALID_PERIOD_RANGE');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as apurações.', 'PROJECT_LABOR_COST_INVALID_CURSOR');
  }
  await getProject(db, keys);
  const summarized = range || asOf !== undefined;
  const { rows } = await db.query(`WITH boundary AS (
    SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff
  ), scoped AS NOT MATERIALIZED (
    SELECT id, project_id, period, currency, hourly_rate_minor, entry_ids, approved_minutes, cost_minor, reason, created_by, created_at,
      CASE WHEN reviewed_at >= cutoff THEN 'PENDING' ELSE status END AS status,
      CASE WHEN cutoff IS NULL OR reviewed_at < cutoff THEN reviewed_by END AS reviewed_by,
      CASE WHEN cutoff IS NULL OR reviewed_at < cutoff THEN reviewed_at END AS reviewed_at,
      CASE WHEN cutoff IS NULL OR reviewed_at < cutoff THEN review_reason END AS review_reason
    FROM erp_project_labor_cost CROSS JOIN boundary
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3
      AND (cutoff IS NULL OR created_at < cutoff)
  ), anchor AS (
    SELECT period, created_at, id FROM scoped WHERE id = $6::uuid
  ), filtered AS NOT MATERIALIZED (
    SELECT * FROM scoped AS cost WHERE ($4::text IS NULL OR status = $4)
      AND ($5::date IS NULL OR cost.period = $5)
      AND ($8::date IS NULL OR cost.period >= $8)
      AND ($9::date IS NULL OR cost.period <= $9)
  ), totals AS (
    SELECT currency, status, count(*)::text AS count, sum(approved_minutes)::text AS "approvedMinutes",
      sum(cost_minor)::text AS "costMinor"
    FROM filtered WHERE $10::boolean GROUP BY currency, status
  )
  SELECT EXISTS (SELECT 1 FROM anchor) AS "anchorExists", page.*,
    (SELECT coalesce(jsonb_agg(to_jsonb(totals) ORDER BY currency, status), '[]') FROM totals) AS summary
  FROM (SELECT 1) AS scope
  LEFT JOIN LATERAL (
    SELECT ${columns} FROM filtered AS cost
    WHERE $6::uuid IS NULL OR (cost.period, cost.created_at, cost.id) < (SELECT period, created_at, id FROM anchor)
    ORDER BY cost.period DESC, cost.created_at DESC, cost.id DESC LIMIT $7
  ) AS page ON TRUE ORDER BY page.period DESC, page."createdAt" DESC, page.id DESC`,
  [...keys, status ?? null, date, cursor ?? null, pageSize + 1, start, end, summarized, asOf ?? null]);
  if (cursor !== undefined && !rows[0].anchorExists) {
    fail(400, 'Informe um cursor válido para as apurações.', 'PROJECT_LABOR_COST_INVALID_CURSOR');
  }
  const costs = rows.filter(row => row.id !== null).slice(0, pageSize).map(({ anchorExists, summary, ...cost }) => cost);
  const truncated = rows.length > pageSize;
  return { costs, truncated, ...(summarized ? { summary: rows[0].summary } : {}),
    ...(truncated || cursor !== undefined ? { nextCursor: truncated ? costs.at(-1).id : null } : {}) };
}

export async function exportProjectLaborCosts(db, actor, projectId, { status, period, periodFrom, periodTo, cursor, asOf } = {}) {
  const report = await listProjectLaborCosts(db, actor, projectId, { status, period, periodFrom, periodTo, cursor, asOf });
  const filters = { status: status ?? null };
  if (period !== undefined) filters.period = period;
  if (periodFrom !== undefined) filters.periodFrom = periodFrom;
  if (periodTo !== undefined) filters.periodTo = periodTo;
  if (asOf !== undefined) filters.asOf = asOf;
  if (cursor !== undefined) filters.cursor = cursor.toLowerCase();
  return { schemaVersion: 1, projectId: projectId.toLowerCase(), filters, ...report };
}

export async function createProjectLaborCost(client, actor, projectId, { period, hourlyRateMinor, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  const date = periodStart(period);
  const rate = exactRate(hourlyRateMinor);
  const justification = explanation(reason);
  const { currency } = await getProject(client, keys);
  const { rows: entries } = await client.query(`SELECT id, minutes FROM erp_project_time
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND status = 'APPROVED'
      AND work_date >= $4::date AND work_date < $4::date + interval '1 month'
    ORDER BY work_date, id LIMIT $5`, [...keys, date, sourceLimit + 1]);
  if (!entries.length) fail(409, 'Nenhum apontamento aprovado para o projeto nesta competência.', 'PROJECT_LABOR_COST_NO_APPROVED_TIME');
  if (entries.length > sourceLimit) fail(409, 'A competência excede o limite de 10.000 apontamentos para apuração.', 'PROJECT_LABOR_COST_TOO_MANY_ENTRIES');
  const minutes = entries.reduce((total, entry) => total + BigInt(entry.minutes), 0n);
  const cost = (minutes * rate + 30n) / 60n;
  const { rows: [record] } = await client.query(`INSERT INTO erp_project_labor_cost
    (id, company_id, branch_id, project_id, period, currency, hourly_rate_minor, entry_ids, approved_minutes, cost_minor, reason, created_by)
    VALUES ($4,$1,$2,$3,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (project_id, period) WHERE status <> 'REJECTED' DO NOTHING
    RETURNING ${columns}`, [...keys, randomUUID(), date, currency, rate.toString(), entries.map(entry => entry.id), minutes.toString(), cost.toString(), justification, actor.id]);
  if (!record) fail(409, 'Já existe uma apuração pendente ou aprovada para esta competência.', 'PROJECT_LABOR_COST_CONFLICT');
  return record;
}

export async function reviewProjectLaborCost(client, actor, projectId, costId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (typeof costId !== 'string' || !uuid.test(costId)) fail(404, 'Apuração não encontrada nesta filial.', 'PROJECT_LABOR_COST_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'PROJECT_LABOR_COST_INVALID_DECISION');
  const justification = explanation(reason);
  const { rows: [record] } = await client.query(`SELECT ${columns} FROM erp_project_labor_cost
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4 FOR UPDATE`, [...keys, costId]);
  if (!record) fail(404, 'Apuração não encontrada nesta filial.', 'PROJECT_LABOR_COST_NOT_FOUND');
  if (record.createdBy === actor.id) fail(403, 'A revisão exige pessoa distinta de quem solicitou.', 'PROJECT_LABOR_COST_SEGREGATION');
  if (record.status !== 'PENDING') fail(409, 'A apuração já recebeu uma decisão.', 'PROJECT_LABOR_COST_ALREADY_REVIEWED');
  const { rows: [reviewed] } = await client.query(`UPDATE erp_project_labor_cost
    SET status = $5, reviewed_by = $6, reviewed_at = clock_timestamp(), review_reason = $7
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4
    RETURNING ${columns}`, [...keys, costId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification]);
  return reviewed;
}
