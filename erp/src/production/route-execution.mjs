import { fail } from '../platform/errors.mjs';

const readers = ['manufacturing_planner', 'manufacturing_manager', 'production_operator', 'warehouse', 'controller'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pageSize = 50;
const columns = `id::text AS id, step_sequence AS "stepSequence", actual_minutes AS "actualMinutes", reference, reason,
  recorded_by AS "recordedBy", recorded_at AS "recordedAt"`;

function scope(actor, orderId, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso aos tempos de fabricação.', 'ROUTE_EXECUTION_ACCESS_DENIED');
  if (typeof orderId !== 'string' || !uuid.test(orderId)) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  return [actor.companyId, actor.branchId, orderId];
}

function isText(value, max) {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= max && !value.includes('\0');
}

export async function getRouteExecution(db, actor, orderId, { cursor } = {}) {
  const parameters = scope(actor, orderId, readers);
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Cursor dos apontamentos inválido.', 'INVALID_ROUTE_EXECUTION_CURSOR');
  }
  const { rows: [record] } = await db.query(
    `WITH scoped_order AS (
       SELECT id, routing_snapshot FROM erp_production_order WHERE company_id = $1 AND branch_id = $2 AND id = $3
     ), execution AS (
       SELECT event.* FROM erp_production_route_execution event JOIN scoped_order ON scoped_order.id = event.order_id
     ), totals AS (
       SELECT step_sequence AS "sequence", sum(actual_minutes)::text AS "actualMinutes", count(*)::text AS "entryCount"
       FROM execution GROUP BY step_sequence
     ), page AS (
       SELECT ${columns}, id AS sort_id FROM execution WHERE ($4::bigint IS NULL OR id < $4) ORDER BY sort_id DESC LIMIT $5
     )
     SELECT order_row.routing_snapshot AS routing,
       coalesce((SELECT jsonb_agg(to_jsonb(totals)) FROM totals), '[]') AS totals,
       coalesce((SELECT jsonb_agg(to_jsonb(page) - 'sort_id' ORDER BY sort_id DESC) FROM page), '[]') AS entries
     FROM scoped_order order_row`, [...parameters, cursor ?? null, pageSize + 1],
  );
  if (!record) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  const totals = new Map(record.totals.map(item => [item.sequence, item]));
  const steps = (record.routing?.steps ?? []).map(step => ({
    ...step, actualMinutes: '0', entryCount: '0', ...totals.get(step.sequence),
  }));
  const entries = record.entries.slice(0, pageSize);
  return { routingRevision: record.routing?.revision ?? null, steps, entries,
    nextCursor: record.entries.length > pageSize ? entries.at(-1).id : null };
}

export async function recordRouteExecution(client, actor, orderId, { stepSequence, actualMinutes, reference, reason } = {}) {
  const parameters = scope(actor, orderId, ['production_operator']);
  if (!Number.isInteger(stepSequence) || stepSequence < 1 || stepSequence > 50 ||
      !Number.isInteger(actualMinutes) || actualMinutes < 1 || actualMinutes > 10080 ||
      !isText(reference, 100) || !isText(reason, 400)) {
    fail(400, 'Informe etapa, minutos inteiros entre 1 e 10080, referência e justificativa.', 'INVALID_ROUTE_EXECUTION');
  }
  const { rows: [order] } = await client.query(
    `SELECT status, created_by, released_by, routing_snapshot FROM erp_production_order
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, parameters,
  );
  if (!order) fail(404, 'Ordem de produção não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  if (order.status !== 'RELEASED') fail(409, 'A ordem precisa estar liberada para apontar tempos.', 'ROUTE_EXECUTION_ORDER_NOT_RELEASED');
  if ([order.created_by, order.released_by].includes(actor.id)) {
    fail(403, 'O apontamento exige operador distinto do criador e de quem liberou a ordem.', 'PRODUCTION_SEGREGATION');
  }
  if (!order.routing_snapshot?.steps.some(step => step.sequence === stepSequence)) {
    fail(409, 'A etapa precisa constar no roteiro congelado da ordem.', 'ROUTE_EXECUTION_STEP_UNAVAILABLE');
  }
  const { rows: [entry] } = await client.query(
    `INSERT INTO erp_production_route_execution (order_id, step_sequence, actual_minutes, reference, reason, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (order_id, lower(reference)) DO NOTHING RETURNING ${columns}`,
    [orderId, stepSequence, actualMinutes, reference.trim(), reason.trim(), actor.id],
  );
  if (!entry) fail(409, 'A referência já foi usada nesta ordem.', 'DUPLICATE_ROUTE_EXECUTION_REFERENCE');
  return { ...entry, recordedAt: entry.recordedAt.toISOString() };
}
