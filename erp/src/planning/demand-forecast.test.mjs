import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { backtestDemandForecast, compareDemandForecastBacktests, exportDemandForecast, exportDemandForecastBacktest,
  previewDemandForecast } from './demand-forecast.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const planner = { companyId: 'co', branchId: 'main', role: 'manufacturing_planner' };
const selection = { sku: 'ac-01', throughMonth: '2025-03' };
const seasonalSelection = { ...selection, method: 'SEASONAL_MONTHLY_SHIPMENTS' };

test('previsão rejeita perfis e parâmetros inválidos antes de consultar a base', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  await assert.rejects(previewDemandForecast(db, { ...planner, role: 'warehouse' }, selection), { statusCode: 403 });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, sku: ['AC-01'] }), { code: 'INVALID_DEMAND_FORECAST_SKU' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, throughMonth: '2025-13' }), { code: 'INVALID_DEMAND_FORECAST_MONTH' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, months: '1e1' }), { code: 'INVALID_DEMAND_FORECAST_HORIZON' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, months: null }), { code: 'INVALID_DEMAND_FORECAST_HORIZON' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, method: 'UNKNOWN' }), { code: 'INVALID_DEMAND_FORECAST_METHOD' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, coverage: ['1', '1'] }), { code: 'INVALID_DEMAND_FORECAST_COVERAGE' });
  await assert.rejects(previewDemandForecast(db, planner, { ...seasonalSelection, years: 1 }), { code: 'INVALID_DEMAND_FORECAST_HORIZON' });
  await assert.rejects(previewDemandForecast(db, planner, { ...seasonalSelection, months: 3 }), { code: 'INVALID_DEMAND_FORECAST_HORIZON' });
  await assert.rejects(previewDemandForecast(db, planner, { ...seasonalSelection, throughMonth: '0003-03' }), { code: 'INVALID_DEMAND_FORECAST_MONTH' });
  await assert.rejects(exportDemandForecast(db, { ...planner, role: 'warehouse' }, selection), { statusCode: 403 });
  await assert.rejects(exportDemandForecast(db, planner, { ...seasonalSelection, months: 3 }), { code: 'INVALID_DEMAND_FORECAST_HORIZON' });
  await assert.rejects(backtestDemandForecast(db, { ...planner, role: 'warehouse' }, selection), { statusCode: 403 });
  await assert.rejects(exportDemandForecastBacktest(db, { ...planner, role: 'warehouse' }, selection), { statusCode: 403 });
  await assert.rejects(backtestDemandForecast(db, planner, { ...selection, evaluationMonths: '13' }), { code: 'INVALID_DEMAND_BACKTEST_HORIZON' });
  await assert.rejects(backtestDemandForecast(db, planner, { ...selection, includeTraining: 'yes' }), { code: 'INVALID_DEMAND_BACKTEST_TRAINING' });
  await assert.rejects(backtestDemandForecast(db, planner, { ...seasonalSelection, throughMonth: '0004-03' }), { code: 'INVALID_DEMAND_FORECAST_MONTH' });
});

test('previsão inclui meses sem expedição e soma quantidades exatas no fuso e filial corretos', { skip: !url }, async t => {
  const schema = `erp_forecast_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../inventory/049-stock-movement-index.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co', 'Empresa'), ('other', 'Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG'), ('other','main','Outra empresa','PT');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','AC-01','Peça','UN'), ('other','AC-01','Outra peça','CX'),
      ('co','NO-STOCK','Peça sem estoque','UN');
    INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand, reserved)
    VALUES ('co','main','AC-01',9007199254740991,9007199254740990), ('co','other','AC-01',60,10), ('other','main','AC-01',0,0);`);
  const sourceId = randomUUID();
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta, occurred_at)
    VALUES ('co','main','AC-01','sales',$1,-9007199254740991,-9007199254740991,'2025-02-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,-9007199254740991,-9007199254740991,'2025-01-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,-2,-2,'2025-04-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,-100,-100,'2025-04-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,-30,-30,'2025-01-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,8,0,'2025-03-01 04:00:00+00'),
           ('co','main','AC-01','sales',$1,0,8,'2025-03-01 04:00:00+00'),
           ('co','main','AC-01','production',$1,-12,0,'2025-03-01 04:00:00+00'),
           ('co','main','AC-01','sales',$1,-9007199254740991,-9007199254740991,'2023-04-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,-9007199254740991,-9007199254740991,'2023-05-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,-88,-88,'2024-04-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,-3,-3,'2024-04-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,-42,-42,'2024-05-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,2,0,'2022-04-15 12:00:00+00'),
           ('co','other','AC-01','sales',$1,-7,-7,'2024-04-14 12:00:00+00'),
           ('other','main','AC-01','sales',$1,-9,-9,'2023-04-14 12:00:00+00'),
           ('co','other','AC-01','sales',$1,-54,-54,'2025-03-01 03:00:00+00'),
           ('other','main','AC-01','sales',$1,-71,-71,'2025-03-01 03:00:00+00')`, [sourceId]);

  const rolling = await previewDemandForecast(db, planner, selection);
  assert.deepEqual(rolling, { sku: 'AC-01', unit: 'UN', timeZone: 'America/Sao_Paulo',
    throughMonth: '2025-03', forecastMonth: '2025-04', method: 'MEAN_MONTHLY_SHIPMENTS', status: 'ESTIMATED',
    history: [{ month: '2025-01', shippedQuantity: '18014398509481982' }, { month: '2025-02', shippedQuantity: '0' },
      { month: '2025-03', shippedQuantity: '2' }], totalShippedQuantity: '18014398509481984', months: 3,
    forecastQuantity: '6004799503160662' });
  assert.deepEqual(await exportDemandForecast(db, planner, selection), { schemaVersion: 1, forecast: rolling });
  const noData = await previewDemandForecast(db, planner, { ...selection, throughMonth: '2024-11', months: '1' });
  assert.equal(noData.status, 'NO_DATA');
  assert.equal(noData.forecastQuantity, null);
  assert.deepEqual(noData.history, [{ month: '2024-11', shippedQuantity: '0' }]);
  assert.equal((await previewDemandForecast(db, { ...planner, branchId: 'other' }, selection)).totalShippedQuantity, '54');
  const other = await previewDemandForecast(db, { ...planner, companyId: 'other' }, selection);
  assert.equal(other.timeZone, 'Europe/Lisbon');
  assert.equal(other.totalShippedQuantity, '71');
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, sku: 'UNKNOWN' }), { statusCode: 404 });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, throughMonth: '9999-12' }), { code: 'DEMAND_FORECAST_MONTH_NOT_CLOSED' });

  await t.test('compara a previsão com a posição de estoque atual da empresa e filial', async () => {
    const input = { ...seasonalSelection, coverage: '1' };
    const { stockCoverage: { observedAt, ...shortage } } = await previewDemandForecast(db, planner, input);
    assert.equal(new Date(observedAt).toISOString(), observedAt);
    assert.deepEqual(shortage, { status: 'SHORTAGE', onHandQuantity: '9007199254740991', reservedQuantity: '9007199254740990',
      availableQuantity: '1', shortageQuantity: '9007199254740992' });
    const otherBranch = { ...planner, branchId: 'other' };
    const { stockCoverage: covered } = await previewDemandForecast(db, otherBranch, { ...selection, coverage: '1' });
    assert.equal(covered.status, 'COVERED');
    assert.equal(covered.availableQuantity, '50');
    assert.equal(covered.shortageQuantity, '0');
    const { stockCoverage: zeroStock } = await previewDemandForecast(db, { ...planner, companyId: 'other' },
      { ...selection, coverage: '1', months: 1 });
    assert.equal(zeroStock.availableQuantity, '0');
    assert.equal(zeroStock.shortageQuantity, '71');
    const { stockCoverage: noForecast } = await previewDemandForecast(db, otherBranch, input);
    assert.equal(noForecast.availableQuantity, '50');
    assert.equal(noForecast.status, 'NO_FORECAST');
    assert.equal(noForecast.shortageQuantity, null);
    const { stockCoverage: missing } = await previewDemandForecast(db, planner, { ...input, sku: 'NO-STOCK' });
    assert.equal(missing.status, 'NO_STOCK_POSITION');
    assert.equal(missing.availableQuantity, null);
    assert.equal(missing.shortageQuantity, null);
    const { schemaVersion, forecast: { stockCoverage: { observedAt: exportedAt, ...exportedStock } } } =
      await exportDemandForecast(db, planner, input);
    assert.equal(schemaVersion, 1);
    assert.ok(exportedAt >= observedAt);
    assert.deepEqual(exportedStock, shortage);
  });

  await t.test('usa somente o mês-alvo de anos anteriores com expedição registrada', async () => {
    const seasonal = await previewDemandForecast(db, planner, { ...seasonalSelection, years: '3' });
    assert.deepEqual(seasonal, { sku: 'AC-01', unit: 'UN', timeZone: 'America/Sao_Paulo', throughMonth: '2025-03',
      forecastMonth: '2025-04', method: 'SEASONAL_MONTHLY_SHIPMENTS', status: 'ESTIMATED', years: 3, usablePeriods: 2,
      history: [{ month: '2022-04', shippedQuantity: null }, { month: '2023-04', shippedQuantity: '18014398509481982' },
        { month: '2024-04', shippedQuantity: '3' }], totalShippedQuantity: '18014398509481985', forecastQuantity: '9007199254740993' });
    const seasonalExport = await exportDemandForecast(db, planner, { ...seasonalSelection, years: '3' });
    assert.deepEqual(JSON.parse(JSON.stringify(seasonalExport)), { schemaVersion: 1, forecast: seasonal });
    const filial = { ...planner, branchId: 'other' };
    const oneYear = await previewDemandForecast(db, filial, seasonalSelection);
    assert.equal(oneYear.usablePeriods, 1);
    assert.equal(oneYear.forecastQuantity, null);
    assert.equal(oneYear.status, 'INSUFFICIENT_HISTORY');
    assert.equal(oneYear.totalShippedQuantity, '7');
    assert.deepEqual(await exportDemandForecast(db, filial, seasonalSelection), { schemaVersion: 1, forecast: oneYear });
    const noYears = await previewDemandForecast(db, planner, { ...seasonalSelection, throughMonth: '2024-12', years: 2 });
    assert.equal(noYears.forecastMonth, '2025-01');
    assert.deepEqual(noYears.history.map(row => row.month), ['2023-01', '2024-01']);
    assert.equal(noYears.status, 'INSUFFICIENT_HISTORY');
    assert.equal(noYears.usablePeriods, 0);
  });
  await t.test('avalia cada mês com treino anterior e exclui comparações sem observação', async () => {
    const input = { ...selection, throughMonth: '2025-04', evaluationMonths: 3, months: 2 };
    const result = await backtestDemandForecast(db, planner, input);
    assert.deepEqual(result.rows, [
      { month: '2025-02', forecastQuantity: '9007199254741006', actualQuantity: null, absoluteErrorQuantity: null, signedErrorQuantity: null, status: 'NO_ACTUAL' },
      { month: '2025-03', forecastQuantity: '9007199254740991', actualQuantity: '2', absoluteErrorQuantity: '9007199254740989', signedErrorQuantity: '9007199254740989', status: 'COMPARED' },
      { month: '2025-04', forecastQuantity: '1', actualQuantity: '100', absoluteErrorQuantity: '99', signedErrorQuantity: '-99', status: 'COMPARED' },
    ]);
    assert.deepEqual(result.summary, { comparedMonths: 2, excludedMonths: 1,
      absoluteErrorQuantity: '9007199254741088', signedErrorQuantity: '9007199254740890' });
    const traced = await backtestDemandForecast(db, planner, { ...input, includeTraining: 'true' });
    assert.deepEqual({ ...traced, rows: traced.rows.map(({ training, ...row }) => row) }, result);
    assert.deepEqual(traced.rows[1].training, { usablePeriods: 2, totalShippedQuantity: '18014398509481982',
      history: [{ month: '2025-01', shippedQuantity: '18014398509481982' }, { month: '2025-02', shippedQuantity: '0' }] });
    assert.ok(traced.rows.every(row => row.training.history.every(sample => sample.month < row.month)));
    assert.deepEqual(await exportDemandForecastBacktest(db, planner, { ...input, includeTraining: true }), { schemaVersion: 1, backtest: traced });
    const seasonalInput = { ...seasonalSelection, throughMonth: '2025-04', evaluationMonths: '1', years: 3 };
    const seasonal = await backtestDemandForecast(db, planner, seasonalInput);
    assert.equal(seasonal.rows[0].forecastQuantity, '9007199254740993');
    assert.equal(seasonal.summary.absoluteErrorQuantity, '9007199254740893');
    const compare = { ...input, years: 3 };
    const comparison = await compareDemandForecastBacktests(db, planner, compare);
    assert.deepEqual(comparison.rows.map(row => [row.month, row.comparable]), [['2025-02', false], ['2025-03', false], ['2025-04', true]]);
    assert.deepEqual(comparison.summary, { comparedMonths: 1, excludedMonths: 2, decision: 'PREFERRED',
      preferredMethod: 'MEAN_MONTHLY_SHIPMENTS', rollingAbsoluteErrorQuantity: '99', seasonalAbsoluteErrorQuantity: '9007199254740893' });
    const minimum = await compareDemandForecastBacktests(db, planner, { ...compare, minComparableMonths: '2' });
    assert.deepEqual(minimum, { ...comparison, summary: { ...comparison.summary,
      minComparableMonths: 2, decision: 'INSUFFICIENT_COMMON_MONTHS', preferredMethod: null } });
    const exactMinimum = await compareDemandForecastBacktests(db, planner, { ...compare, minComparableMonths: 1 });
    assert.deepEqual(exactMinimum.summary, { ...comparison.summary, minComparableMonths: 1 });
    for (const minComparableMonths of ['0', '02', '4', '1.5', null]) {
      await assert.rejects(compareDemandForecastBacktests(null, planner, { ...compare, minComparableMonths }),
        { code: 'INVALID_DEMAND_COMPARISON_MINIMUM' });
    }
    const metricsSelection = { ...compare, metrics: '1' };
    const relative = await compareDemandForecastBacktests(db, planner, metricsSelection);
    assert.deepEqual(relative, { ...comparison, relativeErrors: { actualVolume: '100',
      rolling: { weightedAbsoluteErrorPercent: '99.00', biasPercent: '-99.00' },
      seasonal: { weightedAbsoluteErrorPercent: '9007199254740893.00', biasPercent: '9007199254740893.00' },
    } });
    assert.deepEqual((await compareDemandForecastBacktests(db, { ...planner, branchId: 'other' }, metricsSelection)).relativeErrors, {
      actualVolume: '0', rolling: { weightedAbsoluteErrorPercent: null, biasPercent: null },
      seasonal: { weightedAbsoluteErrorPercent: null, biasPercent: null },
    });
    await assert.rejects(compareDemandForecastBacktests(null, planner, { ...compare, metrics: '0' }),
      { code: 'INVALID_DEMAND_COMPARISON_METRICS' });
    assert.deepEqual((await compareDemandForecastBacktests(db, { ...planner, branchId: 'other' }, compare)).summary, {
      comparedMonths: 0, excludedMonths: 3, decision: 'NO_COMMON_MONTHS', preferredMethod: null,
      rollingAbsoluteErrorQuantity: null, seasonalAbsoluteErrorQuantity: null,
    });
    const branch = await backtestDemandForecast(db, { ...planner, branchId: 'other' }, seasonalInput);
    assert.equal(branch.rows[0].status, 'INSUFFICIENT_HISTORY');
    assert.equal(branch.summary.absoluteErrorQuantity, null);
    const seasonalTrace = await backtestDemandForecast(db, { ...planner, branchId: 'other' }, { ...seasonalInput, includeTraining: true });
    assert.deepEqual(seasonalTrace.rows[0].training, { usablePeriods: 1, totalShippedQuantity: '7',
      history: [{ month: '2022-04', shippedQuantity: null }, { month: '2023-04', shippedQuantity: null },
        { month: '2024-04', shippedQuantity: '7' }] });
    await assert.rejects(backtestDemandForecast(db, planner, { ...input, throughMonth: '9999-11' }), { code: 'DEMAND_FORECAST_MONTH_NOT_CLOSED' });
    assert.deepEqual(await exportDemandForecastBacktest(db, planner, input), { schemaVersion: 1, backtest: result });
    assert.deepEqual(await exportDemandForecastBacktest(db, { ...planner, branchId: 'other' }, seasonalInput),
      { schemaVersion: 1, backtest: branch });
    await assert.rejects(exportDemandForecastBacktest(db, planner, { ...input, evaluationMonths: 13 }),
      { code: 'INVALID_DEMAND_BACKTEST_HORIZON' });
    await db.query(`INSERT INTO erp_stock_movement
      (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta, occurred_at)
      SELECT 'co', 'other', 'AC-01', 'sales', $1, -54, -54, sample
      FROM unnest($2::timestamptz[]) sample`,
    [sourceId, ['2023-03-01 03:00:00+00', '2024-03-01 03:00:00+00', '2025-02-01 03:00:00+00']]);
    const tied = await compareDemandForecastBacktests(db, { ...planner, branchId: 'other' }, {
      ...selection, months: 1, years: 2, evaluationMonths: 1,
    });
    assert.deepEqual(tied.summary, { comparedMonths: 1, excludedMonths: 0, decision: 'TIE', preferredMethod: null,
      rollingAbsoluteErrorQuantity: '0', seasonalAbsoluteErrorQuantity: '0' });
  });
});
