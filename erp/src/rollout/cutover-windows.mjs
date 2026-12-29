import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const timestamp = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const pageSize = 100;
const activeWaveStatuses = ['IN_PROGRESS', 'PAUSED'];
const fields = `evidence.id, evidence.cutover_id AS "cutoverId", evidence.revision, evidence.starts_at AS "startsAt",
  evidence.ends_at AS "endsAt", evidence.communicated_at AS "communicatedAt", evidence.audience,
  evidence.communication_reference AS "communicationReference", evidence.reason, evidence.created_by AS "createdBy",
  evidence.created_at AS "createdAt", COALESCE(review.status, 'PENDING') AS status, review.reviewed_by AS "reviewedBy",
  review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"`;

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) {
    fail(400, 'Informe um identificador válido para a janela de corte.', 'INVALID_CUTOVER_WINDOW_IDENTIFIER');
  }
  return value;
}

function scope(actor, waveId, role) {
  const roles = role ? [role] : ['rollout_planner', 'rollout_approver'];
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'O perfil não tem autorização sobre as janelas de corte.', 'CUTOVER_WINDOW_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId, identifier(waveId)];
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_CUTOVER_WINDOW_INPUT');
  }
  return value.trim();
}

function instant(value) {
  const match = typeof value === 'string' && timestamp.exec(value);
  if (match && !match[1].startsWith('0000') && Number.isFinite(Date.parse(value))) {
    const date = new Date(`${match[1]}T00:00:00Z`);
    if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(match[1])) return new Date(value);
  }
  fail(400, 'Informe datas válidas com fuso horário explícito para a janela e sua comunicação.', 'INVALID_CUTOVER_WINDOW_TIME');
}

async function lockCutover(client, params) {
  const { rows: [wave] } = await client.query(`SELECT id, status, created_by AS "createdBy" FROM erp_rollout_wave
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, params);
  if (!wave) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  if (!activeWaveStatuses.includes(wave.status)) {
    fail(409, 'A onda deve estar em andamento ou pausada para registrar ou revisar a janela.', 'CUTOVER_WINDOW_WAVE_STATE');
  }
  const { rows: [cutover] } = await client.query(`SELECT id, clock_timestamp() AS now
    FROM erp_rollout_parallel_cutover WHERE wave_id = $1`, [wave.id]);
  if (!cutover) fail(409, 'A autorização de corte deve ser registrada antes da janela.', 'CUTOVER_WINDOW_AUTHORIZATION_REQUIRED');
  return { cutoverId: cutover.id, waveCreator: wave.createdBy, now: cutover.now };
}

async function getWindow(client, cutoverId, id) {
  const { rows: [window] } = await client.query(`SELECT ${fields} FROM erp_rollout_cutover_window evidence
    LEFT JOIN erp_rollout_cutover_window_review review ON review.window_id = evidence.id
    WHERE evidence.cutover_id = $1 AND evidence.id = $2`, [cutoverId, id]);
  return window;
}

function pageNumber(value, maximum) {
  const number = typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > maximum) {
    fail(400, 'Informe uma revisão positiva para o cursor e um limite entre 1 e 100.', 'INVALID_CUTOVER_WINDOW_PAGE');
  }
  return number;
}

function windowReviewBlocker(actor, window, waveCreator) {
  if (window.createdBy === actor.id || waveCreator === actor.id) return 'CUTOVER_WINDOW_SEGREGATION_REQUIRED';
  return window.status === 'PENDING' ? null : 'CUTOVER_WINDOW_ALREADY_REVIEWED';
}

function describeReviewAction(actor, window, waveCreator, waveStatus) {
  let blocker;
  if (actor.role !== 'rollout_approver') blocker = 'CUTOVER_WINDOW_ACCESS_DENIED';
  else if (!activeWaveStatuses.includes(waveStatus)) blocker = 'CUTOVER_WINDOW_WAVE_STATE';
  else blocker = windowReviewBlocker(actor, window, waveCreator);
  return { allowed: blocker === null, blocker };
}

async function readCutoverWindows(db, actor, waveId, { status, reference, from, to, limit, beforeRevision, reviewAction } = {}) {
  const keys = scope(actor, waveId);
  if (status !== undefined && !['PENDING', 'CONFIRMED', 'RETURNED'].includes(status)) {
    fail(400, 'Informe uma situação válida para filtrar as janelas de corte.', 'INVALID_CUTOVER_WINDOW_FILTER_STATUS');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)) {
    fail(400, 'Informe um intervalo válido de datas da janela de corte em UTC.', 'INVALID_CUTOVER_WINDOW_FILTER_DATES');
  }
  const search = reference === undefined ? undefined : requiredText(reference, 'a referência do comunicado', 160);
  if (reviewAction !== undefined && reviewAction !== '1') {
    fail(400, 'Use reviewAction=1 para consultar a disponibilidade da revisão.', 'INVALID_CUTOVER_WINDOW_REVIEW_ACTION');
  }
  const size = limit === undefined ? pageSize : pageNumber(limit, pageSize);
  const before = beforeRevision === undefined ? undefined : pageNumber(beforeRevision, 2147483647);
  const includePage = limit !== undefined || before !== undefined;
  const { rows } = await db.query(`WITH scoped AS (
      SELECT cutover.id, wave.status AS "waveStatus", wave.created_by AS "waveCreator" FROM erp_rollout_wave wave
      LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
      WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3
    ), filtered AS (
      SELECT ${fields} FROM scoped
      JOIN erp_rollout_cutover_window evidence ON evidence.cutover_id = scoped.id
      LEFT JOIN erp_rollout_cutover_window_review review ON review.window_id = evidence.id
      WHERE ($5::text IS NULL OR COALESCE(review.status, 'PENDING') = $5)
        AND ($6::text IS NULL OR strpos(lower(evidence.communication_reference), lower($6)) > 0)
        AND ($7::date IS NULL OR evidence.ends_at > ($7::date::timestamp AT TIME ZONE 'UTC'))
        AND ($8::date IS NULL OR evidence.starts_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), page AS (
      SELECT * FROM filtered WHERE ($9::integer IS NULL OR revision < $9) ORDER BY revision DESC LIMIT $4
    )
    SELECT page.*, scoped."waveStatus", scoped."waveCreator", effective.id AS "effectiveWindowId",
      CASE WHEN $10::boolean THEN (SELECT count(*)::int FROM filtered) END AS "filteredCount"
    FROM scoped LEFT JOIN page ON true
    LEFT JOIN LATERAL (
      SELECT candidate.id FROM erp_rollout_cutover_window candidate
      JOIN erp_rollout_cutover_window_review decision ON decision.window_id = candidate.id
      WHERE candidate.cutover_id = scoped.id AND decision.status = 'CONFIRMED'
      ORDER BY candidate.revision DESC LIMIT 1
    ) effective ON true
    ORDER BY page.revision DESC`, [...keys, size + 1, status ?? null, search ?? null, from ?? null, to ?? null, before ?? null, includePage]);
  if (!rows.length) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  const windows = rows[0].id ? rows.slice(0, size).map(({ effectiveWindowId, filteredCount, waveCreator, waveStatus, ...window }) =>
    reviewAction === '1' ? { ...window, reviewAction: describeReviewAction(actor, window, waveCreator, waveStatus) } : window) : [];
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status, reference: search, from, to, beforeRevision: before, reviewAction,
    limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined));
  return { filters, report: { windows, effectiveWindowId: rows[0].effectiveWindowId, truncated,
    ...(includePage ? { filteredCount: rows[0].filteredCount, nextBeforeRevision: truncated ? windows.at(-1).revision : null } : {}) } };
}

export async function listCutoverWindows(db, actor, waveId, selection) {
  return (await readCutoverWindows(db, actor, waveId, selection)).report;
}

export async function exportCutoverWindows(db, actor, waveId, selection) {
  const { filters, report } = await readCutoverWindows(db, actor, waveId, selection);
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function createCutoverWindow(client, actor, waveId, payload) {
  const params = scope(actor, waveId, 'rollout_planner');
  const { startsAt, endsAt, communicatedAt, audience, communicationReference, reason } = payload ?? {};
  const start = instant(startsAt);
  const end = instant(endsAt);
  const communication = instant(communicatedAt);
  if (end <= start || communication > start) {
    fail(400, 'A comunicação deve anteceder ou coincidir com o início e o término deve suceder o início.', 'INVALID_CUTOVER_WINDOW_CHRONOLOGY');
  }
  const values = [requiredText(audience, 'o público comunicado', 160), requiredText(communicationReference, 'a referência da comunicação', 160),
    requiredText(reason, 'a justificativa', 400)];
  const { cutoverId, now } = await lockCutover(client, params);
  if (communication > now) fail(400, 'A comunicação deve ter ocorrido até o momento do registro.', 'CUTOVER_WINDOW_COMMUNICATION_IN_FUTURE');
  const { rows: [latest] } = await client.query(`SELECT evidence.revision, review.status FROM erp_rollout_cutover_window evidence
    LEFT JOIN erp_rollout_cutover_window_review review ON review.window_id = evidence.id
    WHERE evidence.cutover_id = $1 ORDER BY evidence.revision DESC LIMIT 1`, [cutoverId]);
  if (latest && !latest.status) fail(409, 'Revise a janela de corte pendente antes de registrar outra versão.', 'CUTOVER_WINDOW_REVIEW_PENDING');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_rollout_cutover_window (id, cutover_id, revision, starts_at, ends_at, communicated_at,
    audience, communication_reference, reason, created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [id, cutoverId, (latest?.revision ?? 0) + 1, start, end, communication, ...values, actor.id]);
  return getWindow(client, cutoverId, id);
}

export async function reviewCutoverWindow(client, actor, waveId, windowId, payload) {
  const params = scope(actor, waveId, 'rollout_approver');
  const id = identifier(windowId);
  const { decision, reason } = payload ?? {};
  if (!['confirm', 'return'].includes(decision)) {
    fail(400, 'Informe confirmação ou devolução da janela.', 'INVALID_CUTOVER_WINDOW_DECISION');
  }
  const reviewReason = requiredText(reason, 'a justificativa da revisão', 400);
  const { cutoverId, waveCreator } = await lockCutover(client, params);
  const window = await getWindow(client, cutoverId, id);
  if (!window) fail(404, 'Janela de corte não encontrada nesta onda.', 'CUTOVER_WINDOW_NOT_FOUND');
  const blocker = windowReviewBlocker(actor, window, waveCreator);
  if (blocker === 'CUTOVER_WINDOW_SEGREGATION_REQUIRED') {
    fail(403, 'A confirmação ou devolução da janela exige revisão independente.', blocker);
  }
  if (blocker) fail(409, 'A janela já foi revisada.', blocker);
  await client.query(`INSERT INTO erp_rollout_cutover_window_review (window_id, status, reason, reviewed_by)
    VALUES ($1,$2,$3,$4)`, [id, decision === 'confirm' ? 'CONFIRMED' : 'RETURNED', reviewReason, actor.id]);
  return getWindow(client, cutoverId, id);
}
