import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const readers = ['operations', 'controller'];
const categories = ['DATABASE', 'HTTP', 'INTEGRATION', 'PROCESS'];
const severities = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const statuses = ['OPEN', 'ACKNOWLEDGED', 'CLOSED'];
const ageBands = ['UNDER_24H', 'FROM_24H_TO_72H', 'AT_LEAST_72H'];
const transitions = new Map([['acknowledge', 'OPEN'], ['close', 'ACKNOWLEDGED']]);
const pageSize = 100;
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const statusColumn = `CASE
    WHEN EXISTS (SELECT 1 FROM erp_operational_alert_event WHERE alert_id = alert.id AND action = 'close') THEN 'CLOSED'
    WHEN EXISTS (SELECT 1 FROM erp_operational_alert_event WHERE alert_id = alert.id AND action = 'acknowledge') THEN 'ACKNOWLEDGED'
    ELSE 'OPEN' END`;
const alertColumns = `alert.id, alert.reference, alert.category, alert.severity, alert.summary,
    alert.evidence_reference AS "evidenceReference", alert.created_by AS "createdBy", alert.created_at AS "createdAt"`;
const alertClock = parameter => `SELECT cutoff, coalesce(cutoff - interval '1 microsecond', statement_timestamp()) AS measured_at
  FROM (SELECT ((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff) boundary`;
const boundedEvents = `CROSS JOIN clock
  LEFT JOIN erp_operational_alert_event acknowledgment ON acknowledgment.alert_id = alert.id AND acknowledgment.action = 'acknowledge'
    AND (clock.cutoff IS NULL OR acknowledgment.occurred_at < clock.cutoff)
  LEFT JOIN erp_operational_alert_event closure ON closure.alert_id = alert.id AND closure.action = 'close'
    AND (clock.cutoff IS NULL OR closure.occurred_at < clock.cutoff)`;
const boundedStatus = `CASE WHEN closure.occurred_at IS NOT NULL THEN 'CLOSED'
  WHEN acknowledgment.occurred_at IS NOT NULL THEN 'ACKNOWLEDGED' ELSE 'OPEN' END AS status`;
const stageAgeColumn = `CASE WHEN closure.occurred_at IS NULL THEN greatest(0, floor(extract(epoch FROM
  clock.measured_at - coalesce(acknowledgment.occurred_at, alert.created_at)) / 3600))::int END AS "stageAgeHours"`;
const alertHistory = `COALESCE((SELECT jsonb_agg(jsonb_build_object('action', event.action, 'reason', event.reason, 'evidenceReference', event.evidence_reference,
        'actorId', event.actor_id, 'occurredAt', event.occurred_at) ORDER BY event.action)
    FROM erp_operational_alert_event event WHERE event.alert_id = alert.id
      AND (clock.cutoff IS NULL OR event.occurred_at < clock.cutoff)), '[]'::jsonb) AS history`;
const query = `WITH clock AS (${alertClock('$4')})
  SELECT ${alertColumns}, ${boundedStatus}, ${stageAgeColumn}, ${alertHistory}
  FROM erp_operational_alert alert ${boundedEvents}
  WHERE alert.company_id = $1 AND alert.branch_id = $2
    AND (clock.cutoff IS NULL OR alert.created_at < clock.cutoff)`;

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos alertas operacionais.', 'OPERATIONAL_ALERT_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_OPERATIONAL_ALERT_INPUT');
  }
  return value.trim();
}

async function getAlert(db, params, id, asOf) {
  const { rows: [alert] } = await db.query(`${query} AND alert.id = $3`, [...params, id, asOf ?? null]);
  if (!alert) fail(404, 'Alerta operacional não encontrado nesta filial.', 'OPERATIONAL_ALERT_NOT_FOUND');
  return alert;
}

function validateAlertId(id) {
  if (typeof id !== 'string' || !idPattern.test(id)) {
    fail(400, 'Informe um identificador de alerta válido.', 'INVALID_OPERATIONAL_ALERT_ID');
  }
}

function validateAlertCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_OPERATIONAL_ALERT_CUTOFF');
  }
}

function validateAlertActions(alertActions) {
  if (alertActions !== undefined && alertActions !== '1') {
    fail(400, 'Use alertActions=1 para consultar as ações do alerta.', 'INVALID_OPERATIONAL_ALERT_ACTIONS');
  }
}

function alertActionBlocker(actor, alert, action, asOf) {
  if (asOf !== undefined) return 'OPERATIONAL_ALERT_HISTORICAL_READ_ONLY';
  if (actor.role !== 'controller') return 'OPERATIONAL_ALERT_ACCESS_DENIED';
  if (alert.createdBy === actor.id) return 'OPERATIONAL_ALERT_SEGREGATION';
  return alert.status === transitions.get(action) ? null : 'OPERATIONAL_ALERT_STATE';
}

function describeAlertActions(actor, alert, asOf) {
  return Object.fromEntries([...transitions.keys()].map(action => {
    const blocker = alertActionBlocker(actor, alert, action, asOf);
    return [action, { allowed: blocker === null, blocker }];
  }));
}

async function readOperationalAlerts(db, actor, {
  status, category, severity, reference, ageBand, minStageHours, createdFrom, createdTo, closedFrom, closedTo,
  acknowledgedFrom, acknowledgedTo, maxStageHours, resolutionTargetMinutes, resolutionTargetStatus, asOf, alertActions, cursor, limit = pageSize,
} = {}) {
  const params = scope(actor);
  validateAlertCutoff(asOf);
  validateAlertActions(alertActions);
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom)) || (createdTo !== undefined && !isBusinessDate(createdTo))
    || (createdFrom && createdTo && createdFrom > createdTo)) {
    fail(400, 'Informe datas inicial e final de registro válidas e em ordem.', 'INVALID_OPERATIONAL_ALERT_CREATION_RANGE');
  }
  if ((closedFrom !== undefined && !isBusinessDate(closedFrom)) || (closedTo !== undefined && !isBusinessDate(closedTo))
    || (closedFrom && closedTo && closedFrom > closedTo)) {
    fail(400, 'Informe datas inicial e final de encerramento válidas e em ordem.', 'INVALID_OPERATIONAL_ALERT_CLOSURE_RANGE');
  }
  if ((acknowledgedFrom !== undefined && !isBusinessDate(acknowledgedFrom))
    || (acknowledgedTo !== undefined && !isBusinessDate(acknowledgedTo))
    || (acknowledgedFrom && acknowledgedTo && acknowledgedFrom > acknowledgedTo)) {
    fail(400, 'Informe datas inicial e final de reconhecimento válidas e em ordem.', 'INVALID_OPERATIONAL_ALERT_ACKNOWLEDGMENT_RANGE');
  }
  const closureDated = closedFrom !== undefined || closedTo !== undefined;
  const acknowledgmentDated = acknowledgedFrom !== undefined || acknowledgedTo !== undefined;
  const dated = closureDated || acknowledgmentDated || createdFrom !== undefined || createdTo !== undefined || asOf !== undefined;
  const target = typeof resolutionTargetMinutes === 'string' && /^[1-9]\d{0,5}$/.test(resolutionTargetMinutes)
    ? Number(resolutionTargetMinutes) : resolutionTargetMinutes;
  if (target !== undefined && (!Number.isInteger(target) || target < 1 || target > 525600)) {
    fail(400, 'Informe uma meta de resolução entre 1 e 525600 minutos.', 'INVALID_OPERATIONAL_ALERT_RESOLUTION_TARGET');
  }
  if (resolutionTargetStatus !== undefined && (target === undefined || !['WITHIN', 'EXCEEDED'].includes(resolutionTargetStatus))) {
    fail(400, 'Selecione alertas dentro ou acima da meta e informe a meta de resolução.', 'INVALID_OPERATIONAL_ALERT_RESOLUTION_STATUS');
  }
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe uma situação válida para consultar os alertas.', 'INVALID_OPERATIONAL_ALERT_STATUS');
  }
  if (category !== undefined && !categories.includes(category)) {
    fail(400, 'Informe uma categoria válida para consultar os alertas.', 'INVALID_OPERATIONAL_ALERT_CATEGORY');
  }
  if (severity !== undefined && !severities.includes(severity)) {
    fail(400, 'Informe uma gravidade válida para consultar os alertas.', 'INVALID_OPERATIONAL_ALERT_SEVERITY');
  }
  if (ageBand !== undefined && !ageBands.includes(ageBand)) {
    fail(400, 'Informe uma faixa de idade válida para consultar os alertas.', 'INVALID_OPERATIONAL_ALERT_AGE_BAND');
  }
  const minimum = typeof minStageHours === 'string' && /^(?:0|[1-9]\d{0,4})$/.test(minStageHours) ? Number(minStageHours) : minStageHours;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 87600)) {
    fail(400, 'Informe um mínimo de 0 a 87600 horas completas na etapa.', 'INVALID_OPERATIONAL_ALERT_MIN_STAGE_HOURS');
  }
  const maximum = typeof maxStageHours === 'string' && /^(?:0|[1-9]\d{0,4})$/.test(maxStageHours) && maxStageHours.trim() === maxStageHours
    ? Number(maxStageHours) : maxStageHours;
  if (maximum !== undefined && (!Number.isInteger(maximum) || maximum < (minimum ?? 0) || maximum > 87600)) {
    fail(400, 'Informe um máximo de até 87600 horas completas na etapa e igual ou maior que o mínimo.', 'INVALID_OPERATIONAL_ALERT_MAX_STAGE_HOURS');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !idPattern.test(cursor))) {
    fail(400, 'Informe um cursor válido para a fila de alertas.', 'INVALID_OPERATIONAL_ALERT_CURSOR');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 alertas.', 'INVALID_OPERATIONAL_ALERT_LIMIT');
  }
  const search = reference === undefined ? undefined : requiredText(reference, 'a referência do alerta', 120);
  const { rows: [report] } = await db.query(`WITH clock AS (${alertClock('$18')}), scoped AS (
      SELECT alert.id, alert.created_at, alert.category, alert.severity, ${boundedStatus}, ${stageAgeColumn},
        CASE WHEN closure.occurred_at IS NOT NULL THEN
          greatest(0, extract(epoch FROM closure.occurred_at - alert.created_at) / 60)
        END AS resolution_minutes,
        CASE WHEN acknowledgment.occurred_at IS NOT NULL THEN
          greatest(0, extract(epoch FROM acknowledgment.occurred_at - alert.created_at) / 60)
        END AS acknowledgment_minutes,
        CASE WHEN alert.created_at > clock.measured_at - interval '24 hours' THEN 'UNDER_24H'
          WHEN alert.created_at > clock.measured_at - interval '72 hours' THEN 'FROM_24H_TO_72H'
          ELSE 'AT_LEAST_72H' END AS "ageBand"
      FROM erp_operational_alert alert ${boundedEvents}
      WHERE alert.company_id = $1 AND alert.branch_id = $2
        AND (clock.cutoff IS NULL OR alert.created_at < clock.cutoff)
        AND ($7::text IS NULL OR strpos(lower(alert.reference), lower($7)) > 0)
        AND ($11::date IS NULL OR alert.created_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
        AND ($12::date IS NULL OR alert.created_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($13::date IS NULL OR closure.occurred_at >= ($13::date::timestamp AT TIME ZONE 'UTC'))
        AND ($14::date IS NULL OR closure.occurred_at < (($14::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($19::date IS NULL OR acknowledgment.occurred_at >= ($19::date::timestamp AT TIME ZONE 'UTC'))
        AND ($20::date IS NULL OR acknowledgment.occurred_at < (($20::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), eligible AS (
      SELECT * FROM scoped WHERE ($3::text IS NULL OR status = $3)
        AND ($4::text IS NULL OR category = $4)
        AND ($5::text IS NULL OR severity = $5)
        AND ($8::text IS NULL OR "ageBand" = $8)
        AND ($10::int IS NULL OR "stageAgeHours" >= $10)
        AND ($21::int IS NULL OR "stageAgeHours" <= $21)
    ), filtered AS (
      SELECT * FROM eligible WHERE $17::text IS NULL
        OR ($17 = 'WITHIN' AND resolution_minutes <= $16)
        OR ($17 = 'EXCEEDED' AND resolution_minutes > $16)
    ), buckets AS (
      SELECT category, severity, "ageBand", count(*) AS count
      FROM filtered WHERE status <> 'CLOSED' GROUP BY category, severity, "ageBand"
    ), status_counts AS (
      SELECT status, count(*)::text AS count FROM filtered
      WHERE $11::date IS NOT NULL OR $12::date IS NOT NULL OR $15::boolean OR $18::date IS NOT NULL
        OR $19::date IS NOT NULL OR $20::date IS NOT NULL GROUP BY status
    ), target_counts AS (
      SELECT severity, count(*) FILTER (WHERE resolution_minutes <= $16) AS within_count,
        count(*) FILTER (WHERE resolution_minutes > $16) AS exceeded_count
      FROM eligible WHERE $16::integer IS NOT NULL AND resolution_minutes IS NOT NULL
      GROUP BY severity
    ), anchor AS (
      SELECT created_at, id FROM erp_operational_alert WHERE company_id = $1 AND branch_id = $2 AND id = $9
        AND (($17::text IS NULL AND $18::date IS NULL AND $19::date IS NULL AND $20::date IS NULL)
          OR EXISTS (SELECT 1 FROM filtered WHERE id = $9))
    ), page AS (
      SELECT * FROM filtered
      WHERE $9::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY created_at DESC, id DESC LIMIT $6
    ), details AS (
      SELECT ${alertColumns}, page.status, page."stageAgeHours", ${alertHistory},
        CASE WHEN $16::integer IS NOT NULL AND page.resolution_minutes IS NOT NULL THEN
          CASE WHEN page.resolution_minutes <= $16 THEN 'WITHIN' ELSE 'EXCEEDED' END
        END AS "resolutionTargetStatus"
      FROM page JOIN erp_operational_alert alert ON alert.id = page.id CROSS JOIN clock
    )
    SELECT ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $17::text IS NOT NULL THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
      coalesce((SELECT jsonb_agg(to_jsonb(details) ORDER BY "createdAt" DESC, id DESC) FROM details), '[]'::jsonb) AS alerts,
      coalesce((SELECT jsonb_object_agg(status, count) FROM status_counts), '{}'::jsonb) AS "statusCounts",
      CASE WHEN $15::boolean THEN (SELECT jsonb_build_object('count', count(*)::text,
        'minimumMinutes', floor(min(resolution_minutes))::text, 'maximumMinutes', floor(max(resolution_minutes))::text,
        'averageMinutes', floor(avg(resolution_minutes))::text) FROM filtered) END AS "resolution",
      CASE WHEN $19::date IS NOT NULL OR $20::date IS NOT NULL THEN (SELECT jsonb_build_object('count', count(*)::text,
        'minimumMinutes', floor(min(acknowledgment_minutes))::text, 'maximumMinutes', floor(max(acknowledgment_minutes))::text,
        'averageMinutes', floor(avg(acknowledgment_minutes))::text) FROM filtered) END AS acknowledgment,
      CASE WHEN $16::integer IS NOT NULL THEN (SELECT jsonb_build_object('minutes', $16::integer,
        'withinCount', coalesce(sum(within_count), 0)::text,
        'exceededCount', coalesce(sum(exceeded_count), 0)::text,
        'bySeverity', coalesce(jsonb_agg(jsonb_build_object('severity', severity, 'withinCount', within_count::text,
          'exceededCount', exceeded_count::text) ORDER BY severity), '[]'::jsonb)
      ) FROM target_counts) END AS "resolutionTarget",
      (SELECT jsonb_build_object('pendingCount', coalesce(sum(count), 0)::text, 'groups',
        coalesce(jsonb_agg(jsonb_build_object('category', category, 'severity', severity, 'ageBand', "ageBand", 'count', count::text)
          ORDER BY category, severity, "ageBand"), '[]'::jsonb)) FROM buckets) AS summary`,
  [...params, status ?? null, category ?? null, severity ?? null, size + 1, search ?? null, ageBand ?? null, cursor ?? null, minimum ?? null,
    createdFrom ?? null, createdTo ?? null, closedFrom ?? null, closedTo ?? null, closureDated, target ?? null,
    resolutionTargetStatus ?? null, asOf ?? null, acknowledgedFrom ?? null, acknowledgedTo ?? null, maximum ?? null]);
  if (!report.cursorFound) fail(400, 'Informe um cursor de alerta do recorte desta filial.', 'INVALID_OPERATIONAL_ALERT_CURSOR');
  const alerts = report.alerts.slice(0, size).map(({ resolutionTargetStatus, ...alert }) => ({
    ...alert, createdAt: new Date(alert.createdAt), ...(target === undefined ? {} : { resolutionTargetStatus }),
    ...(alertActions === '1' ? { alertActions: describeAlertActions(actor, alert, asOf) } : {}),
  }));
  const truncated = report.alerts.length > size;
  const filters = { status: status ?? null, limit: size,
    ...Object.fromEntries(Object.entries({ category, severity, reference: search, ageBand, minStageHours: minimum, maxStageHours: maximum, createdFrom, createdTo,
      closedFrom, closedTo, acknowledgedFrom, acknowledgedTo, resolutionTargetMinutes: target, resolutionTargetStatus, asOf, alertActions,
      cursor: cursor?.toLowerCase() })
      .filter(([, value]) => value !== undefined)) };
  const statusCounts = Object.fromEntries(statuses.map(key => [key, report.statusCounts[key] ?? '0']));
  return { filters, report: { alerts, truncated, summary: report.summary, ...(dated ? { statusCounts } : {}),
    ...(closureDated ? { resolution: report.resolution } : {}),
    ...(acknowledgmentDated ? { acknowledgment: report.acknowledgment } : {}),
    ...(resolutionTargetStatus === undefined ? {} : { filteredCount: report.filteredCount }),
    ...(target === undefined ? {} : { resolutionTarget: report.resolutionTarget }),
    ...(truncated ? { nextCursor: alerts.at(-1).id } : {}) } };
}

export async function listOperationalAlerts(db, actor, selection) {
  return (await readOperationalAlerts(db, actor, selection)).report;
}

export async function exportOperationalAlerts(db, actor, selection) {
  const { report, filters } = await readOperationalAlerts(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}

export async function exportOperationalAlert(db, actor, alertId, { asOf, alertActions } = {}) {
  const params = scope(actor);
  validateAlertId(alertId);
  validateAlertCutoff(asOf);
  validateAlertActions(alertActions);
  const alert = await getAlert(db, params, alertId, asOf);
  return { schemaVersion: 1, ...(asOf === undefined ? {} : { asOf }), alert: { ...alert,
    ...(alertActions === '1' ? { alertActions: describeAlertActions(actor, alert, asOf) } : {}) } };
}

export async function createOperationalAlert(client, actor, { reference, category, severity, summary, evidenceReference } = {}) {
  const params = scope(actor, ['operations']);
  if (!categories.includes(category) || !severities.includes(severity)) {
    fail(400, 'Informe uma categoria e gravidade válidas.', 'INVALID_OPERATIONAL_ALERT_INPUT');
  }
  const source = requiredText(reference, 'a referência do alerta', 120);
  if (/^AUTO-(HTTP-5XX|INTEGRATION):/i.test(source)) {
    fail(400, 'Use uma referência própria para alertas registrados pela operação.', 'OPERATIONAL_ALERT_AUTOMATIC_REFERENCE');
  }
  const description = requiredText(summary, 'o resumo do sintoma', 400);
  const evidence = requiredText(evidenceReference, 'a referência da observação', 160);
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_operational_alert
    (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING`,
  [id, ...params, source, category, severity, description, evidence, actor.id]);
  if (!rowCount) fail(409, 'Já existe um alerta com esta referência na filial.', 'OPERATIONAL_ALERT_DUPLICATE');
  return getAlert(client, params, id);
}

export async function actOnOperationalAlert(client, actor, alertId, { action, reason, evidenceReference } = {}) {
  const params = scope(actor, ['controller']);
  validateAlertId(alertId);
  if (!transitions.has(action)) fail(400, 'Informe ciência ou encerramento.', 'INVALID_OPERATIONAL_ALERT_ACTION');
  const justification = requiredText(reason, 'a justificativa da ação', 400);
  const evidence = action === 'close' || evidenceReference !== undefined
    ? requiredText(evidenceReference, 'a referência da evidência', 160) : null;
  const { rows: [source] } = await client.query(`SELECT created_by FROM erp_operational_alert
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...params, alertId]);
  if (!source) fail(404, 'Alerta operacional não encontrado nesta filial.', 'OPERATIONAL_ALERT_NOT_FOUND');
  const alert = await getAlert(client, params, alertId);
  const blocker = alertActionBlocker(actor, alert, action);
  if (blocker === 'OPERATIONAL_ALERT_SEGREGATION') fail(403, 'A decisão exige um responsável independente.', blocker);
  if (blocker === 'OPERATIONAL_ALERT_STATE') fail(409, 'O alerta ainda não está na situação exigida para esta ação.', blocker);
  await client.query(`INSERT INTO erp_operational_alert_event
    (alert_id, alert_created_by, action, actor_id, reason, evidence_reference) VALUES ($1,$2,$3,$4,$5,$6)`,
  [alertId, source.created_by, action, actor.id, justification, evidence]);
  return getAlert(client, params, alertId);
}
