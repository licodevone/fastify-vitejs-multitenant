import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { simulatePurchasePayment } from './purchase-payment-simulation.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('simula pagamento de compra e estorno com saldo, contas e competência sem alterar o razão', { skip: !url }, async t => {
  const schema = `erp_pay_sim_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const apply = async file => db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  await apply('../platform/001-initial.sql');
  await apply('../platform/002-stock-and-sales.sql');
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG');`);
  await apply('./004-accounting.sql');
  await apply('./009-chart-of-accounts.sql');
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
    VALUES ('co', 'BANK-LOCAL', 'Conta local de pagamento', 'ASSET', true);
    INSERT INTO erp_accounting_period VALUES ('co', '2027-02-01', 'CLOSED');`);
  const orderId = randomUUID();
  const snapshot = { currency: 'BRL', invoices: [{ id: 'N1', status: 'PARTIALLY_PAID', totalMinor: 4000, paidMinor: 750 }] };
  await db.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, 'co', 'main', $2)", [orderId, snapshot]);
  const actor = { role: 'controller', companyId: 'co', branchId: 'main' };
  const input = { invoiceId: 'N1', period: '2027-01', amountMinor: '3250', creditAccount: 'bank-local' };
  const simulation = (options = {}, profile = actor) => simulatePurchasePayment(db, profile, orderId, { ...input, ...options });
  await assert.rejects(simulation({}, { ...actor, role: 'warehouse' }), { code: 'PURCHASE_PAYMENT_SIMULATION_DENIED' });
  await assert.rejects(simulation({}, { ...actor, branchId: 'other' }), { code: 'PURCHASE_PAYMENT_SIMULATION_ORDER_NOT_FOUND' });
  await assert.rejects(simulation({ invoiceId: 'N2' }), { code: 'PURCHASE_PAYMENT_SIMULATION_INVOICE_NOT_FOUND' });
  await assert.rejects(simulation({ creditAccount: 'ACCOUNTS_PAYABLE' }), { code: 'INVALID_PURCHASE_PAYMENT_SIMULATION_ACCOUNT' });
  const report = await simulation();
  assert.equal(report.outstandingMinor, '3250');
  assert.equal(report.current.ready, true);
  assert.equal(report.alternative.ready, true);
  assert.deepEqual(report.current.paymentLines, [
    { account: 'ACCOUNTS_PAYABLE', debitMinor: '3250', creditMinor: '0' },
    { account: 'BANK', debitMinor: '0', creditMinor: '3250' },
  ]);
  assert.deepEqual(report.alternative.reversalLines, [
    { account: 'ACCOUNTS_PAYABLE', debitMinor: '0', creditMinor: '3250' },
    { account: 'BANK-LOCAL', debitMinor: '3250', creditMinor: '0' },
  ]);
  assert.deepEqual((await simulation({ period: '2027-02', amountMinor: '3251' })).blockers, ['PERIOD_CLOSED', 'ABOVE_OUTSTANDING']);
  const wrongType = await simulation({ creditAccount: 'SALES' });
  assert.equal(wrongType.current.ready, true);
  assert.equal(wrongType.alternative.ready, false);
  assert.deepEqual(wrongType.alternative.accountChecks[1].issues, ['WRONG_TYPE']);
  assert.equal((await db.query('SELECT 1 FROM erp_ledger_entry')).rowCount, 0);
  assert.equal((await db.query("SELECT 1 FROM erp_accounting_period WHERE period = '2027-01-01'")).rowCount, 0);
  assert.deepEqual((await db.query('SELECT snapshot FROM erp_purchase WHERE id = $1', [orderId])).rows[0].snapshot, snapshot);
});
