import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const periodPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const codePattern = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const readers = ['risk_owner', 'risk_reviewer', 'controller'];
const pageSize = 100;
const projection = `SELECT item.id, item.risk_id AS "riskId", item.control_code AS "controlCode",
    to_char(item.period, 'YYYY-MM') AS period, item.revision, item.sample_count AS "sampleCount", item.passed_count AS "passedCount",
    CASE WHEN item.sample_count = item.passed_count THEN 'EFFECTIVE' ELSE 'INEFFECTIVE' END AS outcome,
    item.method, item.evidence_reference AS "evidenceReference", item.created_by AS "createdBy", item.created_at AS "createdAt",
    CASE review.decision WHEN 'approve' THEN 'APPROVED' WHEN 'changes_requested' THEN 'CHANGES_REQUESTED' ELSE 'PENDING' END AS status,
    review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt", review.note AS "reviewNote"
  FROM erp_control_check item LEFT JOIN erp_control_check_review review ON review.check_id = item.id
  WHERE item.company_id = $1 AND item.branch_id = $2 AND item.risk_id = $3`;

function scoped(actor, riskId, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à verificação de controles.', 'CONTROL_CHECK_ACCESS_DENIED');
  }
  if (typeof riskId !== 'string' || !uuid.test(riskId)) fail(404, 'Risco não encontrado.', 'RISK_NOT_FOUND');
  return [actor.companyId, actor.branchId, riskId];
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

async function findCheck(db, keys, id) {
  const { rows: [check] } = await db.query(`${projection} AND item.id = $4`, [...keys, id]);
  if (!check) fail(404, 'Verificação de controle não encontrada.', 'CONTROL_CHECK_NOT_FOUND');
  return check;
}

export async function listControlChecks(db, actor, riskId, { period } = {}) {
  const keys = scoped(actor, riskId);
  const date = period === undefined ? null : periodDate(period);
  await findRisk(db, keys);
  const { rows } = await db.query(`${projection} AND ($4::date IS NULL OR item.period = $4)
    ORDER BY item.period DESC, item.created_at DESC, item.id DESC LIMIT $5`, [...keys, date, pageSize + 1]);
  return { checks: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createControlCheck(client, actor, riskId, input = {}) {
  const keys = scoped(actor, riskId, ['risk_owner']);
  const { period, sampleCount, passedCount, method, evidenceReference } = input;
  const controlCode = requiredText(input.controlCode, 'o código do controle', 60).toUpperCase();
  const date = periodDate(period);
  if (!codePattern.test(controlCode) || !Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 1000000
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
