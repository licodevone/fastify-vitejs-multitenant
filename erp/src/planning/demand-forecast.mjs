import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { resolvePlanningTimeZone } from './resource-schedule.mjs';

const rollingMethod = 'MEAN_MONTHLY_SHIPMENTS';
const seasonalMethod = 'SEASONAL_MONTHLY_SHIPMENTS';

function forecastSelection(actor, { sku, throughMonth, method = rollingMethod, months, years } = {}) {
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
  return { normalizedSku, throughMonth, method, seasonal, periods };
}

const shipmentsInMonth = `SELECT sum(-move.on_hand_delta::numeric) AS quantity FROM erp_stock_movement move
  WHERE move.company_id = $1 AND move.branch_id = $2 AND move.sku = $3
    AND move.source_type = 'sales' AND move.on_hand_delta < 0 AND move.reserved_delta = move.on_hand_delta
    AND move.occurred_at >= calendar.month AT TIME ZONE $6
    AND move.occurred_at < (calendar.month + interval '1 month') AT TIME ZONE $6`;

function estimate(history, seasonal) {
  const usablePeriods = history.filter(row => row.shippedQuantity !== null).length;
  const total = history.reduce((sum, row) => sum + BigInt(row.shippedQuantity ?? '0'), 0n);
  const status = seasonal && usablePeriods < 2 ? 'INSUFFICIENT_HISTORY' : total ? 'ESTIMATED' : 'NO_DATA';
  const count = BigInt(usablePeriods);
  return { usablePeriods, totalShippedQuantity: total.toString(), status,
    forecastQuantity: status === 'ESTIMATED' ? ((total + count - 1n) / count).toString() : null };
}

function requireClosedReport(report) {
  if (!report) fail(404, 'SKU não encontrado no cadastro da empresa.', 'DEMAND_FORECAST_SKU_NOT_FOUND');
  if (!report.closed) fail(400, 'Escolha uma competência completa, anterior ao mês atual da filial.', 'DEMAND_FORECAST_MONTH_NOT_CLOSED');
}

function stockCoverage({ observedAt, onHandQuantity, reservedQuantity }, forecastQuantity) {
  const base = { observedAt: observedAt.toISOString(), onHandQuantity, reservedQuantity };
  if (onHandQuantity === null) {
    return { ...base, status: 'NO_STOCK_POSITION', availableQuantity: null, shortageQuantity: null };
  }
  const available = BigInt(onHandQuantity) - BigInt(reservedQuantity);
  if (forecastQuantity === null) {
    return { ...base, status: 'NO_FORECAST', availableQuantity: available.toString(), shortageQuantity: null };
  }
  const shortage = BigInt(forecastQuantity) - available;
  return { ...base, status: shortage > 0n ? 'SHORTAGE' : 'COVERED',
    availableQuantity: available.toString(), shortageQuantity: (shortage > 0n ? shortage : 0n).toString() };
}

export async function previewDemandForecast(db, actor, input = {}) {
  const { normalizedSku, throughMonth, method, seasonal, periods } = forecastSelection(actor, input);
  const { coverage } = input;
  if (coverage !== undefined && coverage !== '1') {
    fail(400, 'Use coverage=1 para consultar a cobertura com o estoque atual.', 'INVALID_DEMAND_FORECAST_COVERAGE');
  }
  const showCoverage = coverage === '1';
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
           history.months AS history, statement_timestamp() AS "observedAt",
           position.on_hand::text AS "onHandQuantity", position.reserved::text AS "reservedQuantity"
    FROM erp_product product CROSS JOIN bounds
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('month', to_char(calendar.month, 'YYYY-MM'),
        'shippedQuantity', CASE WHEN $7::boolean THEN shipments.quantity ELSE coalesce(shipments.quantity, 0) END::text)
        ORDER BY calendar.month) AS months
      FROM calendar
      CROSS JOIN LATERAL (${shipmentsInMonth}) shipments
    ) history
    LEFT JOIN erp_stock_position position ON $8::boolean AND bounds.closed
      AND position.company_id = product.company_id AND position.branch_id = $2 AND position.sku = product.sku
    WHERE product.company_id = $1 AND product.sku = $3`, [...scope, normalizedSku, `${throughMonth}-01`, periods, zone, seasonal, showCoverage]);
  requireClosedReport(report);
  const { usablePeriods, ...calculation } = estimate(report.history, seasonal);
  return { sku: normalizedSku, unit: report.unit, timeZone: zone, throughMonth, forecastMonth: report.forecastMonth,
    method, history: report.history, ...calculation, ...(seasonal ? { years: periods, usablePeriods } : { months: periods }),
    ...(showCoverage ? { stockCoverage: stockCoverage(report, calculation.forecastQuantity) } : {}) };
}

function parseEvaluationMonths(requestedEvaluation = 6) {
  const evaluationMonths = typeof requestedEvaluation === 'string' && /^(?:[1-9]|1[0-2])$/.test(requestedEvaluation)
    ? Number(requestedEvaluation) : requestedEvaluation;
  if (!Number.isInteger(evaluationMonths) || evaluationMonths < 1 || evaluationMonths > 12) {
    fail(400, 'Informe de 1 a 12 meses para a avaliação.', 'INVALID_DEMAND_BACKTEST_HORIZON');
  }
  return evaluationMonths;
}

export async function backtestDemandForecast(db, actor, input = {}) {
  const { normalizedSku, throughMonth, method, seasonal, periods } = forecastSelection(actor, input);
  const evaluationMonths = parseEvaluationMonths(input.evaluationMonths);
  const { includeTraining = false } = input;
  if (![true, false, 'true', 'false'].includes(includeTraining)) {
    fail(400, 'Informe true ou false para incluir as amostras de treinamento.', 'INVALID_DEMAND_BACKTEST_TRAINING');
  }
  const showTraining = includeTraining === true || includeTraining === 'true';
  const year = Number(throughMonth.slice(0, 4));
  const month = Number(throughMonth.slice(5, 7));
  if (year * 12 + month - (evaluationMonths - 1) - periods * (seasonal ? 12 : 1) < 13) {
    fail(400, 'A competência informada não permite o histórico da avaliação.', 'INVALID_DEMAND_FORECAST_MONTH');
  }

  const scope = [actor.companyId, actor.branchId];
  const zone = await resolvePlanningTimeZone(db, scope);
  const { rows: [report] } = await db.query(`WITH bounds AS (
      SELECT $4::date AS last_month, $4::date < date_trunc('month', current_timestamp AT TIME ZONE $6) AS closed
    ), targets AS (
      SELECT bounds.last_month - sample.ordinal * interval '1 month' AS month
      FROM bounds CROSS JOIN generate_series(0, $8::integer - 1) AS sample(ordinal)
      WHERE bounds.closed
    ), training AS (
      SELECT target.month AS target_month,
             target.month - sample.ordinal * CASE WHEN $7::boolean THEN interval '1 year' ELSE interval '1 month' END AS month
      FROM targets target CROSS JOIN generate_series(1, $5::integer) AS sample(ordinal)
    ), observed AS (
      SELECT calendar.month, shipments.quantity
      FROM (SELECT month FROM targets UNION SELECT month FROM training) calendar
      CROSS JOIN LATERAL (${shipmentsInMonth}) shipments
    ), reports AS (
      SELECT target.month, actual.quantity::text AS actual_quantity,
             jsonb_agg(jsonb_build_object('month', to_char(training.month, 'YYYY-MM'), 'shippedQuantity',
               CASE WHEN $7::boolean THEN historical.quantity ELSE coalesce(historical.quantity, 0) END::text)
               ORDER BY training.month) AS history
      FROM targets target
      JOIN observed actual ON actual.month = target.month
      JOIN training ON training.target_month = target.month
      JOIN observed historical ON historical.month = training.month
      GROUP BY target.month, actual.quantity
    )
    SELECT product.unit, bounds.closed, (SELECT jsonb_agg(jsonb_build_object('month', to_char(month, 'YYYY-MM'),
      'actualQuantity', actual_quantity, 'history', history) ORDER BY month) FROM reports) AS periods
    FROM erp_product product CROSS JOIN bounds
    WHERE product.company_id = $1 AND product.sku = $3`, [...scope, normalizedSku, `${throughMonth}-01`, periods, zone, seasonal, evaluationMonths]);
  requireClosedReport(report);

  let comparedMonths = 0;
  let absoluteError = 0n;
  let signedError = 0n;
  const rows = report.periods.map(({ month: targetMonth, actualQuantity, history }) => {
    const { status, forecastQuantity, usablePeriods, totalShippedQuantity } = estimate(history, seasonal);
    const training = showTraining ? { training: { history, usablePeriods, totalShippedQuantity } } : {};
    if (forecastQuantity === null || actualQuantity === null) {
      return { month: targetMonth, forecastQuantity, actualQuantity, status: forecastQuantity === null ? status : 'NO_ACTUAL',
        absoluteErrorQuantity: null, signedErrorQuantity: null, ...training };
    }
    const difference = BigInt(forecastQuantity) - BigInt(actualQuantity);
    const distance = difference < 0n ? -difference : difference;
    comparedMonths += 1;
    absoluteError += distance;
    signedError += difference;
    return { month: targetMonth, forecastQuantity, actualQuantity, status: 'COMPARED',
      absoluteErrorQuantity: distance.toString(), signedErrorQuantity: difference.toString(), ...training };
  });
  return { sku: normalizedSku, unit: report.unit, timeZone: zone, throughMonth, method, evaluationMonths, rows,
    ...(seasonal ? { years: periods } : { months: periods }), summary: { comparedMonths, excludedMonths: evaluationMonths - comparedMonths,
      absoluteErrorQuantity: comparedMonths ? absoluteError.toString() : null,
      signedErrorQuantity: comparedMonths ? signedError.toString() : null } };
}

export async function exportDemandForecast(db, actor, input) {
  const forecast = await previewDemandForecast(db, actor, input);
  return { schemaVersion: 1, forecast };
}

export async function exportDemandForecastBacktest(db, actor, input) {
  const backtest = await backtestDemandForecast(db, actor, input);
  return { schemaVersion: 1, backtest };
}

function percentage(quantity, volume) {
  if (volume === 0n) return null;
  const magnitude = quantity < 0n ? -quantity : quantity;
  const rounded = (magnitude * 10000n + volume / 2n) / volume;
  const sign = quantity < 0n && rounded > 0n ? '-' : '';
  return `${sign}${rounded / 100n}.${String(rounded % 100n).padStart(2, '0')}`;
}

export async function compareDemandForecastBacktests(db, actor, {
  sku, throughMonth, evaluationMonths, months, years, metrics, minComparableMonths,
} = {}) {
  forecastSelection(actor, { sku, throughMonth, months });
  const horizon = parseEvaluationMonths(evaluationMonths);
  const minimum = typeof minComparableMonths === 'string' && /^(?:[1-9]|1[0-2])$/.test(minComparableMonths)
    ? Number(minComparableMonths) : minComparableMonths;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 1 || minimum > horizon)) {
    fail(400, 'Informe um mínimo de meses comparáveis entre 1 e o total de meses avaliados.', 'INVALID_DEMAND_COMPARISON_MINIMUM');
  }
  const selection = { sku, throughMonth, evaluationMonths: horizon };
  if (metrics !== undefined && metrics !== '1') {
    fail(400, 'Use metrics=1 para incluir os erros percentuais.', 'INVALID_DEMAND_COMPARISON_METRICS');
  }
  const rolling = await backtestDemandForecast(db, actor, { ...selection, months });
  const seasonal = await backtestDemandForecast(db, actor, { ...selection, method: seasonalMethod, years });
  const comparisons = new Map(seasonal.rows.map(row => [row.month, row]));
  let rollingError = 0n;
  let seasonalError = 0n;
  let rollingBias = 0n;
  let seasonalBias = 0n;
  let actualVolume = 0n;
  let comparedMonths = 0;
  const methodResult = ({ forecastQuantity, absoluteErrorQuantity, signedErrorQuantity, status }) =>
    ({ forecastQuantity, absoluteErrorQuantity, signedErrorQuantity, status });
  const rows = rolling.rows.map(row => {
    const { month, actualQuantity } = row;
    const recent = methodResult(row);
    const historical = methodResult(comparisons.get(month));
    const comparable = recent.status === 'COMPARED' && historical.status === 'COMPARED';
    if (comparable) {
      rollingError += BigInt(recent.absoluteErrorQuantity);
      seasonalError += BigInt(historical.absoluteErrorQuantity);
      rollingBias += BigInt(recent.signedErrorQuantity);
      seasonalBias += BigInt(historical.signedErrorQuantity);
      actualVolume += BigInt(actualQuantity);
      comparedMonths++;
    }
    return { month, actualQuantity, comparable, rolling: recent, seasonal: historical };
  });
  let decision = rollingError === seasonalError ? 'TIE' : 'PREFERRED';
  if (comparedMonths === 0) decision = 'NO_COMMON_MONTHS';
  else if (comparedMonths < (minimum ?? 1)) decision = 'INSUFFICIENT_COMMON_MONTHS';
  const preferredMethod = decision === 'PREFERRED' ? (rollingError < seasonalError ? rollingMethod : seasonalMethod) : null;
  return { sku: rolling.sku, unit: rolling.unit, timeZone: rolling.timeZone, throughMonth: rolling.throughMonth,
    evaluationMonths: rolling.evaluationMonths, months: rolling.months, years: seasonal.years,
    rows, summary: { comparedMonths, excludedMonths: horizon - comparedMonths, decision, preferredMethod,
      ...(minimum === undefined ? {} : { minComparableMonths: minimum }),
      rollingAbsoluteErrorQuantity: comparedMonths ? rollingError.toString() : null,
      seasonalAbsoluteErrorQuantity: comparedMonths ? seasonalError.toString() : null },
    ...(metrics === '1' ? { relativeErrors: {
      actualVolume: String(actualVolume),
      rolling: { weightedAbsoluteErrorPercent: percentage(rollingError, actualVolume), biasPercent: percentage(rollingBias, actualVolume) },
      seasonal: { weightedAbsoluteErrorPercent: percentage(seasonalError, actualVolume), biasPercent: percentage(seasonalBias, actualVolume) },
    } } : {}) };
}
