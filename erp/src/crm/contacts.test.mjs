import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnContact, createContact, exportContactRegistry, getContact, listContacts } from './contacts.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const agent = { id: 'agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
const manager = { ...agent, id: 'manager', role: 'crm_manager' };
const outsider = { ...agent, role: 'sales' };

test('contatos validam perfil, campos e filtros antes de acessar o banco', async () => {
  const offline = { query: async () => assert.fail('O banco não deveria ser consultado.') };
  await assert.rejects(listContacts(offline, outsider), { code: 'CRM_CONTACT_ACCESS_DENIED' });
  await assert.rejects(listContacts(offline, agent, { cursor: '' }), { code: 'CRM_CONTACT_INVALID_ID' });
  await assert.rejects(listContacts(offline, agent, { status: '' }), { code: 'CRM_CONTACT_INVALID_STATUS' });
  await assert.rejects(listContacts(offline, agent, { name: ' ' }), { code: 'CRM_CONTACT_INVALID_FIELDS' });
  await assert.rejects(listContacts(offline, agent, { limit: '0' }), { code: 'CRM_CONTACT_INVALID_LIMIT' });
  await assert.rejects(exportContactRegistry(offline, agent, { limit: '101' }), { code: 'CRM_CONTACT_INVALID_LIMIT' });
  await assert.rejects(exportContactRegistry(offline, outsider), { code: 'CRM_CONTACT_ACCESS_DENIED' });
  await assert.rejects(exportContactRegistry(offline, agent, { partnerId: 'INVÁLIDO' }), { code: 'CRM_CONTACT_INVALID_ID' });
  await assert.rejects(createContact(offline, manager, {}), { code: 'CRM_CONTACT_ACCESS_DENIED' });
  await assert.rejects(createContact(offline, agent, { name: 'Contato', workEmail: 'texto@' }), { code: 'CRM_CONTACT_INVALID_EMAIL' });
  await assert.rejects(createContact(offline, agent, { name: 'Contato', documentNumber: 'proibido' }), { code: 'CRM_CONTACT_INVALID_FIELDS' });
  await assert.rejects(actOnContact(offline, agent, randomUUID(), 'deactivate', { version: 1 }), { code: 'CRM_CONTACT_ACCESS_DENIED' });
});

test('contatos comerciais versionam revisões e decisões com escopo e histórico mínimo', { skip: !url }, async t => {
  const schema = `erp_contact_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../accounting/004-accounting.sql', '../master-data/005-master-data.sql', './040-crm-contacts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('external','main','Externa','BR-SP');`);
  const customer = randomUUID();
  const otherCustomer = randomUUID();
  const supplier = randomUUID();
  const external = randomUUID();
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES
    ($1,'co','Cliente de teste','00000000000001','customer'), ($2,'co','Outro cliente','00000000000002','both'),
    ($3,'co','Fornecedor sintético','00000000000003','supplier'), ($4,'external','Externo','00000000000001','customer')`,
  [customer, otherCustomer, supplier, external]);
  const create = (actor, partnerId = customer) => transaction(db, client => createContact(client, actor, {
    partnerId, name: 'Contato de teste', jobTitle: 'Compras', workEmail: 'compras@example.test',
  }));
  const act = (id, action, actor, version, input = {}) => transaction(db, client => actOnContact(client, actor, id, action, {
    version, reason: 'Registro sintético', ...input,
  }));
  const remote = { ...agent, branchId: 'other' };
  const externalAgent = { ...agent, companyId: 'external' };
  await assert.rejects(create(agent, supplier), { code: 'INVALID_CUSTOMER' });
  await assert.rejects(create(agent, external), { code: 'CUSTOMER_NOT_FOUND' });
  const created = await create(agent);
  await create(remote);
  await create(agent, otherCustomer);
  assert.equal(created.partnerName, 'Cliente de teste');
  assert.equal(created.version, 1);
  assert.equal((await listContacts(db, manager, { partnerId: customer })).contacts.length, 1);
  const initialExport = await exportContactRegistry(db, manager, { partnerId: customer.toUpperCase(), status: 'ACTIVE' });
  const metadata = ({ id, partnerId, active, version, createdAt, updatedAt }) => ({ id, partnerId, active, version, createdAt, updatedAt });
  assert.deepEqual(initialExport, {
    schemaVersion: 1, filters: { partnerId: customer, cursor: null, status: 'ACTIVE' },
    contacts: [metadata(created)], nextCursor: null,
  });
  assert.deepEqual((await exportContactRegistry(db, externalAgent)).contacts, []);
  assert.deepEqual((await listContacts(db, externalAgent)).contacts, []);
  await assert.rejects(getContact(db, remote, created.id), { code: 'CRM_CONTACT_NOT_FOUND' });
  const edits = await Promise.allSettled([
    act(created.id, 'revise', agent, 1, { workEmail: null }),
    act(created.id, 'revise', agent, 1, { workEmail: null }),
  ]);
  assert.equal(edits.filter(edit => edit.status === 'fulfilled').length, 1);
  assert.equal(edits.find(edit => edit.status === 'rejected').reason.code, 'CRM_CONTACT_VERSION_CONFLICT');
  const revised = edits.find(edit => edit.status === 'fulfilled').value;
  assert.equal(revised.workEmail, null);
  assert.equal(revised.jobTitle, 'Compras');
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [customer]);
  const inactive = await act(created.id, 'deactivate', manager, 2);
  assert.equal(inactive.active, false);
  await db.query(`INSERT INTO erp_crm_contact (id, company_id, branch_id, partner_id, name, created_by)
    SELECT ('00000000-0000-0000-0000-' || lpad(position::text, 12, '0'))::uuid,
      'co', 'main', $1, 'Contatos ativos para paginação', 'agent'
    FROM generate_series(1, 51) position`, [customer]);
  const all = await listContacts(db, manager, { partnerId: customer, status: 'ALL' });
  assert.equal(all.contacts.length, 50);
  assert.ok(!all.contacts.some(contact => contact.id === created.id));
  const activePage = await listContacts(db, manager, { partnerId: customer, status: 'ACTIVE' });
  assert.equal(activePage.contacts.length, 50);
  assert.ok(activePage.contacts.every(contact => contact.active));
  const lastActive = await listContacts(db, manager, { partnerId: customer, status: 'ACTIVE', cursor: activePage.nextCursor });
  assert.equal(lastActive.contacts.length, 1);
  assert.equal(lastActive.contacts[0].active, true);
  assert.equal(lastActive.nextCursor, null);
  const search = { partnerId: customer, status: 'ACTIVE', name: '  ATIVOS PARA paginação  ', limit: '50' };
  const firstSearch = await listContacts(db, manager, search);
  assert.deepEqual(firstSearch, { ...activePage, total: '51' });
  const secondSearch = await listContacts(db, manager, { ...search, cursor: firstSearch.nextCursor });
  assert.deepEqual(secondSearch, { ...lastActive, total: '51' });
  const finalSearch = await listContacts(db, manager, { ...search, cursor: secondSearch.contacts[0].id });
  assert.deepEqual(finalSearch, { contacts: [], nextCursor: null, total: '51' });
  const absentSearch = await listContacts(db, manager, { ...search, name: '%' });
  assert.deepEqual(absentSearch, { contacts: [], nextCursor: null, total: '0' });
  const scopedSearch = await listContacts(db, remote, { ...search, name: 'contato de teste' });
  assert.equal(scopedSearch.total, '1');
  assert.ok(scopedSearch.contacts.every(contact => contact.id !== created.id));
  const searchExport = await exportContactRegistry(db, manager, search);
  assert.deepEqual(searchExport, {
    schemaVersion: 1, filters: { partnerId: customer, cursor: null, status: 'ACTIVE', nameSearchApplied: true, limit: 50 },
    contacts: firstSearch.contacts.map(metadata), nextCursor: firstSearch.nextCursor, total: '51',
  });
  const firstExport = await exportContactRegistry(db, manager, { partnerId: customer, status: 'ACTIVE' });
  assert.deepEqual(firstExport.contacts, activePage.contacts.map(metadata));
  assert.equal(firstExport.nextCursor, activePage.nextCursor);
  const finalExport = await exportContactRegistry(db, manager, { partnerId: customer, status: 'ACTIVE', cursor: firstExport.nextCursor });
  assert.deepEqual(finalExport, {
    schemaVersion: 1, filters: { partnerId: customer, cursor: firstExport.nextCursor, status: 'ACTIVE' },
    contacts: lastActive.contacts.map(metadata), nextCursor: null,
  });
  const archived = await listContacts(db, manager, { partnerId: customer, status: 'INACTIVE' });
  assert.deepEqual(archived.contacts.map(contact => contact.id), [created.id]);
  assert.equal(archived.nextCursor, null);
  assert.deepEqual((await listContacts(db, remote, { partnerId: customer, status: 'INACTIVE' })).contacts, []);
  assert.deepEqual((await exportContactRegistry(db, remote, { partnerId: customer, status: 'INACTIVE' })).contacts, []);
  assert.deepEqual((await listContacts(db, externalAgent, { status: 'INACTIVE' })).contacts, []);
  await assert.rejects(act(created.id, 'reactivate', manager, 3), { code: 'INVALID_CUSTOMER' });
  await db.query('UPDATE erp_partner SET active = true WHERE id = $1', [customer]);
  assert.equal((await act(created.id, 'reactivate', manager, 3)).active, true);
  assert.deepEqual((await listContacts(db, manager, { partnerId: customer, status: 'INACTIVE' })).contacts, []);
  const { history } = await getContact(db, manager, created.id);
  assert.deepEqual(history.map(event => event.action), ['reactivate', 'deactivate', 'revise', 'create']);
  assert.deepEqual(history[2].changedFields, ['workEmail']);
  assert.ok(!JSON.stringify(history).includes('compras@example.test'));
  await assert.rejects(db.query('UPDATE erp_crm_contact_event SET reason = $1 WHERE contact_id = $2 AND version = 2',
    ['Reescrita', created.id]));
});
