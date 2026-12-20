import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { resolvePlanningTimeZone } from './resource-schedule.mjs';

export async function previewDemandForecast(db, actor, { sku, throughMonth, months = 3 } = {}) {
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
  if (typeof months === 'string' && /^(?:[1-9]|1[0-2])$/.test(months)) months = Number(months);
  if (!Number.isInteger(months) || months < 1 || months > 12) {
    fail(400, 'Informe de 1 a 12 meses no histórico.', 'INVALID_DEMAND_FORECAST_HORIZON');
  }

  const scope = [actor.companyId, actor.branchId];
  const zone = await resolvePlanningTimeZone(db, scope);
  const { rows: [report] } = await db.query(`WITH bounds AS (
      SELECT $4::date + interval '1 month' AS end_month,
             $4::date - ($5::integer - 1) * interval '1 month' AS start_month,
             $4::date < date_trunc('month', current_timestamp AT TIME ZONE $6) AS closed
    ), shipments AS (
      SELECT date_trunc('month', move.occurred_at AT TIME ZONE $6) AS month,
             sum(-move.on_hand_delta::numeric) AS quantity
      FROM erp_stock_movement move CROSS JOIN bounds period
      WHERE period.closed AND move.company_id = $1 AND move.branch_id = $2 AND move.sku = $3
        AND move.source_type = 'sales' AND move.on_hand_delta < 0 AND move.reserved_delta = move.on_hand_delta
        AND move.occurred_at >= period.start_month AT TIME ZONE $6
        AND move.occurred_at < period.end_month AT TIME ZONE $6
      GROUP BY 1
    )
    SELECT product.unit, bounds.closed, to_char(bounds.end_month, 'YYYY-MM') AS "forecastMonth",
           history.months AS history
    FROM erp_product product CROSS JOIN bounds
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('month', to_char(calendar.month, 'YYYY-MM'),
        'shippedQuantity', coalesce(shipments.quantity, 0)::text) ORDER BY calendar.month) AS months
      FROM generate_series(bounds.start_month, bounds.end_month - interval '1 month', interval '1 month') AS calendar(month)
      LEFT JOIN shipments ON shipments.month = calendar.month
    ) history
    WHERE product.company_id = $1 AND product.sku = $3`, [...scope, normalizedSku, `${throughMonth}-01`, months, zone]);
  if (!report) fail(404, 'SKU não encontrado no cadastro da empresa.', 'DEMAND_FORECAST_SKU_NOT_FOUND');
  if (!report.closed) fail(400, 'Escolha uma competência completa, anterior ao mês atual da filial.', 'DEMAND_FORECAST_MONTH_NOT_CLOSED');

  const total = report.history.reduce((sum, row) => sum + BigInt(row.shippedQuantity), 0n);
  const count = BigInt(months);
  return { sku: normalizedSku, unit: report.unit, timeZone: zone, throughMonth, forecastMonth: report.forecastMonth,
    method: 'MEAN_MONTHLY_SHIPMENTS', status: total ? 'ESTIMATED' : 'NO_DATA', history: report.history,
    totalShippedQuantity: total.toString(), months, forecastQuantity: total ? ((total + count - 1n) / count).toString() : null };
}
