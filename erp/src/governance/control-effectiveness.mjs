import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const periodPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const codePattern = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const readers = ['risk_owner', 'risk_reviewer', 'controller'];
const pageSize = 100;
const maxSampleCount = 1000000;
const checkStatuses = new Set(['PENDING', 'CHANGES_REQUESTED', 'APPROVED']);
const queueStatuses = new Set(['OPEN', ...checkStatuses, 'ALL']);
const outcomes = new Set(['EFFECTIVE', 'INEFFECTIVE']);
const reviewStatus = "CASE review.decision WHEN 'approve' THEN 'APPROVED' WHEN 'changes_requested' THEN 'CHANGES_REQUESTED' ELSE 'PENDING' END";
const beforeEndOfDay = (column, cutoff) => cutoff
  ? ` AND (${cutoff}::date IS NULL OR ${column} < ((${cutoff}::date + 1)::timestamp AT TIME ZONE 'UTC'))` : '';
const projectCheck = cutoff => `SELECT item.id, item.risk_id AS "riskId", item.control_code AS "controlCode",
    to_char(item.period, 'YYYY-MM') AS period, item.revision, item.sample_count AS "sampleCount", item.passed_count AS "passedCount",
    CASE WHEN item.sample_count = item.passed_count THEN 'EFFECTIVE' ELSE 'INEFFECTIVE' END AS outcome,
    item.method, item.evidence_reference AS "evidenceReference", item.created_by AS "createdBy", item.created_at AS "createdAt",
    ${reviewStatus} AS status,
    review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt", review.note AS "reviewNote"
  FROM erp_control_check item LEFT JOIN erp_control_check_review review ON review.check_id = item.id
    ${beforeEndOfDay('review.reviewed_at', cutoff)}
  WHERE item.company_id = $1 AND item.branch_id = $2 AND item.risk_id = $3${beforeEndOfDay('item.created_at', cutoff)}`;
const projection = projectCheck();

function branchScope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à verificação de controles.', 'CONTROL_CHECK_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function scoped(actor, riskId, roles = readers) {
  const scope = branchScope(actor, roles);
  if (typeof riskId !== 'string' || !uuid.test(riskId)) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  return [...scope, riskId];
}

function periodDate(period) {
  if (typeof period !== 'string' || !periodPattern.test(period)) fail(400, 'Informe a competência no formato AAAA-MM.', 'CONTROL_CHECK_INVALID_PERIOD');
  return `${period}-01`;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'CONTROL_CHECK_INVALID_INPUT');
  }
  return value.trim();
}

async function findRisk(db, keys, lock = false) {
  const { rows: [risk] } = await db.query(`SELECT owner_id AS "ownerId", reviewer_id AS "reviewerId"
    FROM erp_risk_register WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, keys);
  if (!risk) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  return risk;
}

async function findCheck(db, keys, id, asOf) {
  const { rows: [check] } = await db.query(`${projectCheck('$5')} AND item.id = $4`, [...keys, id, asOf ?? null]);
  if (!check) fail(404, 'Verificação de controle não encontrada.', 'CONTROL_CHECK_NOT_FOUND');
  return check;
}

export async function exportControlCheckDossier(db, actor, riskId, checkId, { asOf } = {}) {
  const keys = scoped(actor, riskId);
  if (typeof checkId !== 'string' || !uuid.test(checkId)) fail(404, 'Verificação de controle não encontrada.', 'CONTROL_CHECK_NOT_FOUND');
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'CONTROL_CHECK_INVALID_DOSSIER_CUTOFF');
  }
  await findRisk(db, keys);
  const check = await findCheck(db, keys, checkId, asOf);
  const { rows: [previousRevision] } = await db.query(
    `${projectCheck('$7')} AND item.control_code = $4 AND item.period = $5 AND item.revision = $6`,
    [...keys, check.controlCode, periodDate(check.period), check.revision - 1, asOf ?? null]);
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId, check, previousRevision: previousRevision ?? null,
    ...(asOf === undefined ? {} : { asOf }) };
}

export async function listControlChecks(db, actor, riskId, { period, status } = {}) {
  const keys = scoped(actor, riskId);
  const date = period === undefined ? null : periodDate(period);
  if (status !== undefined && !checkStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para os testes do controle.', 'CONTROL_CHECK_INVALID_STATUS');
  }
  await findRisk(db, keys);
  const { rows } = await db.query(`${projection} AND ($4::date IS NULL OR item.period = $4)
    AND ($5::text IS NULL OR ${reviewStatus} = $5)
    ORDER BY item.period DESC, item.created_at DESC, item.id DESC LIMIT $6`, [...keys, date, status ?? null, pageSize + 1]);
  return { checks: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function listControlCheckQueue(db, actor, {
  period, status = 'OPEN', outcome, controlCode, evidenceReference, minFailedSamples, asOf, limit, cursor,
} = {}) {
  const scope = branchScope(actor);
  const date = period === undefined ? null : periodDate(period);
  if (!queueStatuses.has(status)) fail(400, 'Informe uma situação válida para a fila.', 'CONTROL_CHECK_INVALID_QUEUE_STATUS');
  if (outcome !== undefined && !outcomes.has(outcome)) fail(400, 'Informe um resultado válido para a fila.', 'CONTROL_CHECK_INVALID_QUEUE_OUTCOME');
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'CONTROL_CHECK_INVALID_QUEUE_CUTOFF');
  }
  const code = typeof controlCode === 'string' ? controlCode.trim().toUpperCase() : '';
  if (controlCode !== undefined && !codePattern.test(code)) {
    fail(400, 'Informe o código completo do controle.', 'CONTROL_CHECK_INVALID_QUEUE_CODE');
  }
  const evidence = evidenceReference === undefined ? undefined : requiredText(evidenceReference, 'a referência da evidência', 160);
  const minimum = typeof minFailedSamples === 'string' && /^(?:0|[1-9]\d{0,6})$/.test(minFailedSamples)
    ? Number(minFailedSamples) : minFailedSamples;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > maxSampleCount)) {
    fail(400, 'Informe um mínimo de itens com falha entre 0 e 1000000.', 'CONTROL_CHECK_INVALID_QUEUE_MIN_FAILED_SAMPLES');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 verificações.', 'CONTROL_CHECK_INVALID_QUEUE_LIMIT');
  }
  const position = typeof cursor === 'string' && cursor.length === 74 ? cursor.split('|') : [];
  const [afterPeriod, afterPriority, afterTime, afterId] = position;
  if (cursor !== undefined && (position.length !== 4 || !periodPattern.test(afterPeriod) || !/^[123]$/.test(afterPriority)
    || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(afterTime)
    || !isBusinessDate(afterTime.slice(0, 10)) || !uuid.test(afterId))) {
    fail(400, 'Informe um cursor válido para a fila de verificações.', 'CONTROL_CHECK_INVALID_QUEUE_CURSOR');
  }
  const { rows: [report] } = await db.query(`WITH cutoff AS (
      SELECT (($14::date + 1)::timestamp AT TIME ZONE 'UTC') AS until
    ), latest AS (
      SELECT DISTINCT ON (item.risk_id, item.control_code, item.period) item.*
      FROM erp_control_check item CROSS JOIN cutoff
      WHERE item.company_id = $1 AND item.branch_id = $2 AND ($3::date IS NULL OR item.period = $3)
        AND ($6::text IS NULL OR item.control_code = $6)
        AND (cutoff.until IS NULL OR item.created_at < cutoff.until)
      ORDER BY item.risk_id, item.control_code, item.period, item.revision DESC
    ), queue AS (
      SELECT item.id, item.risk_id AS "riskId",
        CASE WHEN cutoff.until IS NULL THEN risk.title ELSE state.snapshot->>'title' END AS "riskTitle",
        CASE WHEN cutoff.until IS NULL THEN risk.status ELSE state.snapshot->>'status' END AS "riskStatus",
        CASE WHEN cutoff.until IS NULL THEN risk.owner_id ELSE state.snapshot->>'ownerId' END AS "ownerId",
        CASE WHEN cutoff.until IS NULL THEN risk.reviewer_id ELSE state.snapshot->>'reviewerId' END AS "reviewerId",
        item.control_code AS "controlCode",
        to_char(item.period, 'YYYY-MM') AS period, item.revision, item.sample_count AS "sampleCount", item.passed_count AS "passedCount",
        CASE WHEN item.sample_count = item.passed_count THEN 'EFFECTIVE' ELSE 'INEFFECTIVE' END AS outcome,
        item.method, item.evidence_reference AS "evidenceReference", item.created_by AS "createdBy", item.created_at AS "createdAt",
        ${reviewStatus} AS status,
        review.note AS "reviewNote"
      FROM latest item
      JOIN erp_risk_register risk ON risk.company_id = item.company_id AND risk.branch_id = item.branch_id AND risk.id = item.risk_id
      CROSS JOIN cutoff
      LEFT JOIN LATERAL (
        SELECT event.after_snapshot AS snapshot FROM erp_risk_event event
        WHERE cutoff.until IS NOT NULL AND event.company_id = risk.company_id AND event.branch_id = risk.branch_id
          AND event.risk_id = risk.id AND event.occurred_at < cutoff.until
        ORDER BY event.version DESC LIMIT 1
      ) state ON true
      LEFT JOIN erp_control_check_review review ON review.check_id = item.id
        AND (cutoff.until IS NULL OR review.reviewed_at < cutoff.until)
      WHERE cutoff.until IS NULL OR state.snapshot IS NOT NULL
    ), filtered AS (
      SELECT *, CASE status WHEN 'PENDING' THEN 1 WHEN 'CHANGES_REQUESTED' THEN 2 ELSE 3 END AS review_priority
      FROM queue
      WHERE ($4 = 'ALL' OR status = $4 OR ($4 = 'OPEN' AND status IN ('PENDING', 'CHANGES_REQUESTED')))
        AND ($7::text IS NULL OR outcome = $7)
        AND ($8::text IS NULL OR strpos(lower("evidenceReference"), lower($8)) > 0)
        AND ($13::int IS NULL OR "sampleCount" - "passedCount" >= $13)
    ), page AS (
      SELECT *, to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time FROM filtered
      WHERE $9::text IS NULL OR period < $9 OR (period = $9 AND (review_priority, "createdAt", id) > ($10::int, $11::timestamptz, $12::uuid))
      ORDER BY period DESC, review_priority, "createdAt", id LIMIT $5
    )
    SELECT jsonb_build_object(
      'total', count(*)::text,
      'effective', count(*) FILTER (WHERE outcome = 'EFFECTIVE')::text,
      'ineffective', count(*) FILTER (WHERE outcome = 'INEFFECTIVE')::text,
      'approvedIneffective', count(*) FILTER (WHERE outcome = 'INEFFECTIVE' AND status = 'APPROVED')::text,
      'failedSamples', coalesce(sum("sampleCount" - "passedCount"), 0)::text
    ) AS summary,
    ARRAY(SELECT to_jsonb(page) FROM page ORDER BY period DESC, review_priority, "createdAt", id) AS checks
    FROM filtered`, [...scope, date, status, size + 1, code || null, outcome ?? null, evidence ?? null,
    afterPeriod ?? null, afterPriority ?? null, afterTime ?? null, afterId ?? null, minimum ?? null, asOf ?? null]);
  const rows = report.checks.slice(0, size);
  const checks = rows.map(({ review_priority, cursor_time, ...check }) => ({ ...check, createdAt: new Date(check.createdAt) }));
  const truncated = report.checks.length > size;
  const last = rows.at(-1);
  return { period: period ?? null, status, ...(outcome === undefined ? {} : { outcome }),
    ...(code ? { controlCode: code } : {}), ...(evidence === undefined ? {} : { evidenceReference: evidence }),
    ...(minimum === undefined ? {} : { minFailedSamples: minimum }), ...(asOf === undefined ? {} : { asOf }),
    ...(limit === undefined ? {} : { limit: size }), ...(cursor === undefined ? {} : { cursor }),
    summary: report.summary, checks, truncated,
    ...(limit !== undefined || cursor !== undefined || truncated
      ? { nextCursor: truncated ? `${last.period}|${last.review_priority}|${last.cursor_time}|${last.id}` : null } : {}) };
}

export async function exportControlCheckQueue(db, actor, query) {
  const queue = await listControlCheckQueue(db, actor, query);
  return { schemaVersion: 1, ...queue };
}

export async function createControlCheck(client, actor, riskId, input = {}) {
  const keys = scoped(actor, riskId, ['risk_owner']);
  const { period, sampleCount, passedCount, method, evidenceReference } = input;
  const controlCode = requiredText(input.controlCode, 'o código do controle', 60).toUpperCase();
  const date = periodDate(period);
  if (!codePattern.test(controlCode) || !Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > maxSampleCount
    || !Number.isInteger(passedCount) || passedCount < 0 || passedCount > sampleCount) {
    fail(400, 'Informe código válido e quantidades inteiras de testes executados e aprovados.', 'CONTROL_CHECK_INVALID_RESULT');
  }
  const procedure = requiredText(method, 'o procedimento aplicado', 1000);
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const risk = await findRisk(client, keys, true);
  if (actor.id !== risk.ownerId) fail(403, 'O registro exige o responsável designado pelo risco.', 'CONTROL_CHECK_ASSIGNMENT_REQUIRED');
  const { rows: [latest] } = await client.query(`${projection} AND item.control_code = $4 AND item.period = $5
    ORDER BY item.revision DESC LIMIT 1`, [...keys, controlCode, date]);
  if (latest?.status === 'PENDING') fail(409, 'Já há uma verificação em revisão para este controle e competência.', 'CONTROL_CHECK_PENDING');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_control_check
    (company_id, branch_id, risk_id, id, control_code, period, revision, sample_count, passed_count, method, evidence_reference, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [...keys, id, controlCode, date, (latest?.revision ?? 0) + 1, sampleCount, passedCount, procedure, evidence, actor.id]);
  return findCheck(client, keys, id);
}

export async function reviewControlCheck(client, actor, riskId, checkId, { decision, note } = {}) {
  const keys = scoped(actor, riskId, ['risk_reviewer']);
  if (typeof checkId !== 'string' || !uuid.test(checkId)) fail(404, 'Verificação de controle não encontrada.', 'CONTROL_CHECK_NOT_FOUND');
  if (!['approve', 'changes_requested'].includes(decision)) fail(400, 'Informe uma decisão de revisão válida.', 'CONTROL_CHECK_INVALID_DECISION');
  const reviewNote = requiredText(note, 'o parecer de revisão', 800);
  const risk = await findRisk(client, keys, true);
  const check = await findCheck(client, keys, checkId);
  if (actor.id !== risk.reviewerId || actor.id === check.createdBy) {
    fail(403, 'A revisão exige o revisor designado, distinto de quem registrou.', 'CONTROL_CHECK_ASSIGNMENT_REQUIRED');
  }
  if (check.status !== 'PENDING') fail(409, 'A verificação já foi revisada.', 'CONTROL_CHECK_ALREADY_REVIEWED');
  await client.query(`INSERT INTO erp_control_check_review (check_id, created_by, decision, note, reviewed_by)
    VALUES ($1,$2,$3,$4,$5)`, [checkId, check.createdBy, decision, reviewNote, actor.id]);
  return findCheck(client, keys, checkId);
}
