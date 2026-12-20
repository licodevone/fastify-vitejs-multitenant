import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const periodPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const codePattern = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const readers = ['risk_owner', 'risk_reviewer', 'controller'];
const pageSize = 100;
const projection = `SELECT schedule.id, schedule.risk_id AS "riskId", risk.title AS "riskTitle", risk.owner_id AS "ownerId",
    risk.reviewer_id AS "reviewerId", schedule.control_code AS "controlCode", to_char(schedule.period, 'YYYY-MM') AS period,
    schedule.evidence_reference AS "evidenceReference", schedule.reason, schedule.status, schedule.created_by AS "createdBy",
    schedule.created_at AS "createdAt", schedule.reviewed_by AS "reviewedBy", schedule.reviewed_at AS "reviewedAt",
    schedule.review_note AS "reviewNote", check_row.id AS "checkId", check_row.status AS "checkStatus",
    CASE WHEN schedule.status <> 'APPROVED' THEN 'NOT_ACTIVE' WHEN check_row.id IS NULL THEN 'AWAITING_TEST'
         WHEN check_row.status = 'PENDING' THEN 'IN_REVIEW' WHEN check_row.status = 'CHANGES_REQUESTED' THEN 'REWORK'
         ELSE 'TEST_REVIEWED' END AS fulfillment
  FROM erp_control_test_schedule schedule JOIN erp_risk_register risk ON risk.company_id = schedule.company_id
    AND risk.branch_id = schedule.branch_id AND risk.id = schedule.risk_id
  LEFT JOIN LATERAL (
    SELECT item.id, CASE review.decision WHEN 'approve' THEN 'APPROVED' WHEN 'changes_requested' THEN 'CHANGES_REQUESTED' ELSE 'PENDING' END AS status
    FROM erp_control_check item LEFT JOIN erp_control_check_review review ON review.check_id = item.id
    WHERE item.company_id = schedule.company_id AND item.branch_id = schedule.branch_id AND item.risk_id = schedule.risk_id
      AND item.control_code = schedule.control_code AND item.period = schedule.period
    ORDER BY item.revision DESC LIMIT 1
  ) check_row ON schedule.status = 'APPROVED'
  WHERE schedule.company_id = $1 AND schedule.branch_id = $2`;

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
  if (typeof period !== 'string' || !periodPattern.test(period)) fail(400, 'Informe a competência no formato AAAA-MM.', 'CONTROL_TEST_SCHEDULE_INVALID_PERIOD');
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

export async function listControlTestSchedules(db, actor, { period } = {}) {
  const keys = scope(actor);
  const date = period === undefined ? null : periodDate(period);
  const { rows } = await db.query(`${projection} AND ($3::date IS NULL OR schedule.period = $3)
    ORDER BY schedule.period DESC, schedule.created_at DESC, schedule.id DESC LIMIT $4`, [...keys, date, pageSize + 1]);
  return { schedules: rows.slice(0, pageSize), truncated: rows.length > pageSize };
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
