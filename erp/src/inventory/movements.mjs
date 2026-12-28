import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const movementId = /^[1-9][0-9]{0,18}$/;
const sourceTypePattern = /^[a-z][a-z0-9_]{0,79}$/;
const sourceIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const movementEffects = ['ON_HAND_ONLY', 'RESERVED_ONLY', 'BOTH', 'NONE'];
const availableDirections = ['INCREASE', 'DECREASE', 'UNCHANGED'];
const availableDirectionFilter = `($14::text IS NULL OR $14 = CASE
  WHEN on_hand_delta > reserved_delta THEN 'INCREASE'
  WHEN on_hand_delta < reserved_delta THEN 'DECREASE'
  ELSE 'UNCHANGED'
END)`;
const effectFilter = `($12::text IS NULL OR $12 = CASE
  WHEN on_hand_delta <> 0 AND reserved_delta <> 0 THEN 'BOTH'
  WHEN on_hand_delta <> 0 THEN 'ON_HAND_ONLY'
  WHEN reserved_delta <> 0 THEN 'RESERVED_ONLY'
  ELSE 'NONE'
END)`;

const history = `
WITH zone AS (
  SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
              ELSE COALESCE(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                                                  THEN 'America/Sao_Paulo' ELSE 'UTC' END)
         END AS time_zone
  FROM erp_branch branch
  LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2
), bounds AS (
  SELECT time_zone, ($4::date::timestamp AT TIME ZONE time_zone) AS starts_at,
         (($5::date + 1)::timestamp AT TIME ZONE time_zone) AS ends_at
  FROM zone
), balances AS (
  SELECT id, occurred_at, source_type, source_id, on_hand_delta, reserved_delta,
         sum(on_hand_delta) OVER movement_order AS on_hand_after,
         sum(reserved_delta) OVER movement_order AS reserved_after
  FROM erp_stock_movement
  WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND ($6::bigint IS NULL OR id < $6)
  WINDOW movement_order AS (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
), page AS (
  SELECT id AS sort_id, id::text AS id, occurred_at AS "occurredAt", source_type AS "sourceType", source_id AS "sourceId",
         on_hand_delta::text AS "onHandDelta", reserved_delta::text AS "reservedDelta", on_hand_after::text AS "onHandAfter",
         reserved_after::text AS "reservedAfter", (on_hand_after - reserved_after)::text AS "availableAfter"
  FROM balances CROSS JOIN bounds
  WHERE occurred_at >= starts_at AND occurred_at < ends_at
    AND ($8::text IS NULL OR source_type = $8) AND ($9::uuid IS NULL OR source_id = $9)
    AND ${effectFilter} AND ${availableDirectionFilter}
  ORDER BY sort_id DESC LIMIT $7
), totals AS (
  SELECT grouping(source_type) AS total, source_type AS "sourceType", count(*)::text AS count,
         coalesce(sum(on_hand_delta), 0)::text AS "onHandDelta", coalesce(sum(reserved_delta), 0)::text AS "reservedDelta",
         (coalesce(sum(on_hand_delta), 0) - coalesce(sum(reserved_delta), 0))::text AS "availableDelta",
         CASE WHEN $13::boolean AND grouping(source_type) = 1 THEN jsonb_build_object(
           'onHand', jsonb_build_object(
             'increase', coalesce(sum(on_hand_delta) FILTER (WHERE $13 AND on_hand_delta > 0), 0)::text,
             'decrease', (-coalesce(sum(on_hand_delta) FILTER (WHERE $13 AND on_hand_delta < 0), 0))::text),
           'reserved', jsonb_build_object(
             'increase', coalesce(sum(reserved_delta) FILTER (WHERE $13 AND reserved_delta > 0), 0)::text,
             'decrease', (-coalesce(sum(reserved_delta) FILTER (WHERE $13 AND reserved_delta < 0), 0))::text),
           'available', jsonb_build_object(
             'increase', coalesce(sum(on_hand_delta::numeric - reserved_delta) FILTER (WHERE $13 AND on_hand_delta > reserved_delta), 0)::text,
             'decrease', (-coalesce(sum(on_hand_delta::numeric - reserved_delta) FILTER (WHERE $13 AND on_hand_delta < reserved_delta), 0))::text)
         ) END AS gross
  FROM erp_stock_movement CROSS JOIN bounds
  WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND occurred_at >= starts_at AND occurred_at < ends_at
    AND ($8::text IS NULL OR source_type = $8) AND ($9::uuid IS NULL OR source_id = $9)
    AND ${effectFilter} AND ${availableDirectionFilter}
  GROUP BY GROUPING SETS ((source_type), ())
), period_position AS (
  SELECT coalesce(sum(on_hand_delta) FILTER (WHERE occurred_at < starts_at), 0)::text AS "openingOnHand",
         coalesce(sum(reserved_delta) FILTER (WHERE occurred_at < starts_at), 0)::text AS "openingReserved",
         coalesce(sum(on_hand_delta), 0)::text AS "closingOnHand",
         coalesce(sum(reserved_delta), 0)::text AS "closingReserved"
  FROM erp_stock_movement CROSS JOIN bounds
  WHERE $11::boolean AND company_id = $1 AND branch_id = $2 AND sku = $3 AND occurred_at < ends_at
), current_position AS (
  SELECT position.on_hand, position.reserved, ledger.on_hand AS ledger_on_hand, ledger.reserved AS ledger_reserved
  FROM erp_stock_position position
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(on_hand_delta), 0) AS on_hand, coalesce(sum(reserved_delta), 0) AS reserved
    FROM erp_stock_movement
    WHERE company_id = position.company_id AND branch_id = position.branch_id AND sku = position.sku
  ) ledger
  WHERE $10::boolean AND position.company_id = $1 AND position.branch_id = $2 AND position.sku = $3
)
SELECT time_zone AS "timeZone",
       (SELECT (to_jsonb(totals) - ARRAY['total', 'sourceType', 'gross']) || jsonb_build_object('bySource',
         coalesce((SELECT jsonb_agg(to_jsonb(origin) - ARRAY['total', 'gross'] ORDER BY origin."sourceType" COLLATE "C")
                   FROM totals origin WHERE origin.total = 0), '[]')) FROM totals WHERE total = 1) AS summary,
       (SELECT gross FROM totals WHERE total = 1) AS "grossFlows",
       coalesce((SELECT jsonb_agg(to_jsonb(page) - 'sort_id' ORDER BY sort_id DESC) FROM page), '[]') AS movements,
       (SELECT jsonb_build_object(
         'status', CASE WHEN on_hand = ledger_on_hand AND reserved = ledger_reserved THEN 'MATCHED' ELSE 'DIVERGENT' END,
         'recorded', jsonb_build_object('onHand', on_hand::text, 'reserved', reserved::text, 'available', (on_hand - reserved)::text),
         'ledger', jsonb_build_object('onHand', ledger_on_hand::text, 'reserved', ledger_reserved::text,
           'available', (ledger_on_hand - ledger_reserved)::text),
         'difference', jsonb_build_object('onHand', (on_hand - ledger_on_hand)::text, 'reserved', (reserved - ledger_reserved)::text,
           'available', ((on_hand::numeric - reserved) - (ledger_on_hand - ledger_reserved))::text)
       ) FROM current_position) AS "positionCheck",
       CASE WHEN $11 THEN (SELECT to_jsonb(period_position) FROM period_position) END AS "periodPosition"
FROM bounds
`;

function periodBalances({ openingOnHand, openingReserved, closingOnHand, closingReserved }) {
  const values = (onHand, reserved) => ({ onHand, reserved, available: String(BigInt(onHand) - BigInt(reserved)) });
  return { opening: values(openingOnHand, openingReserved), closing: values(closingOnHand, closingReserved),
    movement: values(String(BigInt(closingOnHand) - BigInt(openingOnHand)), String(BigInt(closingReserved) - BigInt(openingReserved))) };
}

export async function listStockMovements(db, actor,
  { sku, from, to, sourceType, sourceId, effect, availableDirection, cursor, limit = 50, checkPosition, checkPeriod, grossFlows } = {}) {
  if (!['warehouse', 'controller'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso ao histórico de estoque.', 'STOCK_HISTORY_ACCESS_DENIED');
  }
  const code = typeof sku === 'string' ? sku.trim() : '';
  const pageSize = typeof limit === 'number' || (typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit)) ? Number(limit) : NaN;
  if (!skuPattern.test(code) || !isBusinessDate(from) || !isBusinessDate(to) || from > to
    || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    fail(400, 'Informe um SKU, datas válidas em ordem e um limite de 1 a 100.', 'INVALID_STOCK_HISTORY_FILTERS');
  }
  if ((sourceType !== undefined && (typeof sourceType !== 'string' || !sourceTypePattern.test(sourceType) || sourceType.trim() !== sourceType))
    || (sourceId !== undefined && (typeof sourceId !== 'string' || sourceId.length !== 36 || !sourceIdPattern.test(sourceId)))) {
    fail(400, 'Informe um código de origem e uma referência UUID válidos para filtrar os movimentos.', 'INVALID_STOCK_HISTORY_SOURCE');
  }
  if (effect !== undefined && !movementEffects.includes(effect)) {
    fail(400, 'Selecione um efeito válido para filtrar os movimentos.', 'INVALID_STOCK_HISTORY_EFFECT');
  }
  if (availableDirection !== undefined && !availableDirections.includes(availableDirection)) {
    fail(400, 'Selecione uma direção válida para a variação do disponível.', 'INVALID_STOCK_HISTORY_AVAILABLE_DIRECTION');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !movementId.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Cursor do histórico de estoque inválido.', 'INVALID_STOCK_HISTORY_CURSOR');
  }
  if (checkPosition !== undefined && checkPosition !== '1') {
    fail(400, 'Use checkPosition=1 para conferir a posição atual.', 'INVALID_STOCK_HISTORY_POSITION_CHECK');
  }
  if (checkPeriod !== undefined && checkPeriod !== '1') {
    fail(400, 'Use checkPeriod=1 para consultar os saldos do período.', 'INVALID_STOCK_HISTORY_PERIOD_CHECK');
  }
  if (grossFlows !== undefined && grossFlows !== '1') {
    fail(400, 'Use grossFlows=1 para consultar entradas e saídas brutas.', 'INVALID_STOCK_HISTORY_GROSS_FLOWS');
  }
  const { rows: [snapshot] } = await db.query(history,
    [actor.companyId, actor.branchId, code, from, to, cursor ?? null, pageSize + 1, sourceType ?? null, sourceId ?? null,
      checkPosition === '1', checkPeriod === '1', effect ?? null, grossFlows === '1', availableDirection ?? null]);
  if (!snapshot) fail(404, 'Filial não encontrada no escopo do perfil.', 'STOCK_HISTORY_BRANCH_NOT_FOUND');
  const movements = snapshot.movements.slice(0, pageSize);
  return { sku: code, from, to, timeZone: snapshot.timeZone, summary: snapshot.summary, movements,
    ...(sourceType === undefined ? {} : { sourceType }), ...(sourceId === undefined ? {} : { sourceId: sourceId.toLowerCase() }),
    ...(effect === undefined ? {} : { effect }),
    ...(availableDirection === undefined ? {} : { availableDirection }),
    ...(grossFlows === '1' ? { grossFlows: snapshot.grossFlows } : {}),
    ...(checkPosition === '1' ? { positionCheck: snapshot.positionCheck ?? { status: 'NO_POSITION' } } : {}),
    ...(checkPeriod === '1' ? { periodBalances: periodBalances(snapshot.periodPosition) } : {}),
    nextCursor: snapshot.movements.length > pageSize ? movements.at(-1).id : null };
}

export async function exportStockMovements(db, actor, filters) {
  const report = await listStockMovements(db, actor, filters);
  return { schemaVersion: 1, ...report };
}
