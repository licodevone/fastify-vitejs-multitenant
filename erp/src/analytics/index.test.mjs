import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { postJournalDelta } from '../accounting/index.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { exportHistoricalAnalytics, getHistoricalAnalytics, getOperationalAnalytics } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { role: 'controller', companyId: 'horizonte', branchId: 'horizonte-sp' };

test('reserva o painel aos perfis de controle e gestão contábil', async () => {
  await assert.rejects(getOperationalAnalytics(null, { ...actor, role: 'requester' }), { code: 'ANALYTICS_ACCESS_DENIED' });
  await assert.rejects(getHistoricalAnalytics(null, { ...actor, role: 'requester' }, { from: '2025-01', to: '2025-12' }), { code: 'ANALYTICS_ACCESS_DENIED' });
  await assert.rejects(exportHistoricalAnalytics(null, { ...actor, role: 'requester' }, { from: '2025-01', to: '2025-12' }), { code: 'ANALYTICS_ACCESS_DENIED' });
  for (const filter of [{ from: '2025-10', to: '2025-09' }, { from: '2025-13', to: '2025-12' }, { from: '2025-01', to: '2027-01' }]) {
    await assert.rejects(getHistoricalAnalytics(null, actor, filter), { code: 'INVALID_ANALYTICS_HISTORY_PERIOD' });
    await assert.rejects(exportHistoricalAnalytics(null, actor, filter), { code: 'INVALID_ANALYTICS_HISTORY_PERIOD' });
  }
});

test('indicadores operacionais separam filiais, estados, moedas e valores além do limite numérico do JavaScript', { skip: !testUrl }, async t => {
  const schema = `erp_analytics_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const beforeLocalMidnight = '2026-01-01T02:59:59.999Z';
  const afterLocalMidnight = '2026-01-01T03:00:00.000Z';
  const empty = await getOperationalAnalytics(db, actor);
  assert.deepEqual(empty.purchases, { total: 0, byStatus: {}, byCurrency: [] });
  assert.deepEqual(empty.quality, { total: 0, byResult: {}, byTreatment: {}, inspectedQuantity: '0', defectiveQuantity: '0' });

  const purchase = (snapshot, scope = actor) => db.query(
    'INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [randomUUID(), scope.companyId, scope.branchId, snapshot],
  );
  const secondDigit = Number.MAX_SAFE_INTEGER;
  await purchase({
    status: 'RECEIVED', currency: 'BRL', totalMinor: secondDigit,
    invoices: [{ status: 'PARTIALLY_PAID', totalMinor: 2000, paidMinor: 1000 },
      { status: 'BLOCKED', totalMinor: 4300, paidMinor: 0 }, { status: 'REVERSED', totalMinor: 9000, paidMinor: 0 }],
    payments: [{ status: 'RECONCILED', amountMinor: 1000 }, { status: 'REVERSED', amountMinor: 9000 },
      { status: 'RECORDED', amountMinor: 500 }],
  });
  await purchase({ status: 'DRAFT', currency: 'BRL', totalMinor: secondDigit });
  await purchase({ status: 'CANCELLED', currency: 'BRL', totalMinor: 10000 });
  await purchase({ status: 'APPROVED', currency: 'USD', totalMinor: 80 });
  await purchase({ status: 'DRAFT', currency: 'BRL', totalMinor: 99 }, { ...actor, branchId: 'horizonte-mg' });
  await purchase({ status: 'DRAFT', currency: 'BRL', totalMinor: 99 }, { companyId: 'vertice', branchId: 'vertice-pr' });

  for (const sale of [
    { status: 'SHIPPED', currency: 'BRL', totalMinor: 300, invoices: [{
      outstandingMinor: 11, refundableMinor: 0,
    }, { outstandingMinor: 0, refundableMinor: 8 }], receipts: [{ amountMinor: 300 }, { amountMinor: 100 }] },
    { status: 'DRAFT', currency: 'USD', totalMinor: 600 },
  ]) {
    await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [randomUUID(), actor.companyId, actor.branchId, sale]);
  }

  const bom = randomUUID();
  await db.query("INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('horizonte', 'SKU', 'Produto', 'UN')");
  await db.query(
    `INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
     VALUES ($1, 'horizonte', 'SKU', 1, 'DRAFT', 'planner')`, [bom],
  );
  const completed = randomUUID();
  await db.query(
    `INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status,
                                        created_by, released_by, released_at, release_reason,
                                        completed_by, completed_at, completion_reason, produced_quantity)
     VALUES ($1, 'horizonte','horizonte-sp','SKU',$2,1,80,'COMPLETED','planner','manager',now(),'Planejado',
             'operator',now(),'Produzido',80)`, [completed, bom],
  );
  await db.query(
    `INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by,
                                        released_by, released_at, release_reason, produced_quantity)
     VALUES ($1, 'horizonte','horizonte-sp','SKU',$2,1,40,'RELEASED','planner','manager',now(),'Planejado',10)`, [randomUUID(), bom],
  );
  const inspection = randomUUID();
  await db.query(
    `INSERT INTO erp_quality_inspection (id, company_id, branch_id, production_order_id, sku, produced_quantity,
                                          inspected_quantity, defective_quantity, inspector_id, inspected_at)
     VALUES ($1,'horizonte','horizonte-sp',$2,'SKU',80,15,3,'inspector',$3)`, [inspection, completed, beforeLocalMidnight],
  );
  await db.query("INSERT INTO erp_quality_treatment (inspection_id, status) VALUES ($1, 'OPEN')", [inspection]);

  await db.query(
    `INSERT INTO erp_maintenance_asset (company_id, branch_id, code, name, created_by)
     VALUES ('horizonte','horizonte-sp','M-1','Ativo','planner')`,
  );
  await db.query(
    `INSERT INTO erp_maintenance_order (id, company_id, branch_id, asset_code, type, summary, status,
                                        requested_by, requested_at, started_by, started_at, downtime)
     VALUES ($1,'horizonte','horizonte-sp','M-1','corrective','Teste','IN_PROGRESS','planner',$2,'tech',now(),true)`,
    [randomUUID(), afterLocalMidnight],
  );
  const report = await getOperationalAnalytics(db, { ...actor, role: 'accounting_manager' });
  assert.ok(report.updatedAt instanceof Date);
  assert.ok(report.definitions.scope.includes('filial'));
  assert.deepEqual(report.purchases, { total: 4, byStatus: { RECEIVED: 1, DRAFT: 1, CANCELLED: 1, APPROVED: 1 }, byCurrency: [
    { currency: 'BRL', orderValueMinor: '18014398509481982', payableMinor: '1000', blockedInvoiceMinor: '4300', reconciledPaymentMinor: '1000' },
    { currency: 'USD', orderValueMinor: '80', payableMinor: '0', blockedInvoiceMinor: '0', reconciledPaymentMinor: '0' },
  ] });
  assert.deepEqual(report.sales.byCurrency, [
    { currency: 'BRL', orderValueMinor: '300', receivableMinor: '11', refundableMinor: '8', collectedMinor: '400' },
    { currency: 'USD', orderValueMinor: '600', receivableMinor: '0', refundableMinor: '0', collectedMinor: '0' },
  ]);
  assert.deepEqual(report.production, { total: 2, byStatus: { COMPLETED: 1, RELEASED: 1 },
    bySku: [{ sku: 'SKU', requestedQuantity: '120', producedQuantity: '90' }] });
  assert.deepEqual(report.quality, { total: 1, byResult: { FAIL: 1 }, byTreatment: { OPEN: 1 },
    inspectedQuantity: '15', defectiveQuantity: '3' });
  assert.deepEqual(report.maintenance, { total: 1, byStatus: { IN_PROGRESS: 1 }, assets: 1, activeDowntimes: 1 });

  const reportProduction = (orderId, quantity, instant) => db.query(`INSERT INTO erp_production_report
    (id, company_id, order_id, quantity, reported_by, reported_at, reason) VALUES ($1,$2,$3,$4,'operator',$5,'Contagem histórica')`,
  [randomUUID(), actor.companyId, orderId, quantity, instant]);
  await reportProduction(completed, 5, beforeLocalMidnight);
  for (let index = 0; index < 2; index++) {
    const orderId = randomUUID();
    await db.query(`INSERT INTO erp_production_order
      (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by, released_by, released_at,
       release_reason, completed_by, completed_at, completion_reason, produced_quantity)
      VALUES ($1,$2,$3,'SKU',$4,1,$5,'COMPLETED','planner','manager',$6,'Planejado','operator',$6,'Produzido',$5)`,
    [orderId, actor.companyId, actor.branchId, bom, Number.MAX_SAFE_INTEGER, afterLocalMidnight]);
    await reportProduction(orderId, Number.MAX_SAFE_INTEGER, afterLocalMidnight);
  }

  async function postCash({ module, type, currency, amount, scope = actor, occurredAt = afterLocalMidnight, bankAccount = 'BANK' }) {
    const incoming = type === 'COLLECTION';
    const offset = module === 'purchase' ? 'ACCOUNTS_PAYABLE' : 'ACCOUNTS_RECEIVABLE';
    await transaction(db, client => postJournalDelta(client, scope, { module, documentId: randomUUID(),
      entries: [{ id: 'J-1', sourceType: type, sourceId: type, occurredAt, currency, lines: [
        { account: bankAccount, debitMinor: incoming ? amount : 0, creditMinor: incoming ? 0 : amount },
        { account: offset, debitMinor: incoming ? 0 : amount, creditMinor: incoming ? amount : 0 },
      ] }],
    }));
  }
  await postCash({ module: 'purchase', type: 'payment', currency: 'BRL', amount: 25, occurredAt: beforeLocalMidnight,
    bankAccount: 'BANK-LOCAL' });
  await postCash({ module: 'sales', type: 'COLLECTION', currency: 'USD', amount: Number.MAX_SAFE_INTEGER, bankAccount: 'BANK-LOCAL' });
  await postCash({ module: 'sales', type: 'COLLECTION', currency: 'USD', amount: Number.MAX_SAFE_INTEGER });
  await postCash({ module: 'sales', type: 'REFUND', currency: 'USD', amount: 17, bankAccount: 'BANK-LOCAL' });
  await postCash({ module: 'purchase', type: 'payment', currency: 'USD', amount: 100, scope: { ...actor, branchId: 'horizonte-mg' } });
  await postCash({ module: 'purchase', type: 'payment', currency: 'BRL', amount: 200, scope: { companyId: 'vertice', branchId: 'vertice-pr' } });

  const filter = { from: '2025-11', to: '2026-01' };
  const historical = await getHistoricalAnalytics(db, actor, filter);
  assert.equal(historical.timeZone, 'America/Sao_Paulo');
  assert.deepEqual(historical.months, [
    { month: '2025-11', complete: true, hasEvents: false, production: [], cash: [],
      quality: { inspections: '0', inspectedQuantity: '0', defectiveQuantity: '0' }, maintenance: { requestedOrders: '0' } },
    { month: '2025-12', complete: true, hasEvents: true, production: [{ sku: 'SKU', producedQuantity: '5' }],
      cash: [{ currency: 'BRL', purchasePaidMinor: '25', salesCollectedMinor: '0', salesRefundedMinor: '0' }],
      quality: { inspections: '1', inspectedQuantity: '15', defectiveQuantity: '3' }, maintenance: { requestedOrders: '0' } },
    { month: '2026-01', complete: true, hasEvents: true, production: [{ sku: 'SKU', producedQuantity: '18014398509481982' }],
      cash: [{ currency: 'USD', purchasePaidMinor: '0', salesCollectedMinor: '18014398509481982', salesRefundedMinor: '17' }],
      quality: { inspections: '0', inspectedQuantity: '0', defectiveQuantity: '0' }, maintenance: { requestedOrders: '1' } },
  ]);
  const evidence = await exportHistoricalAnalytics(db, actor, filter);
  assert.deepEqual(JSON.parse(JSON.stringify(evidence)), { schemaVersion: 1, history: historical });
  const compareFilter = { ...filter, compare: '1' };
  const compared = await getHistoricalAnalytics(db, actor, compareFilter);
  assert.deepEqual(compared.comparison, { previousMonth: '2025-12', latestMonth: '2026-01',
    quality: { inspections: '-1', inspectedQuantity: '-15', defectiveQuantity: '-3' },
    maintenance: { requestedOrders: '1' }, production: [{ sku: 'SKU', producedQuantity: '18014398509481977' }],
    cash: [
      { currency: 'BRL', purchasePaidMinor: '-25', salesCollectedMinor: '0', salesRefundedMinor: '0' },
      { currency: 'USD', purchasePaidMinor: '0', salesCollectedMinor: '18014398509481982', salesRefundedMinor: '17' },
    ] });
  assert.deepEqual(await exportHistoricalAnalytics(db, actor, compareFilter), { schemaVersion: 1, history: compared });
  const cashFilter = { ...compareFilter, cashSummary: '1' };
  const cashReport = await getHistoricalAnalytics(db, actor, cashFilter);
  assert.deepEqual(cashReport.cashSummary, [
    { ...historical.months[1].cash[0], netMinor: '-25' },
    { ...historical.months[2].cash[0], netMinor: '18014398509481965' },
  ]);
  assert.deepEqual(cashReport.months.map(row => row.cash.map(entry => entry.netMinor)), [[], ['-25'], ['18014398509481965']]);
  assert.deepEqual(cashReport.comparison.cash.map(row => [row.currency, row.netMinor]),
    [['BRL', '25'], ['USD', '18014398509481965']]);
  assert.deepEqual((await getHistoricalAnalytics(db, actor, { ...cashFilter, cashCurrency: 'USD' })).cashSummary,
    cashReport.cashSummary.slice(1));
  assert.deepEqual(await exportHistoricalAnalytics(db, actor, cashFilter), { schemaVersion: 1, history: cashReport });
  await assert.rejects(getHistoricalAnalytics(null, actor, { ...filter, cashSummary: '0' }), { code: 'INVALID_ANALYTICS_CASH_SUMMARY' });
  const dimensions = { ...compareFilter, productSku: ' OUTRO ', cashCurrency: 'BRL' };
  const scoped = await getHistoricalAnalytics(db, actor, dimensions);
  assert.deepEqual(scoped.filters, { productSku: 'OUTRO', cashCurrency: 'BRL' });
  assert.deepEqual(scoped.months.map(row => row.month), historical.months.map(row => row.month));
  assert.ok(scoped.months.every(row => row.production.length === 0 && row.quality.inspections === '0'));
  assert.deepEqual(scoped.months[1].cash, historical.months[1].cash);
  assert.deepEqual(scoped.months[2].cash, []);
  assert.equal(scoped.months[2].maintenance.requestedOrders, '1');
  assert.deepEqual(scoped.comparison.cash, [compared.comparison.cash[0]]);
  assert.deepEqual(await exportHistoricalAnalytics(db, actor, dimensions), { schemaVersion: 1, history: scoped });
  await assert.rejects(getHistoricalAnalytics(null, actor, { ...filter, cashCurrency: 'BRLL' }),
    { code: 'INVALID_ANALYTICS_HISTORY_CURRENCY' });
  const selectedFilter = { ...filter, baselineMonth: '2025-11', targetMonth: '2026-01' };
  const selected = await getHistoricalAnalytics(db, actor, selectedFilter);
  assert.deepEqual(selected.months, historical.months);
  assert.equal(selected.comparison.previousMonth, '2025-11');
  assert.equal(selected.comparison.latestMonth, '2026-01');
  assert.deepEqual(selected.comparison.production, [{ sku: 'SKU', producedQuantity: '18014398509481982' }]);
  assert.deepEqual(await exportHistoricalAnalytics(db, actor, selectedFilter), { schemaVersion: 1, history: selected });
  await assert.rejects(getHistoricalAnalytics(null, actor, { ...filter, baselineMonth: '2025-11' }),
    { code: 'INVALID_ANALYTICS_HISTORY_COMPARISON' });
  await assert.rejects(getHistoricalAnalytics(null, actor, { ...filter, compare: 'other' }), { code: 'INVALID_ANALYTICS_HISTORY_COMPARISON' });

  const { rows: [calendar] } = await db.query(`SELECT to_char(statement_timestamp() AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS current,
    to_char((statement_timestamp() AT TIME ZONE 'America/Sao_Paulo') + interval '1 month', 'YYYY-MM') AS future`);
  const current = await getHistoricalAnalytics(db, actor, { from: calendar.current, to: calendar.current });
  assert.equal(current.months[0].complete, false);
  assert.deepEqual(await exportHistoricalAnalytics(db, actor, { from: calendar.current, to: calendar.current }),
    { schemaVersion: 1, history: current });
  assert.equal((await getHistoricalAnalytics(db, actor, { from: calendar.current, to: calendar.current, compare: '1' })).comparison, null);
  await assert.rejects(getHistoricalAnalytics(db, actor, {
    from: '2026-01', to: calendar.current, baselineMonth: '2026-01', targetMonth: calendar.current,
  }), { code: 'INVALID_ANALYTICS_HISTORY_COMPARISON' });
  await assert.rejects(getHistoricalAnalytics(db, actor, { from: calendar.current, to: calendar.future }), { code: 'INVALID_ANALYTICS_HISTORY_PERIOD' });

  const qualityFilters = { ...compareFilter, qualitySummary: '1', productSku: 'SKU' };
  const withOneInspection = await getHistoricalAnalytics(db, actor, qualityFilters);
  assert.deepEqual(withOneInspection.months.map(row => row.quality.defectRateBasisPoints), [null, '2000', null]);
  assert.equal(withOneInspection.comparison.quality.defectRateChangeBasisPoints, null);
  await db.query(`INSERT INTO erp_quality_inspection (id, company_id, branch_id, production_order_id, sku, produced_quantity,
    inspected_quantity, defective_quantity, inspector_id, inspected_at)
    SELECT $1, company_id, branch_id, id, sku, produced_quantity, 40, 3, 'inspector', $2 FROM erp_production_order
    WHERE company_id = $3 AND branch_id = $4 AND sku = 'SKU' AND produced_quantity > 80 LIMIT 1`,
  [randomUUID(), afterLocalMidnight, actor.companyId, actor.branchId]);
  const withTwoInspections = await getHistoricalAnalytics(db, actor, qualityFilters);
  assert.deepEqual(withTwoInspections.months.map(row => row.quality.defectRateBasisPoints), [null, '2000', '750']);
  assert.deepEqual(withTwoInspections.qualitySummary,
    { inspections: '2', inspectedQuantity: '55', defectiveQuantity: '6', defectRateBasisPoints: '1090' });
  assert.equal(withTwoInspections.comparison.quality.defectRateChangeBasisPoints, '-1250');
  assert.deepEqual(await exportHistoricalAnalytics(db, actor, qualityFilters), { schemaVersion: 1, history: withTwoInspections });
  assert.equal((await getHistoricalAnalytics(db, actor, { ...qualityFilters, productSku: 'OUTRO' })).qualitySummary.defectRateBasisPoints, null);
  await assert.rejects(getHistoricalAnalytics(null, actor, { ...filter, qualitySummary: '0' }), { code: 'INVALID_ANALYTICS_QUALITY_SUMMARY' });
});
