import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const categories = ['DOCUMENT_REJECTION', 'RECONCILIATION', 'PERFORMANCE', 'OPERATIONAL'];
const severities = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const statuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
const pendingRoles = ['rollout_planner', 'rollout_approver'];
const transitions = new Map([
  ['start', { role: 'rollout_planner', from: 'OPEN', to: 'IN_PROGRESS' }],
  ['resolve', { role: 'rollout_planner', from: 'IN_PROGRESS', to: 'RESOLVED' }],
  ['close', { role: 'rollout_approver', from: 'RESOLVED', to: 'CLOSED' }],
  ['reopen', { role: 'rollout_approver', from: 'RESOLVED', to: 'IN_PROGRESS' }],
]);
const limit = 100;
const trendDayLimit = 90;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const fields = `issue.id, issue.cutover_id AS "cutoverId", issue.category, issue.severity, issue.reference, issue.summary,
  issue.created_by AS "createdBy", issue.created_at AS "createdAt", COALESCE(events.status, 'OPEN') AS status,
  COALESCE(events.history, '[]'::jsonb) AS history`;
const joinedHistory = (endAt = null) => `LEFT JOIN LATERAL (
  SELECT (array_agg(event.status ORDER BY event.sequence DESC))[1] AS status,
    jsonb_agg(jsonb_build_object('action', event.action, 'status', event.status, 'reason', event.reason,
      'evidenceReference', event.evidence_reference, 'actorId', event.actor_id, 'occurredAt', event.occurred_at)
      ORDER BY event.sequence) AS history
  FROM erp_rollout_support_issue_event event WHERE event.issue_id = issue.id
    ${endAt === null ? '' : `AND (${endAt} IS NULL OR event.occurred_at < ${endAt})`}
) events ON true`;

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) {
    fail(400, 'Informe um identificador válido no acompanhamento da implantação.', 'INVALID_ROLLOUT_SUPPORT_ID');
  }
  return value;
}

function branchScope(actor, role) {
  const roles = role ? [role] : ['rollout_planner', 'rollout_approver'];
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'O perfil não tem acesso a esta operação de suporte da implantação.', 'ROLLOUT_SUPPORT_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function scope(actor, waveId, role) {
  return [...branchScope(actor, role), identifier(waveId)];
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_ROLLOUT_SUPPORT_INPUT');
  }
  return value.trim();
}

async function authorizedCutover(db, params) {
  const { rows: [wave] } = await db.query(`SELECT cutover.id AS "cutoverId" FROM erp_rollout_wave wave
    LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
    WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3 FOR UPDATE OF wave`, params);
  if (!wave) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  if (!wave.cutoverId) fail(409, 'Registre a autorização de corte antes de abrir ocorrências.', 'ROLLOUT_SUPPORT_CUTOVER_REQUIRED');
  return wave.cutoverId;
}

async function getIssue(db, cutoverId, issueId) {
  const { rows: [issue] } = await db.query(`SELECT ${fields} FROM erp_rollout_support_issue issue
    ${joinedHistory()} WHERE issue.cutover_id = $1 AND issue.id = $2`, [cutoverId, issueId]);
  return issue;
}

const pendingCounts = `
  count(*)::text AS pending,
  count(*) FILTER (WHERE status = 'OPEN')::text AS open,
  count(*) FILTER (WHERE status = 'IN_PROGRESS')::text AS "inProgress",
  count(*) FILTER (WHERE status = 'RESOLVED')::text AS resolved,
  count(*) FILTER (WHERE severity = 'HIGH')::text AS high,
  count(*) FILTER (WHERE severity = 'CRITICAL')::text AS critical`;

const targetCounts = `jsonb_build_object('overdue', count(*) FILTER (WHERE target_status = 'OVERDUE')::text,
  'withinTarget', count(*) FILTER (WHERE target_status = 'WITHIN_TARGET')::text)`;

export async function readBranchRolloutSupport(db, actor, {
  status, category, severity, asOf, cursor, limit: pageLimit = '25', targetHours, targetStatus,
} = {}) {
  const keys = branchScope(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_BRANCH_ROLLOUT_SUPPORT_CUTOFF');
  }
  if ((status !== undefined && !['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(status))
      || (category !== undefined && !categories.includes(category)) || (severity !== undefined && !severities.includes(severity))) {
    fail(400, 'Informe categoria, gravidade e etapa pendente válidas.', 'INVALID_BRANCH_ROLLOUT_SUPPORT_FILTER');
  }
  const size = typeof pageLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(pageLimit) ? Number(pageLimit) : pageLimit;
  if (!Number.isInteger(size) || size < 1 || size > limit) {
    fail(400, 'Informe um limite de 1 a 100 ondas.', 'INVALID_BRANCH_ROLLOUT_SUPPORT_LIMIT');
  }
  const target = typeof targetHours === 'string' && /^[1-9][0-9]{0,4}$/.test(targetHours) ? Number(targetHours) : targetHours;
  if ((target !== undefined && (!Number.isInteger(target) || target < 1 || target > 87600))
      || (targetStatus !== undefined && (target === undefined || !['OVERDUE', 'WITHIN_TARGET'].includes(targetStatus)))) {
    fail(400, 'Informe uma meta inteira de 1 a 87600 horas para consultar o cumprimento nas ondas.', 'INVALID_BRANCH_ROLLOUT_SUPPORT_TARGET');
  }
  const cursorId = cursor === undefined ? null : identifier(cursor).toLowerCase();
  const { rows: [report] } = await db.query(`WITH clock AS (
    SELECT (($10::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff
  ), scoped AS (
    SELECT wave.id AS wave_id, wave.name, CASE WHEN cutoff IS NULL THEN wave.status ELSE wave_event.next_status END AS wave_status,
      issue.id, issue.reference, issue.severity, issue.created_at, cutoff,
      coalesce(latest.status, 'OPEN') AS status
    FROM erp_rollout_wave wave CROSS JOIN clock
    JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
    JOIN erp_rollout_support_issue issue ON issue.cutover_id = cutover.id
    LEFT JOIN LATERAL (
      SELECT event.next_status FROM erp_rollout_event event
      WHERE event.wave_id = wave.id AND event.occurred_at < cutoff ORDER BY event.id DESC LIMIT 1
    ) wave_event ON true
    LEFT JOIN LATERAL (
      SELECT event.status FROM erp_rollout_support_issue_event event WHERE event.issue_id = issue.id
        AND (cutoff IS NULL OR event.occurred_at < cutoff)
      ORDER BY event.sequence DESC LIMIT 1
    ) latest ON true
    WHERE wave.company_id = $1 AND wave.branch_id = $2 AND ($4::text IS NULL OR issue.category = $4)
      AND ($5::text IS NULL OR issue.severity = $5)
      AND (cutoff IS NULL OR (wave.created_at < cutoff AND cutover.authorized_at < cutoff AND issue.created_at < cutoff))
  ), classified AS (
    SELECT scoped.*, CASE WHEN $8::integer IS NOT NULL THEN
      CASE WHEN coalesce(cutoff - interval '1 microsecond', statement_timestamp()) > created_at + make_interval(hours => $8)
        THEN 'OVERDUE' ELSE 'WITHIN_TARGET' END END AS target_status
    FROM scoped WHERE status <> 'CLOSED' AND ($3::text IS NULL OR status = $3)
  ), pending AS (
    SELECT * FROM classified WHERE $9::text IS NULL OR target_status = $9
  ), wave_targets AS (
    SELECT wave_id, ${targetCounts} AS "targetSummary" FROM classified WHERE $8::integer IS NOT NULL GROUP BY wave_id
  ), oldest AS (
    SELECT DISTINCT ON (wave_id) wave_id, id, reference, severity, status, created_at
    FROM pending ORDER BY wave_id, created_at, id
  ), wave_counts AS (
    SELECT wave_id, name, wave_status, ${pendingCounts} FROM pending GROUP BY wave_id, name, wave_status
  ), waves AS (
    SELECT wave_counts.wave_id AS "waveId", name, wave_status AS "waveStatus", pending, open, "inProgress", resolved, high, critical,
      oldest.created_at AS "oldestOpenedAt", oldest.id AS "oldestIssueId", oldest.reference AS "oldestReference",
      oldest.status AS "oldestStatus", oldest.severity AS "oldestSeverity"
      ${target === undefined ? '' : ', wave_targets."targetSummary"'}
    FROM wave_counts JOIN oldest USING (wave_id)
    ${target === undefined ? '' : 'JOIN wave_targets USING (wave_id)'}
  ), anchor AS (
    SELECT "oldestOpenedAt", "waveId" FROM waves WHERE "waveId" = $6::uuid
  ), page AS (
    SELECT * FROM waves WHERE $6::uuid IS NULL OR ("oldestOpenedAt", "waveId") > (SELECT "oldestOpenedAt", "waveId" FROM anchor)
    ORDER BY "oldestOpenedAt", "waveId" LIMIT $7
  ), totals AS (
    SELECT (SELECT count(*)::text FROM waves) AS waves, ${pendingCounts} FROM pending
  )
  SELECT to_jsonb(totals) AS summary,
    ARRAY(SELECT to_jsonb(page) FROM page ORDER BY "oldestOpenedAt", "waveId") AS waves,
    ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
    CASE WHEN $8::integer IS NOT NULL THEN (SELECT ${targetCounts} FROM classified) END AS "targetSummary"
  FROM totals`, [...keys, status ?? null, category ?? null, severity ?? null, cursorId, size + 1, target ?? null, targetStatus ?? null, asOf ?? null]);
  if (!report.cursorFound) fail(400, 'Use um cursor de onda deste recorte da filial.', 'INVALID_BRANCH_ROLLOUT_SUPPORT_CURSOR');
  const waves = report.waves.slice(0, size);
  return { schemaVersion: 1, filters: { status: status ?? null, category: category ?? null, severity: severity ?? null, cursor: cursorId, limit: size,
    ...(asOf === undefined ? {} : { asOf }),
    ...(target === undefined ? {} : { targetHours: target }), ...(targetStatus === undefined ? {} : { targetStatus }) },
    summary: report.summary, ...(target === undefined ? {} : { targetSummary: report.targetSummary }),
    waves, nextCursor: report.waves.length > size ? waves.at(-1).waveId : null };
}

export async function readRolloutSupportTrend(db, actor, waveId, {
  from, to, category, severity, stageBreakdown, completionTiming, targetHours,
} = {}) {
  const keys = scope(actor, waveId);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to
      || Date.parse(to) - Date.parse(from) >= trendDayLimit * 86400000) {
    fail(400, 'Informe um intervalo de 1 a 90 dias em UTC.', 'INVALID_ROLLOUT_SUPPORT_TREND_WINDOW');
  }
  if ((category !== undefined && !categories.includes(category)) || (severity !== undefined && !severities.includes(severity))) {
    fail(400, 'Informe categoria e gravidade válidas.', 'INVALID_ROLLOUT_SUPPORT_FILTERS');
  }
  if (stageBreakdown !== undefined && stageBreakdown !== '1') {
    fail(400, 'Use stageBreakdown=1 para detalhar as pendências por etapa.', 'INVALID_ROLLOUT_SUPPORT_TREND_STAGES');
  }
  if ((completionTiming !== undefined && completionTiming !== '1')
      || (targetHours !== undefined && (typeof targetHours !== 'string' || !/^[1-9][0-9]{0,4}$/.test(targetHours)
        || Number(targetHours) > 87600))) {
    fail(400, 'Use completionTiming=1 ou informe uma meta inteira de 1 a 87600 horas.',
      'INVALID_ROLLOUT_SUPPORT_TREND_COMPLETION');
  }
  const includeStages = stageBreakdown === '1';
  const includeCompletion = completionTiming === '1' || targetHours !== undefined;
  const { rows: [report] } = await db.query(`WITH scoped_wave AS (
    SELECT cutover.id AS cutover_id FROM erp_rollout_wave wave
    LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
    WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3
  ), bounds AS (
    SELECT ($4::date::timestamp AT TIME ZONE 'UTC') AS start_at,
      (($5::date + 1)::timestamp AT TIME ZONE 'UTC') AS end_at
  ), selected AS (
    SELECT issue.id, issue.created_at FROM erp_rollout_support_issue issue
    JOIN scoped_wave ON scoped_wave.cutover_id = issue.cutover_id CROSS JOIN bounds
    WHERE issue.created_at < bounds.end_at
      AND ($6::text IS NULL OR issue.category = $6) AND ($7::text IS NULL OR issue.severity = $7)
  ), relevant AS (
    SELECT created_at AS occurred_at, 'open' AS action, created_at FROM selected
    UNION ALL
    SELECT event.occurred_at, event.action, selected.created_at FROM selected
    JOIN erp_rollout_support_issue_event event ON event.issue_id = selected.id CROSS JOIN bounds
    WHERE event.occurred_at < bounds.end_at AND ($8::boolean OR event.occurred_at >= bounds.start_at OR event.action = 'close')
  ), stage_changes AS (
    SELECT occurred_at,
      CASE action WHEN 'open' THEN 1 WHEN 'start' THEN -1 ELSE 0 END AS open_delta,
      CASE action WHEN 'start' THEN 1 WHEN 'reopen' THEN 1 WHEN 'resolve' THEN -1 ELSE 0 END AS progress_delta,
      CASE action WHEN 'resolve' THEN 1 WHEN 'reopen' THEN -1 WHEN 'close' THEN -1 ELSE 0 END AS review_delta
    FROM relevant WHERE $8::boolean
  ), opening AS (
    SELECT count(*) FILTER (WHERE action = 'open') - count(*) FILTER (WHERE action = 'close') AS backlog
    FROM relevant CROSS JOIN bounds WHERE occurred_at < bounds.start_at
  ), initial_stages AS (
    SELECT coalesce(sum(open_delta), 0) AS open, coalesce(sum(progress_delta), 0) AS progress, coalesce(sum(review_delta), 0) AS review
    FROM stage_changes CROSS JOIN bounds WHERE occurred_at < bounds.start_at
  ), daily AS (
    SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day,
      count(*) FILTER (WHERE action = 'open') AS opened,
      count(*) FILTER (WHERE action = 'reopen') AS reopened,
      count(*) FILTER (WHERE action = 'resolve') AS resolved,
      count(*) FILTER (WHERE action = 'close') AS closed
    FROM relevant CROSS JOIN bounds WHERE occurred_at >= bounds.start_at GROUP BY 1
  ), close_durations AS (
    SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day,
      CASE WHEN occurred_at >= created_at THEN extract(epoch FROM occurred_at - created_at) END AS seconds
    FROM relevant CROSS JOIN bounds WHERE $9::boolean AND action = 'close' AND occurred_at >= bounds.start_at
  ), daily_completion AS (
    SELECT day, count(seconds)::text AS measured,
      count(*) FILTER (WHERE seconds IS NULL)::text AS invalid,
      floor(min(seconds) / 60)::text AS minimum, floor(avg(seconds) / 60)::text AS average, floor(max(seconds) / 60)::text AS maximum,
      count(*) FILTER (WHERE seconds > $10::numeric * 3600)::text AS overdue
    FROM close_durations GROUP BY day
  ), daily_stages AS (
    SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day,
      sum(open_delta) AS open_delta, sum(progress_delta) AS progress_delta, sum(review_delta) AS review_delta
    FROM stage_changes CROSS JOIN bounds WHERE occurred_at >= bounds.start_at GROUP BY 1
  ), calendar AS (
    SELECT $4::date + day_offset AS day FROM generate_series(0, $5::date - $4::date) day_offset
  ), series AS (
    SELECT to_char(calendar.day, 'YYYY-MM-DD') AS day,
      coalesce(daily.opened, 0)::text AS opened, coalesce(daily.reopened, 0)::text AS reopened,
      coalesce(daily.resolved, 0)::text AS resolved, coalesce(daily.closed, 0)::text AS closed,
      (opening.backlog + sum(coalesce(daily.opened, 0) - coalesce(daily.closed, 0))
        OVER (ORDER BY calendar.day ROWS UNBOUNDED PRECEDING))::text AS "backlogAtEnd"
      ${includeStages ? `, jsonb_build_object(
        'open', (initial_stages.open + sum(coalesce(daily_stages.open_delta, 0)) OVER calendar_to_date)::text,
        'inProgress', (initial_stages.progress + sum(coalesce(daily_stages.progress_delta, 0)) OVER calendar_to_date)::text,
        'resolved', (initial_stages.review + sum(coalesce(daily_stages.review_delta, 0)) OVER calendar_to_date)::text
      ) AS "stagesAtEnd"` : ''}
      ${includeCompletion ? `, jsonb_build_object('measuredCount', coalesce(daily_completion.measured, '0'),
        'invalidChronologyCount', coalesce(daily_completion.invalid, '0'),
        'minimumMinutes', daily_completion.minimum, 'averageMinutes', daily_completion.average,
        'maximumMinutes', daily_completion.maximum)
        || CASE WHEN $10::numeric IS NOT NULL THEN jsonb_build_object('overTargetCount', coalesce(daily_completion.overdue, '0'))
             ELSE '{}'::jsonb END AS "completionTiming"` : ''}
    FROM calendar LEFT JOIN daily USING (day) CROSS JOIN opening
    ${includeCompletion ? 'LEFT JOIN daily_completion USING (day)' : ''}
    ${includeStages ? `LEFT JOIN daily_stages USING (day) CROSS JOIN initial_stages
      WINDOW calendar_to_date AS (ORDER BY calendar.day ROWS UNBOUNDED PRECEDING)` : ''}
  )
  SELECT cutover_id AS "cutoverId", opening.backlog::text AS "backlogAtStart",
    (SELECT jsonb_agg(to_jsonb(series) ORDER BY day) FROM series) AS days
    ${includeStages ? `, (SELECT jsonb_build_object('open', open::text, 'inProgress', progress::text, 'resolved', review::text)
      FROM initial_stages) AS "stagesAtStart"` : ''}
  FROM scoped_wave CROSS JOIN opening`, [...keys, from, to, category ?? null, severity ?? null, includeStages,
    includeCompletion, targetHours ?? null]);
  if (!report) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  return { schemaVersion: 1, waveId, filters: { from, to, category: category ?? null, severity: severity ?? null,
    ...(includeStages ? { stageBreakdown } : {}), ...(completionTiming ? { completionTiming } : {}),
    ...(targetHours === undefined ? {} : { targetHours: Number(targetHours) }) }, ...report };
}

function accumulatedStageMinutes(issue, measuredAt) {
  const elapsed = { OPEN: 0, IN_PROGRESS: 0, RESOLVED: 0 };
  let stage = 'OPEN';
  let startedAt = new Date(issue.createdAt).getTime();
  for (const event of issue.history) {
    const endedAt = new Date(event.occurredAt).getTime();
    if (stage === 'CLOSED') break;
    elapsed[stage] += Math.max(0, endedAt - startedAt);
    stage = event.status;
    startedAt = endedAt;
  }
  if (stage !== 'CLOSED') elapsed[stage] += Math.max(0, measuredAt.getTime() - startedAt);
  return {
    open: String(Math.floor(elapsed.OPEN / 60000)),
    inProgress: String(Math.floor(elapsed.IN_PROGRESS / 60000)),
    resolved: String(Math.floor(elapsed.RESOLVED / 60000)),
  };
}

async function readRolloutSupport(db, actor, waveId,
  { status, category, severity, reference, cursor, limit: pageLimit = limit, minimumReopens, openedFrom, openedTo,
    activityFrom, activityTo, idleHours, minimumIdleHours, maximumIdleHours, stageTiming, pendingRole, triageSummary, targetHours, targetStatus,
    targetBreakdown, asOf } = {}) {
  const keys = scope(actor, waveId);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_ROLLOUT_SUPPORT_CUTOFF');
  }
  if ((status !== undefined && !statuses.includes(status)) || (category !== undefined && !categories.includes(category))
      || (severity !== undefined && !severities.includes(severity))) {
    fail(400, 'Informe situação, categoria e gravidade válidas para filtrar as ocorrências.', 'INVALID_ROLLOUT_SUPPORT_FILTERS');
  }
  const search = reference === undefined ? undefined : requiredText(reference, 'a referência da ocorrência', 160);
  if ((openedFrom !== undefined && !isBusinessDate(openedFrom)) || (openedTo !== undefined && !isBusinessDate(openedTo))
      || (openedFrom && openedTo && openedFrom > openedTo)) {
    fail(400, 'Informe um intervalo válido de datas de abertura em UTC.', 'INVALID_ROLLOUT_SUPPORT_OPENED_WINDOW');
  }
  if ((activityFrom !== undefined && !isBusinessDate(activityFrom)) || (activityTo !== undefined && !isBusinessDate(activityTo))
      || (activityFrom && activityTo && activityFrom > activityTo)) {
    fail(400, 'Informe um intervalo válido de datas da última atividade em UTC.', 'INVALID_ROLLOUT_SUPPORT_ACTIVITY_WINDOW');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para consultar ocorrências.', 'INVALID_ROLLOUT_SUPPORT_CURSOR');
  }
  const size = typeof pageLimit === 'string' && /^[1-9]\d{0,2}$/.test(pageLimit) ? Number(pageLimit) : pageLimit;
  if (!Number.isInteger(size) || size < 1 || size > limit) {
    fail(400, 'Informe um limite entre 1 e 100 ocorrências.', 'INVALID_ROLLOUT_SUPPORT_LIMIT');
  }
  const minimum = typeof minimumReopens === 'string' && /^(?:0|[1-9]\d{0,9})$/.test(minimumReopens)
    ? Number(minimumReopens) : minimumReopens;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 2147483647)) {
    fail(400, 'Informe um número inteiro e não negativo de reaberturas.', 'INVALID_ROLLOUT_SUPPORT_MINIMUM_REOPENS');
  }
  const parseIdleHours = bound => typeof bound === 'string' && /^(?:0|[1-9]\d{0,4})$/.test(bound) && bound.trim() === bound
    ? Number(bound) : bound;
  const minimumIdle = parseIdleHours(minimumIdleHours);
  const maximumIdle = parseIdleHours(maximumIdleHours);
  if ((idleHours !== undefined && idleHours !== '1')
      || [minimumIdle, maximumIdle].some(bound => bound !== undefined && (!Number.isInteger(bound) || bound < 0 || bound > 87600))
      || (minimumIdle !== undefined && maximumIdle !== undefined && minimumIdle > maximumIdle)) {
    fail(400, 'Use idleHours=1 ou informe uma faixa crescente de 0 a 87600 horas completas sem atividade.',
      'INVALID_ROLLOUT_SUPPORT_IDLE_HOURS');
  }
  if ((stageTiming !== undefined && stageTiming !== '1')
      || (pendingRole !== undefined && !pendingRoles.includes(pendingRole))) {
    fail(400, 'Use stageTiming=1 ou selecione um perfil válido para a próxima ação.',
      'INVALID_ROLLOUT_SUPPORT_STAGE_TIMING');
  }
  if (triageSummary !== undefined && triageSummary !== '1') {
    fail(400, 'Use triageSummary=1 para consultar o resumo de triagem.', 'INVALID_ROLLOUT_SUPPORT_TRIAGE_SUMMARY');
  }
  const target = typeof targetHours === 'string' && /^[1-9]\d{0,4}$/.test(targetHours) ? Number(targetHours) : targetHours;
  if ((target !== undefined && (!Number.isInteger(target) || target < 1 || target > 87600))
      || (targetStatus !== undefined && (target === undefined || !['OVERDUE', 'WITHIN_TARGET'].includes(targetStatus)))) {
    fail(400, 'Informe uma meta de 1 a 87600 horas e uma situação válida da meta.', 'INVALID_ROLLOUT_SUPPORT_TARGET');
  }
  if (targetBreakdown !== undefined && (targetBreakdown !== '1' || target === undefined)) {
    fail(400, 'Use targetBreakdown=1 com uma meta em horas.', 'INVALID_ROLLOUT_SUPPORT_TARGET_BREAKDOWN');
  }
  const includeIdle = idleHours === '1' || minimumIdle !== undefined || maximumIdle !== undefined;
  const includeTriage = triageSummary === '1';
  const { rows } = await db.query(`WITH scoped_wave AS (
      SELECT cutover.id AS cutover_id FROM erp_rollout_wave wave
      LEFT JOIN erp_rollout_parallel_cutover cutover ON cutover.wave_id = wave.id
      WHERE wave.company_id = $1 AND wave.branch_id = $2 AND wave.id = $3
    ), bounds AS (
      SELECT ends_at, coalesce(ends_at - interval '1 microsecond', statement_timestamp()) AS measured_at
      FROM (SELECT (($22::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at) cutoff
    ), anchor AS (
      SELECT issue.created_at, issue.id FROM erp_rollout_support_issue issue
      JOIN scoped_wave ON scoped_wave.cutover_id = issue.cutover_id CROSS JOIN bounds
      WHERE issue.id = $9 AND (ends_at IS NULL OR issue.created_at < ends_at)
    ), classified AS (
      SELECT candidate.*, coalesce(latest.status, 'OPEN') AS status,
        CASE WHEN latest.status = 'RESOLVED' THEN 'rollout_approver'
          WHEN latest.status IS DISTINCT FROM 'CLOSED' THEN 'rollout_planner' END AS pending_role,
        coalesce(latest.occurred_at, candidate.created_at) AS last_activity_at,
        CASE WHEN $19::integer IS NOT NULL AND latest.status IS DISTINCT FROM 'CLOSED'
          THEN candidate.created_at + make_interval(hours => $19) END AS target_due_at,
        CASE WHEN $15::boolean AND latest.status IS DISTINCT FROM 'CLOSED'
          THEN greatest(0, floor(extract(epoch FROM bounds.measured_at -
            coalesce(latest.occurred_at, candidate.created_at)) / 3600))::bigint
        END AS idle_hours,
        CASE WHEN $10::integer IS NOT NULL THEN (SELECT count(*)
          FROM erp_rollout_support_issue_event event WHERE event.issue_id = candidate.id AND event.action = 'reopen'
            AND (bounds.ends_at IS NULL OR event.occurred_at < bounds.ends_at))
        END AS reopen_count
      FROM erp_rollout_support_issue candidate JOIN scoped_wave ON scoped_wave.cutover_id = candidate.cutover_id
      CROSS JOIN bounds
      LEFT JOIN LATERAL (
        SELECT event.status, event.occurred_at FROM erp_rollout_support_issue_event event
        WHERE event.issue_id = candidate.id AND (bounds.ends_at IS NULL OR event.occurred_at < bounds.ends_at)
        ORDER BY event.sequence DESC LIMIT 1
      ) latest ON true
      WHERE ($6::text IS NULL OR candidate.category = $6) AND ($7::text IS NULL OR candidate.severity = $7)
        AND (bounds.ends_at IS NULL OR candidate.created_at < bounds.ends_at)
        AND ($8::text IS NULL OR strpos(lower(candidate.reference), lower($8)) > 0)
        AND ($11::date IS NULL OR candidate.created_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
        AND ($12::date IS NULL OR candidate.created_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), selected AS (
      SELECT classified.*, CASE WHEN target_due_at IS NOT NULL THEN CASE WHEN bounds.measured_at > target_due_at
        THEN 'OVERDUE' ELSE 'WITHIN_TARGET' END END AS target_status
      FROM classified CROSS JOIN bounds WHERE ($5::text IS NULL OR status = $5)
        AND ($10::integer IS NULL OR reopen_count >= $10)
        AND ($13::date IS NULL OR last_activity_at >= ($13::date::timestamp AT TIME ZONE 'UTC'))
        AND ($14::date IS NULL OR last_activity_at < (($14::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($16::integer IS NULL OR idle_hours >= $16)
        AND ($23::integer IS NULL OR idle_hours <= $23)
        AND ($17::text IS NULL OR pending_role = $17)
    ), filtered AS (
      SELECT * FROM selected WHERE ($20::text IS NULL OR target_status = $20)
    ), target_groups AS (
      SELECT DISTINCT ON (severity, status) severity, status, pending_role, id, reference, target_due_at, target_status,
        count(*) FILTER (WHERE target_status = 'OVERDUE') OVER group_scope AS overdue,
        count(*) FILTER (WHERE target_status = 'WITHIN_TARGET') OVER group_scope AS within_target
      FROM selected WHERE $21::boolean AND target_status IS NOT NULL
      WINDOW group_scope AS (PARTITION BY severity, status)
      ORDER BY severity, status, target_due_at, id
    ), triage AS (
      SELECT DISTINCT ON (severity, status) severity, status, pending_role,
        count(*) OVER (PARTITION BY severity, status) AS issue_count,
        id, reference, last_activity_at, idle_hours
      FROM filtered
      WHERE $18::boolean AND status <> 'CLOSED'
      ORDER BY severity, status, last_activity_at, created_at, id
    ), page AS (
      SELECT * FROM filtered WHERE $9::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY created_at DESC, id DESC LIMIT $4
    ), counts AS (
      SELECT jsonb_build_object('total', count(*)::text,
        'open', count(*) FILTER (WHERE status = 'OPEN')::text,
        'inProgress', count(*) FILTER (WHERE status = 'IN_PROGRESS')::text,
        'resolved', count(*) FILTER (WHERE status = 'RESOLVED')::text,
        'closed', count(*) FILTER (WHERE status = 'CLOSED')::text)
        || CASE WHEN $10::integer IS NOT NULL THEN jsonb_build_object(
          'reopenedIssues', count(*) FILTER (WHERE reopen_count > 0)::text) ELSE '{}'::jsonb END AS counts
      FROM filtered
    )
    SELECT ${fields}, issue.reopen_count::text AS "reopenCount", issue.last_activity_at AS "lastActivityAt",
      issue.idle_hours::text AS "idleHours", issue.pending_role AS "pendingRole", bounds.measured_at AS "measuredAt", counts.counts,
      issue.target_due_at AS "targetDueAt", issue.target_status AS "targetStatus",
      CASE WHEN $19::integer IS NOT NULL THEN (SELECT jsonb_build_object(
        'overdue', count(*) FILTER (WHERE target_status = 'OVERDUE')::text,
        'withinTarget', count(*) FILTER (WHERE target_status = 'WITHIN_TARGET')::text) FROM selected) END AS "targetSummary",
      CASE WHEN $21::boolean THEN (
        SELECT coalesce(jsonb_agg(jsonb_build_object('severity', severity, 'status', status, 'pendingRole', pending_role,
          'overdue', overdue::text, 'withinTarget', within_target::text,
          'oldestOverdue', CASE WHEN target_status = 'OVERDUE' THEN jsonb_build_object(
            'issueId', id, 'reference', reference, 'dueAt', target_due_at) END)
          ORDER BY array_position(ARRAY['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'], severity),
            array_position(ARRAY['OPEN', 'IN_PROGRESS', 'RESOLVED'], status)), '[]'::jsonb)
        FROM target_groups
      ) END AS "targetBreakdown",
      CASE WHEN $18::boolean THEN (
        SELECT coalesce(jsonb_agg(jsonb_build_object('severity', severity, 'status', status, 'pendingRole', pending_role,
          'count', issue_count::text, 'leastRecentIssueId', id, 'leastRecentReference', reference,
          'leastRecentActivityAt', last_activity_at, 'maxIdleHours', idle_hours::text)
          ORDER BY array_position(ARRAY['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'], severity),
            array_position(ARRAY['OPEN', 'IN_PROGRESS', 'RESOLVED'], status)), '[]'::jsonb)
        FROM triage
      ) END AS "triageSummary",
      ($9 IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM scoped_wave CROSS JOIN counts CROSS JOIN bounds LEFT JOIN page issue ON true ${joinedHistory('bounds.ends_at')}
    ORDER BY issue.created_at DESC, issue.id DESC`,
  [...keys, size + 1, status ?? null, category ?? null, severity ?? null, search ?? null, cursor ?? null, minimum ?? null,
    openedFrom ?? null, openedTo ?? null, activityFrom ?? null, activityTo ?? null, includeIdle || includeTriage,
    minimumIdle ?? null, pendingRole ?? null, includeTriage, target ?? null, targetStatus ?? null, targetBreakdown === '1', asOf ?? null,
    maximumIdle ?? null]);
  if (!rows.length) fail(404, 'Onda de implantação não encontrada nesta filial.', 'ROLLOUT_WAVE_NOT_FOUND');
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de ocorrência desta onda.', 'INVALID_ROLLOUT_SUPPORT_CURSOR');
  const activityFiltered = activityFrom !== undefined || activityTo !== undefined;
  const issues = rows[0].id ? rows.slice(0, size).map(({ counts, triageSummary, cursorFound, reopenCount, lastActivityAt, idleHours,
    pendingRole: nextRole, measuredAt, targetDueAt, targetStatus: issueTargetStatus, targetSummary,
    targetBreakdown: targetGroups, ...issue }) => ({
    ...issue, ...(minimum === undefined ? {} : { reopenCount }),
    ...(activityFiltered || includeIdle ? { lastActivityAt } : {}),
    ...(includeIdle ? { idleHours } : {}),
    ...(pendingRole !== undefined || stageTiming === '1' ? { pendingRole: nextRole } : {}),
    ...(stageTiming === '1' ? { stageMinutes: accumulatedStageMinutes(issue, measuredAt) } : {}),
    ...(target === undefined ? {} : { targetDueAt, targetStatus: issueTargetStatus }),
  })) : [];
  const filters = Object.fromEntries(Object.entries({ status, category, severity, reference: search, cursor: cursor?.toLowerCase(),
    limit: pageLimit === limit ? undefined : size, minimumReopens: minimum,
    openedFrom, openedTo, activityFrom, activityTo, idleHours, minimumIdleHours: minimumIdle, maximumIdleHours: maximumIdle,
    stageTiming, pendingRole, triageSummary,
    targetHours: target, targetStatus, targetBreakdown, asOf })
    .filter(([, value]) => value !== undefined));
  const truncated = rows.length > size;
  return { filters, report: { issues, truncated, counts: rows[0].counts,
    ...(target === undefined ? {} : { targetSummary: rows[0].targetSummary }),
    ...(targetBreakdown === '1' ? { targetBreakdown: rows[0].targetBreakdown } : {}),
    ...(includeTriage ? { triageSummary: rows[0].triageSummary } : {}), ...(truncated ? { nextCursor: issues.at(-1).id } : {}) } };
}

export async function listRolloutSupport(db, actor, waveId, selection) {
  return (await readRolloutSupport(db, actor, waveId, selection)).report;
}

export async function exportRolloutSupport(db, actor, waveId, selection) {
  const { filters, report } = await readRolloutSupport(db, actor, waveId, selection);
  return { schemaVersion: 1, waveId: waveId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function createRolloutSupportIssue(client, actor, waveId, payload) {
  const params = scope(actor, waveId, 'rollout_planner');
  const { category, severity, reference, summary } = payload ?? {};
  if (!categories.includes(category) || !severities.includes(severity)) {
    fail(400, 'Informe a categoria e a gravidade da ocorrência.', 'INVALID_ROLLOUT_SUPPORT_CLASSIFICATION');
  }
  const caseReference = requiredText(reference, 'a referência da ocorrência', 160);
  const issueSummary = requiredText(summary, 'o resumo da ocorrência', 400);
  const cutoverId = await authorizedCutover(client, params);
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_rollout_support_issue
    (id, cutover_id, category, severity, reference, summary, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (cutover_id, lower(reference)) DO NOTHING`, [id, cutoverId, category, severity, caseReference, issueSummary, actor.id]);
  if (!rowCount) fail(409, 'Já existe uma ocorrência com esta referência na onda.', 'ROLLOUT_SUPPORT_DUPLICATE_REFERENCE');
  return getIssue(client, cutoverId, id);
}

export async function actOnRolloutSupportIssue(client, actor, waveId, issueId, payload) {
  const { action, reason, evidenceReference } = payload ?? {};
  const transition = transitions.get(action);
  const params = scope(actor, waveId, transition?.role);
  if (!transition) fail(400, 'Informe uma ação válida para a ocorrência.', 'INVALID_ROLLOUT_SUPPORT_ACTION');
  const id = identifier(issueId);
  const justification = requiredText(reason, 'a justificativa', 400);
  const evidence = action === 'resolve' || evidenceReference !== undefined
    ? requiredText(evidenceReference, 'a referência da evidência', 160) : null;
  const cutoverId = await authorizedCutover(client, params);
  const { rows: [issue] } = await client.query(`SELECT created_by AS "createdBy" FROM erp_rollout_support_issue
    WHERE cutover_id = $1 AND id = $2 FOR UPDATE`, [cutoverId, id]);
  if (!issue) fail(404, 'Ocorrência não encontrada nesta onda.', 'ROLLOUT_SUPPORT_ISSUE_NOT_FOUND');
  const { rows: [latest] } = await client.query(`SELECT sequence, status, actor_id AS "actorId"
    FROM erp_rollout_support_issue_event WHERE issue_id = $1 ORDER BY sequence DESC LIMIT 1`, [id]);
  if ((latest?.status ?? 'OPEN') !== transition.from) {
    fail(409, 'A situação atual não permite esta ação.', 'ROLLOUT_SUPPORT_STATE_CONFLICT');
  }
  if (transition.role === 'rollout_approver' && [issue.createdBy, latest.actorId].includes(actor.id)) {
    fail(403, 'A validação exige um aprovador distinto de quem abriu e resolveu a ocorrência.', 'ROLLOUT_SUPPORT_SEGREGATION_REQUIRED');
  }
  await client.query(`INSERT INTO erp_rollout_support_issue_event
    (issue_id, sequence, action, status, reason, evidence_reference, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [id, (latest?.sequence ?? 0) + 1, action, transition.to, justification, evidence, actor.id]);
  return getIssue(client, cutoverId, id);
}
