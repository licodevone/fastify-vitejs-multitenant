import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { getCustomerPortal, getCustomerPortalGrant, getCustomerPortalOrder, setCustomerPortalGrant } from './customer-portal.mjs';

const manager = { id: 'manager', role: 'crm_manager', companyId: 'co', branchId: 'main' };
const portalUser = { ...manager, id: 'main-customer_portal', role: 'customer_portal' };
const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('portal exige a identidade de demonstração dedicada e restringe a gestão à gerência comercial', async () => {
  const noDb = { query: async () => assert.fail('não deveria consultar o banco') };
  await assert.rejects(getCustomerPortal(noDb, manager), { code: 'CRM_PORTAL_ACCESS_DENIED' });
  await assert.rejects(getCustomerPortal(noDb, { ...portalUser, id: 'other-customer_portal' }), { code: 'CRM_PORTAL_ACCESS_DENIED' });
  await assert.rejects(getCustomerPortal(noDb, portalUser, { limit: '101' }), { code: 'CRM_PORTAL_INVALID_LIMIT' });
  await assert.rejects(getCustomerPortal(noDb, portalUser, { ordersCursor: '' }), { code: 'CRM_PORTAL_INVALID_CURSOR' });
  await assert.rejects(getCustomerPortalOrder(noDb, manager, randomUUID()), { code: 'CRM_PORTAL_ACCESS_DENIED' });
  await assert.rejects(getCustomerPortalOrder(noDb, portalUser, 'invalid'), { code: 'CRM_PORTAL_ORDER_NOT_FOUND' });
  await assert.rejects(getCustomerPortalGrant(noDb, portalUser), { code: 'CRM_PORTAL_ACCESS_DENIED' });
  await assert.rejects(setCustomerPortalGrant(noDb, portalUser, {}), { code: 'CRM_PORTAL_ACCESS_DENIED' });
  await assert.rejects(setCustomerPortalGrant(noDb, manager, { version: 0, partnerId: randomUUID(), branchId: 'other', reason: 'Não autorizado' }),
    { code: 'CRM_PORTAL_INVALID_GRANT' });
});

test('portal filtra dados no servidor, preserva a evidência da concessão e revoga a consulta em sessões existentes', { skip: !testUrl }, async t => {
  const schema = 'erp_portal_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: '-c search_path=' + schema });
  t.after(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA ' + schema);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql',
    './056-crm-service.sql', './057-crm-service-levels.sql', './060-crm-customer-portal.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('external','main','Externa','BR-SP')`);
  const [first, second, external, sale, draft, otherSale, otherBranchSale, ticket, draftTicket, otherTicket, otherBranchTicket] =
    Array.from({ length: 11 }, () => randomUUID());
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES
    ($1,'co','Cliente A','00000000000001','customer'), ($2,'co','Cliente B','00000000000002','customer'),
    ($3,'external','Cliente externo','00000000000003','customer')`, [first, second, external]);
  const snapshot = (id, status = 'CONFIRMED') => ({
    customerPartner: { id, taxId: 'dado protegido' }, status, currency: 'BRL', totalMinor: 1000, journal: ['interno'],
  });
  const shipmentDate = '2026-01-02T10:00:00.000Z';
  const partial = { ...snapshot(first, 'PARTIALLY_SHIPPED'),
    items: [{ sku: 'CAIXA', quantity: 4, unitPriceMinor: 30 }, { sku: 'FITA', quantity: 1 }],
    shipments: [{ occurredAt: '2026-01-01T10:00:00.000Z', items: [{ sku: 'CAIXA', quantity: 1, positionId: 'privado' }] },
      { occurredAt: shipmentDate, items: [{ sku: 'CAIXA', quantity: 2, lotCode: 'interno' }] }] };
  await db.query(`INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES
    ($1,'co','main',$2), ($3,'co','main',$4), ($5,'co','main',$6), ($7,'co','other',$2)`,
  [sale, partial, draft, snapshot(first, 'DRAFT'), otherSale, snapshot(second), otherBranchSale]);
  await db.query(`INSERT INTO erp_crm_service_ticket
    (id, company_id, branch_id, partner_id, partner_name, sales_order_id, subject, description, created_by)
    VALUES ($1,'co','main',$2,'A',$3,'Entrega','nota interna','agent'),
      ($4,'co','main',$2,'A',$5,'Reserva','nota interna','agent'),
      ($6,'co','main',$7,'B',$8,'Outro cliente','nota interna','agent'),
      ($9,'co','other',$2,'A',$10,'Outra filial','nota interna','agent')`,
  [ticket, first, sale, draftTicket, draft, otherTicket, second, otherSale, otherBranchTicket, otherBranchSale]);
  const change = (version, partnerId) => transaction(db, client => setCustomerPortalGrant(client, manager,
    { version, partnerId, reason: 'Revisão de concessão' }));
  assert.equal((await getCustomerPortal(db, portalUser)).customer, null);
  await assert.rejects(getCustomerPortalOrder(db, portalUser, sale), { code: 'CRM_PORTAL_ORDER_NOT_FOUND' });
  assert.deepEqual(await getCustomerPortalGrant(db, manager), { grant: null });
  await assert.rejects(change(0, external), { code: 'CUSTOMER_NOT_FOUND' });
  const grant = await change(0, first);
  assert.equal(grant.version, 1);
  assert.equal(grant.active, true);
  const view = await getCustomerPortal(db, portalUser);
  assert.deepEqual(view.customer, { id: first, name: 'Cliente A' });
  assert.deepEqual(view.orders.map(order => order.id), [sale]);
  assert.equal(view.orders[0].totalMinor, '1000');
  assert.equal(view.orders[0].journal, undefined);
  assert.deepEqual(view.tickets.map(record => record.id).sort(), [ticket, draftTicket].sort());
  assert.equal(view.tickets.find(record => record.id === draftTicket).salesOrderId, null);
  assert.equal(view.tickets[0].description, undefined);
  assert.equal(view.tickets[0].createdBy, undefined);
  const detail = await getCustomerPortalOrder(db, portalUser, sale);
  assert.deepEqual(detail, { id: sale, status: 'PARTIALLY_SHIPPED', currency: 'BRL', totalMinor: '1000',
    updatedAt: new Date(view.orders[0].updatedAt), lastShipmentAt: new Date(shipmentDate), items: [
      { sku: 'CAIXA', orderedQuantity: '4', shippedQuantity: '3', pendingQuantity: '1' },
      { sku: 'FITA', orderedQuantity: '1', shippedQuantity: '0', pendingQuantity: '1' },
    ] });
  for (const hidden of [draft, otherSale, otherBranchSale]) {
    await assert.rejects(getCustomerPortalOrder(db, portalUser, hidden), { code: 'CRM_PORTAL_ORDER_NOT_FOUND' });
  }
  const secondVisibleSale = randomUUID();
  await db.query(`INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot, updated_at)
    VALUES ($1, 'co', 'main', $2, '2026-01-01T00:00:00.123456Z')`, [secondVisibleSale, snapshot(first, 'SHIPPED')]);
  await db.query(`UPDATE erp_sales_order SET updated_at = '2026-01-01T00:00:00.123456Z' WHERE id = $1`, [sale]);
  const firstPage = await getCustomerPortal(db, portalUser, { limit: '1' });
  const [earlierOrder, laterOrder] = [sale, secondVisibleSale].sort().reverse();
  assert.equal(firstPage.nextOrdersCursor, earlierOrder);
  assert.equal(firstPage.nextTicketsCursor, firstPage.tickets[0].id);
  const secondOrderPage = await getCustomerPortal(db, portalUser, { limit: 1, ordersCursor: firstPage.nextOrdersCursor });
  assert.deepEqual(secondOrderPage.orders.map(row => row.id), [laterOrder]);
  assert.equal(secondOrderPage.ordersTruncated, false);
  assert.deepEqual(secondOrderPage.tickets, firstPage.tickets);
  const secondTicketPage = await getCustomerPortal(db, portalUser, { limit: 1, ticketsCursor: firstPage.nextTicketsCursor });
  assert.deepEqual(secondTicketPage.orders, firstPage.orders);
  assert.notEqual(secondTicketPage.tickets[0].id, firstPage.tickets[0].id);
  assert.equal(secondTicketPage.ticketsTruncated, false);
  const bothNext = await getCustomerPortal(db, portalUser, { limit: 1, ordersCursor: earlierOrder, ticketsCursor: firstPage.nextTicketsCursor });
  assert.deepEqual(bothNext.orders, secondOrderPage.orders);
  assert.deepEqual(bothNext.tickets, secondTicketPage.tickets);
  for (const ordersCursor of [draft, otherSale, otherBranchSale, ticket]) {
    await assert.rejects(getCustomerPortal(db, portalUser, { ordersCursor }), { code: 'CRM_PORTAL_INVALID_CURSOR' });
  }
  for (const ticketsCursor of [otherTicket, otherBranchTicket, sale]) {
    await assert.rejects(getCustomerPortal(db, portalUser, { ticketsCursor }), { code: 'CRM_PORTAL_INVALID_CURSOR' });
  }
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [first]);
  await assert.rejects(getCustomerPortal(db, portalUser, { ordersCursor: earlierOrder }), { code: 'CRM_PORTAL_INVALID_CURSOR' });
  assert.equal((await getCustomerPortal(db, portalUser)).customer, null);
  await assert.rejects(getCustomerPortalOrder(db, portalUser, sale), { code: 'CRM_PORTAL_ORDER_NOT_FOUND' });
  assert.equal((await getCustomerPortalGrant(db, manager)).grant.active, false);
  const racing = await Promise.allSettled([change(1, second), change(1, null)]);
  assert.equal(racing.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(racing.find(result => result.status === 'rejected').reason.code, 'CRM_PORTAL_GRANT_CONFLICT');
  const latest = (await getCustomerPortalGrant(db, manager)).grant;
  if (latest.active) await change(latest.version, null);
  const revoked = await getCustomerPortal(db, portalUser);
  assert.equal(revoked.customer, null);
  assert.deepEqual(revoked.tickets, []);
  assert.deepEqual(revoked.orders, []);
  await assert.rejects(getCustomerPortalOrder(db, portalUser, sale), { code: 'CRM_PORTAL_ORDER_NOT_FOUND' });
  await assert.rejects(db.query('DELETE FROM erp_crm_customer_portal_grant WHERE version = 1'), /append-only/);
});
