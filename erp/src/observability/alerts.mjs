import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const readers = ['operations', 'controller'];
const categories = ['DATABASE', 'HTTP', 'INTEGRATION', 'PROCESS'];
const severities = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const statuses = ['OPEN', 'ACKNOWLEDGED', 'CLOSED'];
const transitions = new Map([['acknowledge', 'OPEN'], ['close', 'ACKNOWLEDGED']]);
const pageSize = 100;
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const statusColumn = `CASE WHEN events.closed THEN 'CLOSED' WHEN events.acknowledged THEN 'ACKNOWLEDGED' ELSE 'OPEN' END`;
const query = `SELECT alert.id, alert.reference, alert.category, alert.severity, alert.summary,
    alert.evidence_reference AS "evidenceReference", alert.created_by AS "createdBy", alert.created_at AS "createdAt",
    ${statusColumn} AS status, COALESCE(events.history, '[]'::jsonb) AS history
  FROM erp_operational_alert alert
  LEFT JOIN LATERAL (
    SELECT bool_or(event.action = 'close') AS closed, bool_or(event.action = 'acknowledge') AS acknowledged,
      jsonb_agg(jsonb_build_object('action', event.action, 'reason', event.reason, 'evidenceReference', event.evidence_reference,
        'actorId', event.actor_id, 'occurredAt', event.occurred_at) ORDER BY event.action) AS history
    FROM erp_operational_alert_event event WHERE event.alert_id = alert.id
  ) events ON true
  WHERE alert.company_id = $1 AND alert.branch_id = $2`;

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

async function getAlert(db, params, id) {
  const { rows: [alert] } = await db.query(`${query} AND alert.id = $3`, [...params, id]);
  if (!alert) fail(404, 'Alerta operacional não encontrado nesta filial.', 'OPERATIONAL_ALERT_NOT_FOUND');
  return alert;
}

export async function listOperationalAlerts(db, actor, { status } = {}) {
  const params = scope(actor);
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe uma situação válida para consultar os alertas.', 'INVALID_OPERATIONAL_ALERT_STATUS');
  }
  const { rows } = await db.query(`${query} AND ($3::text IS NULL OR (${statusColumn}) = $3)
    ORDER BY alert.created_at DESC, alert.id DESC LIMIT $4`, [...params, status ?? null, pageSize + 1]);
  return { alerts: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createOperationalAlert(client, actor, { reference, category, severity, summary, evidenceReference } = {}) {
  const params = scope(actor, ['operations']);
  if (!categories.includes(category) || !severities.includes(severity)) {
    fail(400, 'Informe uma categoria e gravidade válidas.', 'INVALID_OPERATIONAL_ALERT_INPUT');
  }
  const source = requiredText(reference, 'a referência do alerta', 120);
  if (source.toUpperCase().startsWith('AUTO-HTTP-5XX:')) {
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
  if (typeof alertId !== 'string' || !idPattern.test(alertId)) {
    fail(400, 'Informe um identificador de alerta válido.', 'INVALID_OPERATIONAL_ALERT_ID');
  }
  const requiredStatus = transitions.get(action);
  if (!requiredStatus) fail(400, 'Informe ciência ou encerramento.', 'INVALID_OPERATIONAL_ALERT_ACTION');
  const justification = requiredText(reason, 'a justificativa da ação', 400);
  const evidence = action === 'close' || evidenceReference !== undefined
    ? requiredText(evidenceReference, 'a referência da evidência', 160) : null;
  const { rows: [source] } = await client.query(`SELECT created_by FROM erp_operational_alert
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...params, alertId]);
  if (!source) fail(404, 'Alerta operacional não encontrado nesta filial.', 'OPERATIONAL_ALERT_NOT_FOUND');
  if (source.created_by === actor.id) fail(403, 'A decisão exige um responsável independente.', 'OPERATIONAL_ALERT_SEGREGATION');

  const alert = await getAlert(client, params, alertId);
  if (alert.status !== requiredStatus) fail(409, 'O alerta ainda não está na situação exigida para esta ação.', 'OPERATIONAL_ALERT_STATE');
  await client.query(`INSERT INTO erp_operational_alert_event
    (alert_id, alert_created_by, action, actor_id, reason, evidence_reference) VALUES ($1,$2,$3,$4,$5,$6)`,
  [alertId, source.created_by, action, actor.id, justification, evidence]);
  return getAlert(client, params, alertId);
}
