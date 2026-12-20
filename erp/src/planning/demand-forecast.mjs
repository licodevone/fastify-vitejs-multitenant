import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { resolvePlanningTimeZone } from './resource-schedule.mjs';

const rollingMethod = 'MEAN_MONTHLY_SHIPMENTS';
const seasonalMethod = 'SEASONAL_MONTHLY_SHIPMENTS';

export async function previewDemandForecast(db, actor, { sku, throughMonth, method = rollingMethod, months, years } = {}) {
  if (!actor?.companyId || !actor.branchId || !['manufacturing_planner', 'manufacturing_manager'].includes(actor.role)) {
    fail(403, 'Perfil sem acesso à previsão de demanda.', 'DEMAND_FORECAST_ACCESS_DENIED');
  }
  const normalizedSku = typeof sku === 'string' ? sku.trim().toUpperCase() : '';
  if (!/^[A-Z0-9][A-Z0-9._/-]{0,79}$/.test(normalizedSku)) {
    fail(400, 'Informe um SKU válido do cadastro de produtos.', 'INVALID_DEMAND_FORECAST_SKU');
  }
  if (typeof throughMonth !== 'string' || throughMonth < '0002-01' || !isBusinessDate(`${throughMonth}-01`)) {
    fail(400, 'Informe a última competência do histórico no formato AAAA-MM.', 'INVALID_DEMAND_FORECAST_MONTH');
  }
  if (![rollingMethod, seasonalMethod].includes(method)) {
    fail(400, 'Informe um método de previsão válido.', 'INVALID_DEMAND_FORECAST_METHOD');
  }
  const seasonal = method === seasonalMethod;
  if ((seasonal && months !== undefined) || (!seasonal && years !== undefined)) {
    fail(400, 'Use o tamanho do histórico correspondente ao método de previsão.', 'INVALID_DEMAND_FORECAST_HORIZON');
  }
  const requestedPeriods = seasonal ? years : months;
  const horizon = requestedPeriods === undefined ? 3 : requestedPeriods;
  const periods = typeof horizon === 'string' && /^(?:[1-9]|1[0-2])$/.test(horizon) ? Number(horizon) : horizon;
  if (!Number.isInteger(periods) || periods < (seasonal ? 2 : 1) || periods > (seasonal ? 5 : 12)) {
    fail(400, seasonal ? 'Informe de 2 a 5 anos para a comparação sazonal.' : 'Informe de 1 a 12 meses no histórico.', 'INVALID_DEMAND_FORECAST_HORIZON');
  }
  const forecastYear = Number(throughMonth.slice(0, 4)) + Number(throughMonth.endsWith('-12'));
  if (seasonal && forecastYear <= periods) {
    fail(400, 'A competência informada não permite o recorte sazonal solicitado.', 'INVALID_DEMAND_FORECAST_MONTH');
  }

  const scope = [actor.companyId, actor.branchId];
  const zone = await resolvePlanningTimeZone(db, scope);
  const { rows: [report] } = await db.query(`WITH bounds AS (
      SELECT $4::date + interval '1 month' AS end_month,
             $4::date < date_trunc('month', current_timestamp AT TIME ZONE $6) AS closed
    ), calendar AS (
      SELECT bounds.end_month - sample.ordinal * CASE WHEN $7::boolean THEN interval '1 year' ELSE interval '1 month' END AS month
      FROM bounds CROSS JOIN generate_series(1, $5::integer) AS sample(ordinal)
      WHERE bounds.closed
    )
    SELECT product.unit, bounds.closed, to_char(bounds.end_month, 'YYYY-MM') AS "forecastMonth",
           history.months AS history
    FROM erp_product product CROSS JOIN bounds
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('month', to_char(calendar.month, 'YYYY-MM'),
        'shippedQuantity', CASE WHEN $7::boolean THEN shipments.quantity ELSE coalesce(shipments.quantity, 0) END::text)
        ORDER BY calendar.month) AS months
      FROM calendar
      CROSS JOIN LATERAL (
        SELECT sum(-move.on_hand_delta::numeric) AS quantity FROM erp_stock_movement move
        WHERE move.company_id = $1 AND move.branch_id = $2 AND move.sku = $3
          AND move.source_type = 'sales' AND move.on_hand_delta < 0 AND move.reserved_delta = move.on_hand_delta
          AND move.occurred_at >= calendar.month AT TIME ZONE $6
          AND move.occurred_at < (calendar.month + interval '1 month') AT TIME ZONE $6
      ) shipments
    ) history
    WHERE product.company_id = $1 AND product.sku = $3`, [...scope, normalizedSku, `${throughMonth}-01`, periods, zone, seasonal]);
  if (!report) fail(404, 'SKU não encontrado no cadastro da empresa.', 'DEMAND_FORECAST_SKU_NOT_FOUND');
  if (!report.closed) fail(400, 'Escolha uma competência completa, anterior ao mês atual da filial.', 'DEMAND_FORECAST_MONTH_NOT_CLOSED');

  const usablePeriods = report.history.filter(row => row.shippedQuantity !== null).length;
  const total = report.history.reduce((sum, row) => sum + BigInt(row.shippedQuantity ?? '0'), 0n);
  const status = seasonal && usablePeriods < 2 ? 'INSUFFICIENT_HISTORY' : total ? 'ESTIMATED' : 'NO_DATA';
  const count = BigInt(usablePeriods);
  return { sku: normalizedSku, unit: report.unit, timeZone: zone, throughMonth, forecastMonth: report.forecastMonth,
    method, status, history: report.history, totalShippedQuantity: total.toString(),
    ...(seasonal ? { years: periods, usablePeriods } : { months: periods }),
    forecastQuantity: status === 'ESTIMATED' ? ((total + count - 1n) / count).toString() : null };
}
