import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createOpportunity } from './index.mjs';
import { actOnQuotation, createQuotation, getQuotation, listQuotations } from './quotations.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const agent = { id: 'agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
const manager = { ...agent, id: 'manager', role: 'crm_manager' };
const reference = { reason: 'Cotação comercial de teste' };

test('valida cotação e perfil antes da persistência', async () => {
  const offline = { query: async () => assert.fail('Cotação inválida não deveria acessar o banco') };
  await assert.rejects(listQuotations(offline, { ...agent, role: 'sales' }), { code: 'QUOTATION_ACCESS_DENIED' });
  await assert.rejects(createQuotation(offline, manager, {}), { code: 'QUOTATION_ACCESS_DENIED' });
  await assert.rejects(createQuotation(offline, agent, { ...reference, lines: [{ sku: 'ITEM', quantity: 1, unitPriceMinor: 0.5 }] }), { code: 'QUOTATION_INVALID_PRICE' });
  await assert.rejects(actOnQuotation(offline, manager, randomUUID(), 'approve', { ...reference, version: 1, lines: [] }), { code: 'QUOTATION_INVALID_VERSION' });
});

test('congela preços exatos, mantém versões independentes e exige revisão segregada', { skip: !url }, async t => {
  const schema = `erp_quotation_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', './015-crm.sql', './051-crm-quotations.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('external','main','Externa','BR-SP');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','ITEM','Item','UN'), ('external','OUTRO','Outro','UN');`);
  const partnerId = randomUUID();
  await db.query("INSERT INTO erp_partner (id,company_id,name,tax_id,kind) VALUES ($1,'co','Cliente','00000000000002','customer')", [partnerId]);
  const opportunity = await transaction(db, client => createOpportunity(client, agent, { partnerId, title: 'Cotação de equipamento', currency: 'USD' }));
  const lines = [{ sku: 'ITEM', quantity: 3, unitPriceMinor: '9007199254740991' }];
  const start = (actor, items = lines) => transaction(db, client => createQuotation(client, actor, { ...reference, opportunityId: opportunity.id, lines: items }));
  await assert.rejects(start({ ...agent, branchId: 'other' }), { code: 'QUOTATION_OPPORTUNITY_NOT_FOUND' });
  await assert.rejects(start(agent, [{ ...lines[0], sku: 'OUTRO' }]), { code: 'QUOTATION_PRODUCT_UNAVAILABLE' });
  const quote = await start(agent);
  assert.equal(quote.status, 'DRAFT');
  assert.equal(quote.currency, 'USD');
  assert.equal(quote.totalMinor, '27021597764222973');
  assert.equal(quote.lines[0].totalMinor, quote.totalMinor);
  await assert.rejects(start(agent), { code: 'QUOTATION_ALREADY_EXISTS' });
  await assert.rejects(getQuotation(db, { ...manager, branchId: 'other' }, quote.id), { code: 'QUOTATION_NOT_FOUND' });
  async function act(actor, action, version, changes = {}) {
    return transaction(db, client => actOnQuotation(client, actor, quote.id, action, { ...reference, version, ...changes }));
  }
  const submitted = await act(agent, 'submit', 1);
  assert.equal(submitted.status, 'SUBMITTED');
  await assert.rejects(act({ ...manager, id: agent.id }, 'approve', 2), { code: 'QUOTATION_SEGREGATION_REQUIRED' });
  const outcomes = await Promise.allSettled([act(manager, 'approve', 2), act(manager, 'approve', 2)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'QUOTATION_STATE_CONFLICT');
  const revised = await act(agent, 'revise', 3, { lines: [{ sku: 'ITEM', quantity: 1, unitPriceMinor: 40 }] });
  assert.equal(revised.status, 'DRAFT');
  assert.equal(revised.revision, 2);
  assert.equal(revised.totalMinor, '40');
  assert.deepEqual(revised.revisions.map(row => row.totalMinor), ['40', '27021597764222973']);
  assert.deepEqual(revised.history.map(row => row.action), ['revise', 'approve', 'submit', 'create']);
  await act(agent, 'submit', 4);
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [partnerId]);
  await assert.rejects(act(manager, 'approve', 5), { code: 'INVALID_CUSTOMER' });
  const rejected = await act(manager, 'reject', 5);
  assert.equal(rejected.status, 'REJECTED');
  assert.equal((await listQuotations(db, manager, { opportunityId: opportunity.id })).quotations[0].status, 'REJECTED');
  await assert.rejects(db.query('DELETE FROM erp_crm_quotation_event WHERE quotation_id = $1', [quote.id]));
  assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_sales_order')).rows[0].count, 0);
});
