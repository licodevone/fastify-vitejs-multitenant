import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnServiceTicket, createServiceTicket, getServiceTicket, listEligibleServiceSales, listServiceTickets } from './service.mjs';

const agent = { id: 'crm-agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
const manager = { ...agent, id: 'crm-manager', role: 'crm_manager' };
const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('valida perfil, escopo e entrada de atendimento antes de persistir', async () => {
  const noDatabase = { query: async () => assert.fail('não deveria consultar o banco') };
  await assert.rejects(createServiceTicket(noDatabase, manager, {}), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(listServiceTickets(noDatabase, agent, { status: 'INVALIDO' }), { code: 'CRM_SERVICE_INVALID_STATUS' });
  await assert.rejects(listEligibleServiceSales(noDatabase, agent, 'invalid'), { code: 'CRM_SERVICE_INVALID_ID' });
  await assert.rejects(actOnServiceTicket(noDatabase, agent, randomUUID(), 'start', { version: 0 }), { code: 'CRM_SERVICE_INVALID_INPUT' });
});

test('atendimento exige cliente ativo, isola filial e registra uma decisão concorrente', { skip: !testUrl }, async t => {
  const schema = 'erp_service_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: '-c search_path=' + schema });
  t.after(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA ' + schema);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql', './056-crm-service.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('external','main','Externa','BR-SP')`);
  const [partnerId, otherPartner, externalPartner, sale, wrongBranchSale, cancelledSale, unrelatedSale] = Array.from({ length: 7 }, () => randomUUID());
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES
    ($1,'co','Cliente A','00000000000001','customer'), ($2,'co','Cliente B','00000000000002','customer'),
    ($3,'external','Cliente externo','00000000000003','customer')`, [partnerId, otherPartner, externalPartner]);
  const snapshot = (id, status = 'CONFIRMED') => ({ customerPartner: { id }, status, currency: 'BRL', totalMinor: 1000 });
  await db.query(`INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES
    ($1,'co','main',$2), ($3,'co','other',$2), ($4,'co','main',$5), ($6,'co','main',$7)`,
    [sale, snapshot(partnerId), wrongBranchSale, cancelledSale, snapshot(partnerId, 'CANCELLED'), unrelatedSale, snapshot(otherPartner)]);

  const open = (changes = {}) => transaction(db, client => createServiceTicket(client, agent,
    { partnerId, salesOrderId: sale, subject: 'Entrega incompleta', description: 'Conferir os itens da expedição.', ...changes }));
  await assert.rejects(open({ partnerId: externalPartner }), { code: 'CUSTOMER_NOT_FOUND' });
  for (const invalidSale of [wrongBranchSale, cancelledSale, unrelatedSale]) {
    await assert.rejects(open({ salesOrderId: invalidSale }), { code: 'CRM_SERVICE_SALE_INELIGIBLE' });
  }
  const { orders } = await listEligibleServiceSales(db, agent, partnerId);
  assert.deepEqual(orders.map(order => order.id), [sale]);
  const ticket = await open();
  const noOrderTicket = await open({ salesOrderId: undefined });
  assert.equal(noOrderTicket.salesOrderId, null);
  assert.equal(ticket.status, 'OPEN');
  assert.equal(ticket.partnerName, 'Cliente A');
  assert.equal(ticket.salesOrderId, sale);
  assert.deepEqual((await listServiceTickets(db, { ...agent, branchId: 'other' })).tickets, []);
  await assert.rejects(getServiceTicket(db, { ...manager, companyId: 'external' }, ticket.id), { code: 'CRM_SERVICE_NOT_FOUND' });
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [partnerId]);
  await assert.rejects(open(), { code: 'INVALID_CUSTOMER' });
  const act = (actor, action, version) => transaction(db, client => actOnServiceTicket(client, actor, ticket.id, action,
    { version, reason: 'Conferência registrada' }));
  assert.equal((await act(agent, 'start', 1)).status, 'IN_PROGRESS');
  assert.equal((await act(agent, 'resolve', 2)).status, 'RESOLVED');
  await assert.rejects(act({ ...agent, role: 'crm_manager' }, 'close', 3), { code: 'CRM_SERVICE_SEGREGATION_REQUIRED' });
  const decisions = await Promise.allSettled([act(manager, 'close', 3), act(manager, 'close', 3)]);
  assert.equal(decisions.filter(decision => decision.status === 'fulfilled').length, 1);
  assert.equal(decisions.find(decision => decision.status === 'rejected').reason.code, 'CRM_SERVICE_STATE_CONFLICT');
  assert.deepEqual((await listServiceTickets(db, manager, { partnerId, status: 'CLOSED' })).tickets.map(row => row.id), [ticket.id]);
  assert.equal((await act(manager, 'reopen', 4)).status, 'OPEN');
  assert.deepEqual((await getServiceTicket(db, manager, ticket.id)).history.map(event => event.action),
    ['reopen', 'close', 'resolve', 'start', 'create']);
  await assert.rejects(db.query('DELETE FROM erp_crm_service_ticket_event WHERE ticket_id = $1', [ticket.id]), { code: 'P0001' });
  assert.equal((await db.query('SELECT snapshot FROM erp_sales_order WHERE id = $1', [sale])).rows[0].snapshot.status, 'CONFIRMED');
});
