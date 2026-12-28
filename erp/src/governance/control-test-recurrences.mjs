import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const periodPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const readers = ['risk_owner', 'risk_reviewer', 'controller'];
const pageSize = 100;
const recurrenceIntervals = [1, 3, 6, 12];
const matchesCadence = date => `${date} > rule.starts_in AND ${date} <= rule.ends_in
    AND ((extract(year FROM age(${date}, rule.starts_in))::int * 12
      + extract(month FROM age(${date}, rule.starts_in))::int) % rule.interval_months) = 0`;
const projection = `SELECT rule.id, rule.risk_id AS "riskId", risk.title AS "riskTitle", risk.owner_id AS "ownerId",
    risk.reviewer_id AS "reviewerId", rule.anchor_id AS "scheduleId", rule.control_code AS "controlCode",
    to_char(rule.starts_in, 'YYYY-MM') AS "startsIn", to_char(rule.ends_in, 'YYYY-MM') AS "endsIn",
    rule.interval_months AS "intervalMonths", rule.reason, rule.status, rule.created_by AS "createdBy",
    rule.created_at AS "createdAt", rule.reviewed_by AS "reviewedBy", rule.reviewed_at AS "reviewedAt",
    rule.review_note AS "reviewNote", anchor.evidence_reference AS "evidenceReference"
  FROM erp_control_test_recurrence rule JOIN erp_risk_register risk ON risk.company_id = rule.company_id
    AND risk.branch_id = rule.branch_id AND risk.id = rule.risk_id
  JOIN erp_control_test_schedule anchor ON anchor.id = rule.anchor_id
  WHERE rule.company_id = $1 AND rule.branch_id = $2`;

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à recorrência de testes.', 'CONTROL_TEST_RECURRENCE_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(id, message, code) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, message, code);
  return id;
}

function riskScope(actor, riskId, role) {
  return [...scope(actor, [role]), identifier(riskId, 'Risco não encontrado.', 'RISK_NOT_FOUND')];
}

function periodDate(period) {
  if (typeof period !== 'string' || !periodPattern.test(period)) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'CONTROL_TEST_RECURRENCE_INVALID_PERIOD');
  }
  return `${period}-01`;
}

function periodIndex(period) {
  const [year, month] = period.split('-').map(Number);
  return year * 12 + month;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'CONTROL_TEST_RECURRENCE_INVALID_INPUT');
  }
  return value.trim();
}

async function findRecurrence(db, keys, id, lock = false) {
  identifier(id, 'Recorrência de testes não encontrada.', 'CONTROL_TEST_RECURRENCE_NOT_FOUND');
  const { rows: [rule] } = await db.query(`${projection} AND rule.risk_id = $3 AND rule.id = $4${lock ? ' FOR UPDATE OF rule' : ''}`, [...keys, id]);
  if (!rule) fail(404, 'Recorrência de testes não encontrada.', 'CONTROL_TEST_RECURRENCE_NOT_FOUND');
  return rule;
}

async function readControlTestRecurrences(db, actor, { status, riskId, controlCode, intervalMonths, occurrencePeriod, limit, cursor } = {}) {
  const keys = scope(actor);
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as recorrências.', 'CONTROL_TEST_RECURRENCE_INVALID_STATUS');
  }
  if (riskId !== undefined && (typeof riskId !== 'string' || riskId.length !== 36 || !uuid.test(riskId))) {
    fail(400, 'Informe um UUID de risco válido.', 'CONTROL_TEST_RECURRENCE_INVALID_RISK');
  }
  const code = controlCode === undefined ? undefined : requiredText(controlCode, 'o código do controle', 60).toUpperCase();
  const interval = typeof intervalMonths === 'string' && /^[1-9]\d?$/.test(intervalMonths) ? Number(intervalMonths) : intervalMonths;
  if (interval !== undefined && !recurrenceIntervals.includes(interval)) {
    fail(400, 'Escolha uma cadência de 1, 3, 6 ou 12 meses.', 'CONTROL_TEST_RECURRENCE_INVALID_INTERVAL');
  }
  const occurrenceDate = occurrencePeriod === undefined ? null : periodDate(occurrencePeriod);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 recorrências.', 'CONTROL_TEST_RECURRENCE_INVALID_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Use um cursor de recorrência desta filial.', 'CONTROL_TEST_RECURRENCE_INVALID_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(`WITH filtered AS NOT MATERIALIZED (
      ${projection} AND ($3::text IS NULL OR rule.status = $3)
        AND ($5::uuid IS NULL OR rule.risk_id = $5) AND ($6::text IS NULL OR rule.control_code = $6)
        AND ($9::int IS NULL OR rule.interval_months = $9)
        AND ($10::date IS NULL OR (${matchesCadence('$10::date')}))
    ), anchor AS (
      SELECT created_at, id FROM erp_control_test_recurrence WHERE company_id = $1 AND branch_id = $2 AND id = $7::uuid
    ), page AS (
      SELECT * FROM filtered WHERE $7::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $4
    ) SELECT page.*, meta.total, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
    LEFT JOIN page ON true ORDER BY "createdAt" DESC, id DESC`,
  [...keys, status ?? null, size + 1, riskId ?? null, code ?? null, cursor ?? null, paged, interval ?? null, occurrenceDate]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de recorrência desta filial.', 'CONTROL_TEST_RECURRENCE_INVALID_CURSOR');
  const recurrences = rows[0].id ? rows.slice(0, size).map(({ total, cursorFound, ...rule }) => rule) : [];
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status, riskId: riskId?.toLowerCase(), controlCode: code,
    intervalMonths: interval, occurrencePeriod, limit: limit === undefined ? undefined : size,
    cursor: cursor?.toLowerCase() }).filter(([, value]) => value !== undefined));
  return { filters, report: { recurrences, truncated, ...(paged ? { total: rows[0].total,
    nextCursor: truncated ? recurrences.at(-1).id : null } : {}) } };
}

export async function listControlTestRecurrences(db, actor, selection) {
  return (await readControlTestRecurrences(db, actor, selection)).report;
}

export async function exportControlTestRecurrences(db, actor, selection) {
  const { report, filters } = await readControlTestRecurrences(db, actor, selection);
  return { schemaVersion: 1, ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function createControlTestRecurrence(client, actor, riskId, { scheduleId, intervalMonths, endsIn, reason } = {}) {
  const keys = riskScope(actor, riskId, 'risk_owner');
  identifier(scheduleId, 'Programação-base não encontrada.', 'CONTROL_TEST_RECURRENCE_ANCHOR_NOT_FOUND');
  if (!recurrenceIntervals.includes(intervalMonths)) {
    fail(400, 'Escolha uma cadência de 1, 3, 6 ou 12 meses.', 'CONTROL_TEST_RECURRENCE_INVALID_INTERVAL');
  }
  const end = periodDate(endsIn);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const { rows: [risk] } = await client.query(`SELECT owner_id AS "ownerId" FROM erp_risk_register
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, keys);
  if (!risk) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  if (risk.ownerId !== actor.id) fail(403, 'A proposta exige o responsável designado pelo risco.', 'CONTROL_TEST_RECURRENCE_ASSIGNMENT_REQUIRED');
  const { rows: [anchor] } = await client.query(`SELECT control_code AS "controlCode", to_char(period, 'YYYY-MM') AS period, status
    FROM erp_control_test_schedule WHERE company_id = $1 AND branch_id = $2 AND risk_id = $3 AND id = $4`, [...keys, scheduleId]);
  if (!anchor) fail(404, 'Programação-base não encontrada.', 'CONTROL_TEST_RECURRENCE_ANCHOR_NOT_FOUND');
  if (anchor.status !== 'APPROVED') fail(409, 'A recorrência exige uma programação-base aprovada.', 'CONTROL_TEST_RECURRENCE_ANCHOR_NOT_APPROVED');
  const duration = periodIndex(endsIn) - periodIndex(anchor.period);
  if (duration < intervalMonths || duration > 60) {
    fail(400, 'Indique um período com ao menos uma ocorrência e até cinco anos após a base.', 'CONTROL_TEST_RECURRENCE_INVALID_PERIOD');
  }
  const start = periodDate(anchor.period);
  const { rowCount: overlaps } = await client.query(`SELECT 1 FROM erp_control_test_recurrence WHERE company_id = $1
    AND branch_id = $2 AND risk_id = $3 AND control_code = $4 AND status <> 'REJECTED'
    AND starts_in <= $6::date AND ends_in >= $5::date LIMIT 1`, [...keys, anchor.controlCode, start, end]);
  if (overlaps) fail(409, 'O controle já tem uma recorrência no intervalo informado.', 'CONTROL_TEST_RECURRENCE_CONFLICT');
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_control_test_recurrence
    (company_id, branch_id, risk_id, id, anchor_id, control_code, starts_in, ends_in, interval_months, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
  [...keys, id, scheduleId, anchor.controlCode, start, end, intervalMonths, explanation, actor.id]);
  if (!rowCount) fail(409, 'A programação-base já tem uma recorrência.', 'CONTROL_TEST_RECURRENCE_CONFLICT');
  return findRecurrence(client, keys, id);
}

export async function reviewControlTestRecurrence(client, actor, riskId, id, { decision, note } = {}) {
  const keys = riskScope(actor, riskId, 'risk_reviewer');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'CONTROL_TEST_RECURRENCE_INVALID_DECISION');
  const explanation = requiredText(note, 'o parecer', 800);
  const rule = await findRecurrence(client, keys, id, true);
  if (rule.reviewerId !== actor.id || rule.createdBy === actor.id) {
    fail(403, 'A revisão exige o revisor designado, distinto de quem propôs.', 'CONTROL_TEST_RECURRENCE_ASSIGNMENT_REQUIRED');
  }
  if (rule.status !== 'PENDING') fail(409, 'A recorrência já recebeu uma decisão.', 'CONTROL_TEST_RECURRENCE_ALREADY_REVIEWED');
  await client.query(`UPDATE erp_control_test_recurrence SET status = $5, reviewed_by = $6,
    reviewed_at = greatest(clock_timestamp(), created_at), review_note = $7
    WHERE company_id = $1 AND branch_id = $2 AND risk_id = $3 AND id = $4`,
  [...keys, id, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, explanation]);
  return findRecurrence(client, keys, id);
}

export async function generateRecurringControlTest(client, actor, riskId, id, { period } = {}) {
  const keys = riskScope(actor, riskId, 'risk_owner');
  const date = periodDate(period);
  const rule = await findRecurrence(client, keys, id, true);
  if (rule.ownerId !== actor.id) fail(403, 'A geração exige o responsável designado pelo risco.', 'CONTROL_TEST_RECURRENCE_ASSIGNMENT_REQUIRED');
  if (rule.status !== 'APPROVED') fail(409, 'A recorrência precisa estar aprovada.', 'CONTROL_TEST_RECURRENCE_NOT_APPROVED');
  const offset = periodIndex(period) - periodIndex(rule.startsIn);
  if (offset <= 0 || offset % rule.intervalMonths || period > rule.endsIn) {
    fail(400, 'A competência deve pertencer à cadência aprovada e ser posterior à base.', 'CONTROL_TEST_RECURRENCE_INVALID_OCCURRENCE');
  }
  const { rows: [existing] } = await client.query(`SELECT id FROM erp_control_test_schedule
    WHERE recurrence_id = $1 AND period = $2`, [id, date]);
  if (existing) return { scheduleId: existing.id, period, created: false };
  const scheduleId = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_control_test_schedule
    (company_id, branch_id, risk_id, id, control_code, period, evidence_reference, reason, created_by, recurrence_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
  [...keys, scheduleId, rule.controlCode, date, rule.evidenceReference, rule.reason, actor.id, id]);
  if (!rowCount) fail(409, 'Já existe uma programação pendente ou aprovada para esta competência.', 'CONTROL_TEST_SCHEDULE_CONFLICT');
  return { scheduleId, period, created: true };
}

function monthFromIndex(index) {
  const year = String(Math.floor((index - 1) / 12)).padStart(4, '0');
  const month = String((index - 1) % 12 + 1).padStart(2, '0');
  return `${year}-${month}`;
}

async function planBatch(db, actor, riskId, id, { from, to }, lock) {
  const keys = riskScope(actor, riskId, 'risk_owner');
  periodDate(from);
  periodDate(to);
  const start = periodIndex(from);
  const end = periodIndex(to);
  if (start > end || end - start >= 12) {
    fail(400, 'Informe um intervalo em ordem com até 12 competências.', 'CONTROL_TEST_RECURRENCE_INVALID_BATCH');
  }
  const rule = await findRecurrence(db, keys, id, lock);
  if (rule.ownerId !== actor.id) fail(403, 'A geração exige o responsável designado pelo risco.', 'CONTROL_TEST_RECURRENCE_ASSIGNMENT_REQUIRED');
  if (rule.status !== 'APPROVED') fail(409, 'A recorrência precisa estar aprovada.', 'CONTROL_TEST_RECURRENCE_NOT_APPROVED');
  if (from <= rule.startsIn || to > rule.endsIn) {
    fail(400, 'Informe um intervalo posterior à base e dentro da recorrência aprovada.', 'CONTROL_TEST_RECURRENCE_INVALID_BATCH');
  }
  const base = periodIndex(rule.startsIn);
  const periods = Array.from({ length: end - start + 1 }, (_, index) => start + index)
    .filter(index => (index - base) % rule.intervalMonths === 0).map(monthFromIndex);
  const { rows } = await db.query(`SELECT DISTINCT ON (period) to_char(period, 'YYYY-MM') AS period, id AS "scheduleId",
      CASE WHEN recurrence_id = $6 THEN 'EXISTING' ELSE 'CONFLICT' END AS status
    FROM erp_control_test_schedule WHERE company_id = $1 AND branch_id = $2 AND risk_id = $3 AND control_code = $4
      AND period = ANY($5::date[]) AND (recurrence_id = $6 OR status <> 'REJECTED')
    ORDER BY period, recurrence_id = $6 DESC NULLS LAST, id`, [...keys, rule.controlCode, periods.map(periodDate), id]);
  const planned = new Map(rows.map(row => [row.period, row]));
  return { keys, rule, occurrences: periods.map(period => planned.get(period) ?? { period, status: 'READY', scheduleId: null }) };
}

export async function previewRecurringControlTestBatch(db, actor, riskId, id, { from, to } = {}) {
  const { occurrences } = await planBatch(db, actor, riskId, id, { from, to }, false);
  return { from, to, occurrences };
}

export async function generateRecurringControlTestBatch(client, actor, riskId, id, { from, to } = {}) {
  const { keys, rule, occurrences } = await planBatch(client, actor, riskId, id, { from, to }, true);
  const dates = occurrences.filter(row => row.status === 'READY').map(row => periodDate(row.period));
  if (dates.length) {
    const { rows } = await client.query(`INSERT INTO erp_control_test_schedule
      (company_id, branch_id, risk_id, id, control_code, period, evidence_reference, reason, created_by, recurrence_id)
      SELECT $1,$2,$3, item.id, $4, item.period, $5,$6,$7,$8
      FROM unnest($9::date[], $10::uuid[]) AS item(period, id)
      ON CONFLICT DO NOTHING RETURNING to_char(period, 'YYYY-MM') AS period, id AS "scheduleId"`,
    [...keys, rule.controlCode, rule.evidenceReference, rule.reason, actor.id, id, dates, dates.map(() => randomUUID())]);
    const created = new Map(rows.map(row => [row.period, row.scheduleId]));
    for (const row of occurrences.filter(item => item.status === 'READY')) {
      row.scheduleId = created.get(row.period) ?? null;
      row.status = row.scheduleId ? 'CREATED' : 'CONFLICT';
    }
  }
  return { from, to, occurrences };
}

const branchCadence = `AND risk.owner_id = $3 AND rule.status = 'APPROVED' AND ${matchesCadence('$4::date')}`;

const matchingSchedule = date => `SELECT schedule.id, schedule.recurrence_id FROM erp_control_test_schedule schedule
      WHERE schedule.company_id = rule.company_id AND schedule.branch_id = rule.branch_id
        AND schedule.risk_id = rule.risk_id AND schedule.control_code = rule.control_code AND schedule.period = ${date}
        AND (schedule.recurrence_id = rule.id OR schedule.status <> 'REJECTED')
      ORDER BY schedule.recurrence_id = rule.id DESC NULLS LAST, schedule.id LIMIT 1`;

function branchBatchSettings(actor, { period, cursor, limit = pageSize }) {
  const keys = scope(actor, ['risk_owner']);
  const date = periodDate(period);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize ||
    (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor)))) {
    fail(400, 'Informe um cursor válido e um limite de 1 a 100.', 'CONTROL_TEST_RECURRENCE_INVALID_BRANCH_BATCH');
  }
  return { keys, date, size, cursor: cursor?.toLowerCase() ?? null };
}

export async function generateBranchRecurringControlTests(db, actor, input = {}) {
  const { period } = input;
  const { keys, date, size, cursor } = branchBatchSettings(actor, input);
  const { rows } = await db.query(`${projection} ${branchCadence}
    AND ($5::uuid IS NULL OR rule.id > $5) ORDER BY rule.id LIMIT $6 FOR UPDATE OF rule`,
  [...keys, actor.id, date, cursor ?? null, size + 1]);
  const selected = rows.slice(0, size);
  const truncated = rows.length > size;
  const ids = selected.map(rule => rule.id);
  if (!ids.length) return { period, occurrences: [], truncated, nextCursor: null };

  // Locking the same recurrence rows as individual generation serializes overlapping batches.
  const { rows: inserted } = await db.query(`INSERT INTO erp_control_test_schedule
      (company_id, branch_id, risk_id, id, control_code, period, evidence_reference, reason, created_by, recurrence_id)
      SELECT rule.company_id, rule.branch_id, rule.risk_id, item.id, rule.control_code, $3, anchor.evidence_reference,
        rule.reason, $4, rule.id
      FROM unnest($5::uuid[], $6::uuid[]) AS item(recurrence_id, id)
      JOIN erp_control_test_recurrence rule ON rule.id = item.recurrence_id
      JOIN erp_control_test_schedule anchor ON anchor.id = rule.anchor_id
      WHERE rule.company_id = $1 AND rule.branch_id = $2 ORDER BY rule.id
      ON CONFLICT DO NOTHING RETURNING recurrence_id AS "recurrenceId", id`, [...keys, date, actor.id, ids, ids.map(() => randomUUID())]);
  const created = new Map(inserted.map(({ recurrenceId, id }) => [recurrenceId, id]));

  const { rows: matches } = await db.query(`SELECT rule.id AS "recurrenceId", matched.id AS "scheduleId",
      CASE WHEN matched.recurrence_id = rule.id THEN 'EXISTING' ELSE 'CONFLICT' END AS status
    FROM erp_control_test_recurrence rule CROSS JOIN LATERAL (${matchingSchedule('$3')}) matched
    WHERE rule.company_id = $1 AND rule.branch_id = $2 AND rule.id = ANY($4::uuid[])`, [...keys, date, ids]);
  const existing = new Map(matches.map(({ recurrenceId, ...match }) => [recurrenceId, match]));
  const occurrences = selected.map(({ id, riskId, riskTitle, controlCode }) => ({
    recurrenceId: id, riskId, riskTitle, controlCode,
    ...(created.has(id) ? { scheduleId: created.get(id), status: 'CREATED' }
      : existing.get(id) ?? { status: 'CONFLICT', scheduleId: null }),
  }));
  return { period, occurrences, truncated, nextCursor: truncated ? ids.at(-1) : null };
}

export async function previewBranchRecurringControlTests(db, actor, input = {}) {
  const { keys, date, size, cursor } = branchBatchSettings(actor, input);
  const { rows: [report] } = await db.query(`WITH eligible AS (
    ${projection} ${branchCadence}
  ), occurrences AS (
    SELECT eligible.id AS "recurrenceId", eligible."riskId", eligible."riskTitle", eligible."controlCode", matched.id AS "scheduleId",
      CASE WHEN matched.id IS NULL THEN 'READY' WHEN matched.recurrence_id = eligible.id THEN 'EXISTING' ELSE 'CONFLICT' END AS status
    FROM eligible JOIN erp_control_test_recurrence rule ON rule.id = eligible.id
    LEFT JOIN LATERAL (${matchingSchedule('$4')}) matched ON true
  )
  SELECT jsonb_build_object(
      'total', count(*)::text,
      'ready', count(*) FILTER (WHERE status = 'READY')::text,
      'existing', count(*) FILTER (WHERE status = 'EXISTING')::text,
      'conflict', count(*) FILTER (WHERE status = 'CONFLICT')::text
    ) AS summary,
    ARRAY(SELECT to_jsonb(page) FROM (
      SELECT * FROM occurrences WHERE $5::uuid IS NULL OR "recurrenceId" > $5 ORDER BY "recurrenceId" LIMIT $6
    ) page ORDER BY page."recurrenceId") AS occurrences
  FROM occurrences`, [...keys, actor.id, date, cursor, size + 1]);
  const truncated = report.occurrences.length > size;
  const occurrences = report.occurrences.slice(0, size);
  return { period: input.period, filters: { cursor, limit: size }, occurrences, truncated, nextCursor: truncated ? occurrences.at(-1).recurrenceId : null,
    summary: report.summary };
}
