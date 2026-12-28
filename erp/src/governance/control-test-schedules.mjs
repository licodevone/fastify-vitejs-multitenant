import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { exportControlCheckDossier } from './control-effectiveness.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const periodPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const codePattern = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const readers = ['risk_owner', 'risk_reviewer', 'controller'];
const pageSize = 100;
const scheduleStatuses = ['PENDING', 'APPROVED', 'REJECTED'];
const overdueStatuses = ['AWAITING_TEST', 'IN_REVIEW', 'REWORK'];
const fulfillmentStatuses = ['NOT_ACTIVE', ...overdueStatuses, 'TEST_REVIEWED'];
const scheduleProjection = (cutoff = 'NULL::timestamptz') => `SELECT schedule.id, schedule.risk_id AS "riskId",
    CASE WHEN bounds.until IS NULL THEN risk.title ELSE state.snapshot->>'title' END AS "riskTitle",
    CASE WHEN bounds.until IS NULL THEN risk.owner_id ELSE state.snapshot->>'ownerId' END AS "ownerId",
    CASE WHEN bounds.until IS NULL THEN risk.reviewer_id ELSE state.snapshot->>'reviewerId' END AS "reviewerId",
    schedule.control_code AS "controlCode", to_char(schedule.period, 'YYYY-MM') AS period,
    schedule.evidence_reference AS "evidenceReference", schedule.reason, lifecycle.status, schedule.created_by AS "createdBy",
    schedule.created_at AS "createdAt", CASE WHEN lifecycle.review_visible THEN schedule.reviewed_by END AS "reviewedBy",
    CASE WHEN lifecycle.review_visible THEN schedule.reviewed_at END AS "reviewedAt",
    CASE WHEN lifecycle.review_visible THEN schedule.review_note END AS "reviewNote", check_row.id AS "checkId", check_row.status AS "checkStatus",
    CASE WHEN lifecycle.status <> 'APPROVED' THEN 'NOT_ACTIVE' WHEN check_row.id IS NULL THEN 'AWAITING_TEST'
         WHEN check_row.status = 'PENDING' THEN 'IN_REVIEW' WHEN check_row.status = 'CHANGES_REQUESTED' THEN 'REWORK'
         ELSE 'TEST_REVIEWED' END AS fulfillment
  FROM erp_control_test_schedule schedule JOIN erp_risk_register risk ON risk.company_id = schedule.company_id
    AND risk.branch_id = schedule.branch_id AND risk.id = schedule.risk_id
  CROSS JOIN (SELECT ${cutoff} AS until) bounds
  CROSS JOIN LATERAL (SELECT CASE WHEN schedule.reviewed_at >= bounds.until THEN 'PENDING' ELSE schedule.status END AS status,
    (bounds.until IS NULL OR schedule.reviewed_at < bounds.until) AS review_visible) lifecycle
  LEFT JOIN LATERAL (
    SELECT event.after_snapshot AS snapshot FROM erp_risk_event event
    WHERE bounds.until IS NOT NULL AND event.company_id = risk.company_id AND event.branch_id = risk.branch_id
      AND event.risk_id = risk.id AND event.occurred_at < bounds.until
    ORDER BY event.version DESC LIMIT 1
  ) state ON true
  LEFT JOIN LATERAL (
    SELECT item.id, CASE review.decision WHEN 'approve' THEN 'APPROVED' WHEN 'changes_requested' THEN 'CHANGES_REQUESTED' ELSE 'PENDING' END AS status
    FROM erp_control_check item LEFT JOIN erp_control_check_review review ON review.check_id = item.id
      AND (bounds.until IS NULL OR review.reviewed_at < bounds.until)
    WHERE item.company_id = schedule.company_id AND item.branch_id = schedule.branch_id AND item.risk_id = schedule.risk_id
      AND item.control_code = schedule.control_code AND item.period = schedule.period
      AND (bounds.until IS NULL OR item.created_at < bounds.until)
    ORDER BY item.revision DESC LIMIT 1
  ) check_row ON lifecycle.status = 'APPROVED'
  WHERE schedule.company_id = $1 AND schedule.branch_id = $2
    AND (bounds.until IS NULL OR (schedule.created_at < bounds.until AND state.snapshot IS NOT NULL))`;
const projection = scheduleProjection();

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à programação de testes.', 'CONTROL_TEST_SCHEDULE_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function riskScope(actor, riskId, role) {
  const keys = scope(actor, [role]);
  if (typeof riskId !== 'string' || !uuid.test(riskId)) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  return [...keys, riskId];
}

function periodDate(period) {
  if (typeof period !== 'string' || period.length !== 7 || !periodPattern.test(period)) fail(400, 'Informe a competência no formato AAAA-MM.', 'CONTROL_TEST_SCHEDULE_INVALID_PERIOD');
  return `${period}-01`;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'CONTROL_TEST_SCHEDULE_INVALID_INPUT');
  }
  return value.trim();
}

async function findSchedule(db, keys, id) {
  const { rows: [schedule] } = await db.query(`${projection} AND schedule.risk_id = $3 AND schedule.id = $4`, [...keys, id]);
  if (!schedule) fail(404, 'Programação de teste não encontrada.', 'CONTROL_TEST_SCHEDULE_NOT_FOUND');
  return schedule;
}

export async function exportControlTestScheduleDossier(db, actor, riskId, scheduleId) {
  const keys = scope(actor);
  if (typeof riskId !== 'string' || riskId.length !== 36 || !uuid.test(riskId)
    || typeof scheduleId !== 'string' || scheduleId.length !== 36 || !uuid.test(scheduleId)) {
    fail(404, 'Programação de teste não encontrada.', 'CONTROL_TEST_SCHEDULE_NOT_FOUND');
  }
  keys.push(riskId);
  const schedule = await findSchedule(db, keys, scheduleId);
  const { rows: [recurrence] } = await db.query(`SELECT rule.id, rule.anchor_id AS "anchorScheduleId",
      to_char(rule.starts_in, 'YYYY-MM') AS "startsIn", to_char(rule.ends_in, 'YYYY-MM') AS "endsIn",
      rule.interval_months AS "intervalMonths", rule.reason, rule.status, rule.created_by AS "createdBy",
      rule.created_at AS "createdAt", rule.reviewed_by AS "reviewedBy", rule.reviewed_at AS "reviewedAt", rule.review_note AS "reviewNote"
    FROM erp_control_test_schedule schedule JOIN erp_control_test_recurrence rule ON rule.id = schedule.recurrence_id
      AND rule.company_id = schedule.company_id AND rule.branch_id = schedule.branch_id AND rule.risk_id = schedule.risk_id
    WHERE schedule.company_id = $1 AND schedule.branch_id = $2 AND schedule.risk_id = $3 AND schedule.id = $4`,
  [...keys, scheduleId]);
  let verification = null;
  if (schedule.checkId) {
    const { check, previousRevision } = await exportControlCheckDossier(db, actor, riskId, schedule.checkId);
    verification = { check, previousRevision };
  }
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, schedule, recurrence: recurrence ?? null, verification };
}

async function readControlTestSchedules(db, actor, { period, status, riskId, controlCode, fulfillment, limit, cursor, asOf } = {}) {
  const keys = scope(actor);
  const date = period === undefined ? null : periodDate(period);
  if (status !== undefined && !scheduleStatuses.includes(status)) {
    fail(400, 'Informe uma situação válida da programação.', 'CONTROL_TEST_SCHEDULE_INVALID_STATUS');
  }
  if (riskId !== undefined && (typeof riskId !== 'string' || riskId.length !== 36 || !uuid.test(riskId))) {
    fail(400, 'Informe um identificador válido de risco.', 'CONTROL_TEST_SCHEDULE_INVALID_RISK');
  }
  if (fulfillment !== undefined && !fulfillmentStatuses.includes(fulfillment)) {
    fail(400, 'Informe uma situação válida do teste vigente.', 'CONTROL_TEST_SCHEDULE_INVALID_FULFILLMENT');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da programação no formato AAAA-MM-DD.', 'CONTROL_TEST_SCHEDULE_INVALID_CUTOFF');
  }
  const code = controlCode === undefined ? undefined : requiredText(controlCode, 'o código do controle', 60).toUpperCase();
  if (code !== undefined && !codePattern.test(code)) fail(400, 'Informe um código de controle válido.', 'CONTROL_TEST_SCHEDULE_INVALID_INPUT');
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 programações.', 'CONTROL_TEST_SCHEDULE_INVALID_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor de programação válido.', 'CONTROL_TEST_SCHEDULE_INVALID_CURSOR');
  }
  const id = riskId?.toLowerCase();
  const anchor = cursor?.toLowerCase();
  const paged = limit !== undefined || cursor !== undefined || asOf !== undefined;
  const cutoff = "(($11::date + 1)::timestamp AT TIME ZONE 'UTC')";
  const { rows } = await db.query(`WITH matching AS NOT MATERIALIZED (
      ${scheduleProjection(cutoff)} AND ($3::date IS NULL OR schedule.period = $3) AND ($4::text IS NULL OR lifecycle.status = $4)
        AND ($6::uuid IS NULL OR schedule.risk_id = $6) AND ($7::text IS NULL OR schedule.control_code = $7)
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM matching WHERE ($8::text IS NULL OR fulfillment = $8)
    ), anchor AS (
      SELECT to_char(period, 'YYYY-MM') AS period, created_at, id FROM erp_control_test_schedule
      WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid AND ($11::date IS NULL OR created_at < ${cutoff})
    ), page AS (
      SELECT * FROM filtered WHERE $9::uuid IS NULL OR (period, "createdAt", id) < (SELECT period, created_at, id FROM anchor)
      ORDER BY period DESC, "createdAt" DESC, id DESC LIMIT $5
    ) SELECT page.*, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound", counts.total
    FROM (SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) counts
    LEFT JOIN page ON true ORDER BY period DESC, "createdAt" DESC, id DESC`, [
    ...keys, date, status ?? null, size + 1, id ?? null, code ?? null, fulfillment ?? null, anchor ?? null, paged, asOf ?? null,
  ]);
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor de programação desta filial.', 'CONTROL_TEST_SCHEDULE_INVALID_CURSOR');
  const schedules = rows[0].id === null ? [] : rows.slice(0, size).map(({ cursorFound, total, ...row }) => row);
  const truncated = rows.length > size;
  const filters = { period: period ?? null,
    ...Object.fromEntries(Object.entries({ status, riskId: id, controlCode: code, fulfillment, asOf,
      limit: limit === undefined ? undefined : size, cursor: anchor }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { schedules, truncated, ...(asOf === undefined ? {} : { asOf }),
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? schedules.at(-1).id : null } : {}) } };
}

export async function listControlTestSchedules(db, actor, selection) {
  return (await readControlTestSchedules(db, actor, selection)).report;
}

export async function exportControlTestSchedules(db, actor, selection) {
  const { filters, report } = await readControlTestSchedules(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

async function readOverdueControlTestSchedules(db, actor, { period, status, riskId, limit = pageSize, cursor, minOverdueDays, summary } = {}) {
  const keys = scope(actor);
  const date = period === undefined ? null : periodDate(period);
  if (riskId !== undefined && (typeof riskId !== 'string' || !uuid.test(riskId))) {
    fail(400, 'Informe um identificador válido de risco.', 'CONTROL_TEST_SCHEDULE_INVALID_RISK');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((status !== undefined && !overdueStatuses.includes(status)) || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe uma situação de atraso válida e um limite de 1 a 100.', 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_FILTER');
  }
  const minimum = typeof minOverdueDays === 'string' && /^[1-9]\d{0,4}$/.test(minOverdueDays) ? Number(minOverdueDays) : minOverdueDays;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 1 || minimum > 36500)) {
    fail(400, 'Informe um atraso mínimo de 1 a 36500 dias.', 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_DAYS');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar o total da fila de atrasos.', 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_SUMMARY');
  }
  const [afterPeriod, afterId] = typeof cursor === 'string' ? cursor.split('/') : [];
  if (cursor !== undefined && (!afterPeriod || !periodPattern.test(afterPeriod) || !afterId || !uuid.test(afterId) || cursor.length !== 44)) {
    fail(400, 'Informe um cursor válido para a fila de testes em atraso.', 'INVALID_CONTROL_TEST_SCHEDULE_OVERDUE_CURSOR');
  }

  const { rows: [result] } = await db.query(`WITH zone AS (
      SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
        ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
          THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS name
      FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
      WHERE branch.company_id = $1 AND branch.id = $2
    ), clock AS (
      SELECT name, (statement_timestamp() AT TIME ZONE name)::date AS day FROM zone
    ), candidates AS (
      ${projection} AND schedule.status = 'APPROVED' AND ($3::date IS NULL OR schedule.period = $3)
        AND ($4::uuid IS NULL OR schedule.risk_id = $4)
        AND schedule.period < (SELECT date_trunc('month', day)::date FROM clock)
    ), filtered AS (
      SELECT candidates.*, to_char(due.day, 'YYYY-MM-DD') AS "dueOn", clock.day - due.day AS "daysOverdue"
      FROM candidates CROSS JOIN clock CROSS JOIN LATERAL (
        SELECT ((period || '-01')::date + interval '1 month')::date - 1 AS day
      ) due
      WHERE fulfillment <> 'TEST_REVIEWED' AND ($5::text IS NULL OR fulfillment = $5)
        AND ($9::integer IS NULL OR clock.day - due.day >= $9)
    ), page AS (
      SELECT * FROM filtered WHERE $7::text IS NULL OR (period, id) > ($7::text, $8::uuid)
      ORDER BY period, id LIMIT $6
    ), stage_totals AS (
      SELECT fulfillment, count(*) AS count, max("daysOverdue") AS "maximumDaysOverdue"
      FROM filtered WHERE $10::boolean GROUP BY fulfillment
    )
    SELECT to_char(day, 'YYYY-MM-DD') AS "asOf", name AS "timeZone",
      coalesce((SELECT jsonb_agg(page ORDER BY period, id) FROM page), '[]') AS schedules,
      CASE WHEN $10::boolean THEN (SELECT jsonb_build_object('total', coalesce(sum(count), 0)::text,
        'byFulfillment', coalesce(jsonb_agg(jsonb_build_object('fulfillment', fulfillment, 'count', count::text,
          'maximumDaysOverdue', "maximumDaysOverdue") ORDER BY fulfillment), '[]'::jsonb)) FROM stage_totals) END AS summary
    FROM clock`, [...keys, date, riskId ?? null, status ?? null, size + 1, afterPeriod ?? null, afterId ?? null,
    minimum ?? null, summary === '1']);
  if (!result) fail(404, 'Filial não encontrada no escopo do perfil.', 'CONTROL_TEST_SCHEDULE_BRANCH_NOT_FOUND');
  const { schedules, summary: totals, ...clock } = result;
  const page = schedules.slice(0, size);
  const truncated = schedules.length > size;
  const last = page.at(-1);
  const filters = { period: period ?? null, status: status ?? null, limit: size,
    ...(riskId === undefined ? {} : { riskId: riskId.toLowerCase() }),
    ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }),
    ...(minimum === undefined ? {} : { minOverdueDays: minimum }), ...(summary === undefined ? {} : { summary }) };
  return { filters, report: { ...clock, schedules: page, truncated, ...(truncated ? { nextCursor: `${last.period}/${last.id}` } : {}),
    ...(summary === '1' ? { summary: totals } : {}) } };
}

export async function listOverdueControlTestSchedules(db, actor, selection) {
  return (await readOverdueControlTestSchedules(db, actor, selection)).report;
}

export async function exportOverdueControlTestSchedules(db, actor, selection) {
  const { filters, report } = await readOverdueControlTestSchedules(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}

export async function createControlTestSchedule(client, actor, riskId, input = {}) {
  const keys = riskScope(actor, riskId, 'risk_owner');
  const date = periodDate(input.period);
  const code = requiredText(input.controlCode, 'o código do controle', 60).toUpperCase();
  if (!codePattern.test(code)) fail(400, 'Informe um código de controle válido.', 'CONTROL_TEST_SCHEDULE_INVALID_INPUT');
  const evidence = requiredText(input.evidenceReference, 'a referência da evidência', 160);
  const reason = requiredText(input.reason, 'a justificativa', 400);
  const { rows: [risk] } = await client.query(`SELECT owner_id FROM erp_risk_register
    WHERE company_id = $1 AND branch_id = $2 AND id = $3`, keys);
  if (!risk) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  if (risk.owner_id !== actor.id) fail(403, 'O registro exige o responsável designado pelo risco.', 'CONTROL_TEST_SCHEDULE_ASSIGNMENT_REQUIRED');
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_control_test_schedule
    (company_id, branch_id, risk_id, id, control_code, period, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [...keys, id, code, date, evidence, reason, actor.id]);
  if (!rowCount) fail(409, 'Já existe uma programação pendente ou aprovada para este controle na competência.', 'CONTROL_TEST_SCHEDULE_CONFLICT');
  return findSchedule(client, keys, id);
}

export async function reviewControlTestSchedule(client, actor, riskId, id, { decision, note } = {}) {
  const keys = riskScope(actor, riskId, 'risk_reviewer');
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Programação de teste não encontrada.', 'CONTROL_TEST_SCHEDULE_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'CONTROL_TEST_SCHEDULE_INVALID_DECISION');
  const reason = requiredText(note, 'o parecer', 800);
  const schedule = await findSchedule(client, keys, id);
  if (schedule.reviewerId !== actor.id || schedule.createdBy === actor.id) {
    fail(403, 'A revisão exige o revisor designado, distinto de quem registrou.', 'CONTROL_TEST_SCHEDULE_ASSIGNMENT_REQUIRED');
  }
  const { rowCount } = await client.query(`UPDATE erp_control_test_schedule SET status = $5, reviewed_by = $6,
    reviewed_at = greatest(clock_timestamp(), created_at), review_note = $7
    WHERE company_id = $1 AND branch_id = $2 AND risk_id = $3 AND id = $4 AND status = 'PENDING'`,
  [...keys, id, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, reason]);
  if (!rowCount) fail(409, 'A programação de teste já recebeu uma decisão.', 'CONTROL_TEST_SCHEDULE_ALREADY_REVIEWED');
  return findSchedule(client, keys, id);
}
