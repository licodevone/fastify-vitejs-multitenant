import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../platform/store.mjs';
import { getOperationalAnalytics } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { role: 'controller', companyId: 'horizonte', branchId: 'horizonte-sp' };

test('reserva o painel aos perfis de controle e gestão contábil', async () => {
  await assert.rejects(getOperationalAnalytics(null, { ...actor, role: 'requester' }), { code: 'ANALYTICS_ACCESS_DENIED' });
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
                                          inspected_quantity, defective_quantity, inspector_id)
     VALUES ($1,'horizonte','horizonte-sp',$2,'SKU',80,15,3,'inspector')`, [inspection, completed],
  );
  await db.query("INSERT INTO erp_quality_treatment (inspection_id, status) VALUES ($1, 'OPEN')", [inspection]);

  await db.query(
    `INSERT INTO erp_maintenance_asset (company_id, branch_id, code, name, created_by)
     VALUES ('horizonte','horizonte-sp','M-1','Ativo','planner')`,
  );
  await db.query(
    `INSERT INTO erp_maintenance_order (id, company_id, branch_id, asset_code, type, summary, status,
                                        requested_by, requested_at, started_by, started_at, downtime)
     VALUES ($1,'horizonte','horizonte-sp','M-1','corrective','Teste','IN_PROGRESS','planner',now(),'tech',now(),true)`,
    [randomUUID()],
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
});
