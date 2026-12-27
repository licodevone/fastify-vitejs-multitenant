import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createSalesStore } from '../platform/sales-store.mjs';
import { createOpportunity } from './index.mjs';
import { actOnQuotation, convertQuotationToSale, createQuotation, exportQuotationRegistry, exportQuotationRevisionDossier, getQuotation,
  listQuotations, listQuotationsForSale, readQuotationSaleReadiness } from './quotations.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const agent = { id: 'agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
const manager = { ...agent, id: 'manager', role: 'crm_manager' };
const seller = { ...agent, id: 'seller', role: 'sales' };
const reference = { reason: 'Cotação comercial de teste' };

test('valida cotação e perfil antes da persistência', async () => {
  const offline = { query: async () => assert.fail('Cotação inválida não deveria acessar o banco') };
  await assert.rejects(listQuotations(offline, { ...agent, role: 'sales' }), { code: 'QUOTATION_ACCESS_DENIED' });
  await assert.rejects(listQuotations(offline, agent, { status: '' }), { code: 'CRM_QUOTATION_INVALID_STATUS' });
  await assert.rejects(readQuotationSaleReadiness(offline, manager), { code: 'QUOTATION_SALES_ACCESS_DENIED' });
  await assert.rejects(readQuotationSaleReadiness(offline, seller, { status: '' }), { code: 'QUOTATION_INVALID_SALE_READINESS_STATUS' });
  await assert.rejects(readQuotationSaleReadiness(offline, seller, { limit: '101' }), { code: 'QUOTATION_INVALID_SALE_READINESS_LIMIT' });
  await assert.rejects(readQuotationSaleReadiness(offline, seller, { partnerId: 'inválido' }), { code: 'QUOTATION_INVALID_ID' });
  await assert.rejects(exportQuotationRevisionDossier(offline, seller, randomUUID(), 1), { code: 'QUOTATION_ACCESS_DENIED' });
  await assert.rejects(exportQuotationRevisionDossier(offline, agent, randomUUID(), '01'), { code: 'QUOTATION_INVALID_REVISION' });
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
    '../master-data/005-master-data.sql', './015-crm.sql', '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql',
    './051-crm-quotations.sql', './053-crm-quotation-sales.sql']) {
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
  const sales = createSalesStore(db);
  const createDraft = (client, actor, payload) => sales.mutateWithClient(client, { actor, action: 'create', payload });
  const convert = (actor, id, version) => transaction(db, client =>
    convertQuotationToSale(client, actor, id, { ...reference, version }, createDraft));
  await assert.rejects(convert(seller, quote.id, 3), { code: 'QUOTATION_SALE_AMOUNT_UNSUPPORTED' });
  const unsupportedReport = await readQuotationSaleReadiness(db, seller, { status: 'BLOCKED' });
  assert.deepEqual(unsupportedReport.summary, { ready: '0', blocked: '1', converted: '0' });
  assert.deepEqual(unsupportedReport.quotations.map(row => [row.id, row.totalMinor, row.blockers]),
    [[quote.id, '27021597764222973', ['AMOUNT_UNSUPPORTED']]]);
  const revised = await act(agent, 'revise', 3, { lines: [{ sku: 'ITEM', quantity: 1, unitPriceMinor: 40 }] });
  assert.equal(revised.status, 'DRAFT');
  assert.equal(revised.revision, 2);
  assert.equal(revised.totalMinor, '40');
  assert.deepEqual(revised.revisions.map(row => row.totalMinor), ['40', '27021597764222973']);
  assert.deepEqual(revised.history.map(row => row.action), ['revise', 'approve', 'submit', 'create']);
  const firstDossier = await exportQuotationRevisionDossier(db, manager, quote.id, '1');
  assert.deepEqual(firstDossier, { schemaVersion: 1, quotationId: quote.id, opportunityId: opportunity.id, partnerId,
    currency: 'USD', snapshot: revised.revisions[1], history: revised.history.slice(1), conversion: null, historyTruncated: false });
  await assert.rejects(exportQuotationRevisionDossier(db, { ...manager, branchId: 'other' }, quote.id, 1),
    { code: 'QUOTATION_REVISION_NOT_FOUND' });
  await assert.rejects(exportQuotationRevisionDossier(db, manager, quote.id, 3), { code: 'QUOTATION_REVISION_NOT_FOUND' });
  await act(agent, 'submit', 4);
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [partnerId]);
  await assert.rejects(act(manager, 'approve', 5), { code: 'INVALID_CUSTOMER' });
  const rejected = await act(manager, 'reject', 5);
  assert.equal(rejected.status, 'REJECTED');
  assert.equal((await listQuotations(db, manager, { opportunityId: opportunity.id })).quotations[0].status, 'REJECTED');
  await assert.rejects(db.query('DELETE FROM erp_crm_quotation_event WHERE quotation_id = $1', [quote.id]));
  assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_sales_order')).rows[0].count, 0);

  await t.test('converte versão aprovada em um único rascunho, sem lançar estoque ou razão', async () => {
    await db.query('UPDATE erp_partner SET active = true WHERE id = $1', [partnerId]);
    const secondOpportunity = await transaction(db, client => createOpportunity(client, agent, {
      partnerId, title: 'Cotação para venda', currency: 'USD',
    }));
    const secondQuote = await transaction(db, client => createQuotation(client, agent, {
      ...reference, opportunityId: secondOpportunity.id, lines: [{ sku: 'ITEM', quantity: 3, unitPriceMinor: '499' }],
    }));
    const change = (actor, action, version) => transaction(db, client =>
      actOnQuotation(client, actor, secondQuote.id, action, { ...reference, version }));
    await assert.rejects(convert(seller, secondQuote.id, 1), { code: 'QUOTATION_STATE_CONFLICT' });
    const sent = await change(agent, 'submit', 1);
    const approved = await change(manager, 'approve', sent.version);
    await assert.rejects(convert(agent, approved.id, approved.version), { code: 'QUOTATION_SALES_ACCESS_DENIED' });
    await assert.rejects(convert({ ...seller, branchId: 'other' }, approved.id, approved.version), { code: 'QUOTATION_NOT_FOUND' });
    await assert.rejects(convert(seller, approved.id, sent.version), { code: 'QUOTATION_STATE_CONFLICT' });
    await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [partnerId]);
    await assert.rejects(convert(seller, approved.id, approved.version), { code: 'INVALID_CUSTOMER' });
    await db.query('UPDATE erp_product SET active = false WHERE sku = $1 AND company_id = $2', ['ITEM', seller.companyId]);
    const blocked = await readQuotationSaleReadiness(db, seller, { status: 'BLOCKED' });
    assert.deepEqual(blocked.quotations.map(row => [row.id, row.readinessStatus, row.blockers, row.unavailableSkus]),
      [[approved.id, 'BLOCKED', ['CUSTOMER_UNAVAILABLE', 'PRODUCT_UNAVAILABLE'], ['ITEM']]]);
    assert.deepEqual(await listQuotationsForSale(db, seller), { quotations: [], truncated: false });
    const otherBranch = await readQuotationSaleReadiness(db, { ...seller, branchId: 'other' });
    assert.deepEqual(otherBranch.summary, { ready: '0', blocked: '0', converted: '0' });
    assert.deepEqual(otherBranch.quotations, []);
    await db.query('UPDATE erp_partner SET active = true WHERE id = $1', [partnerId]);
    await assert.rejects(convert(seller, approved.id, approved.version), { code: 'QUOTATION_PRODUCT_UNAVAILABLE' });
    await db.query('UPDATE erp_product SET active = true WHERE sku = $1 AND company_id = $2', ['ITEM', seller.companyId]);
    const ready = await readQuotationSaleReadiness(db, seller, { status: 'READY' });
    assert.deepEqual(ready.quotations.map(row => [row.id, row.readinessStatus, row.blockers]), [[approved.id, 'READY', []]]);
    assert.deepEqual((await readQuotationSaleReadiness(db, seller, { status: 'BLOCKED' })).summary, ready.summary);
    assert.equal((await listQuotationsForSale(db, seller)).quotations[0].conversion, null);
    const decisions = await Promise.allSettled([convert(seller, approved.id, approved.version), convert(seller, approved.id, approved.version)]);
    const { order, conversion } = decisions.find(result => result.status === 'fulfilled').value;
    assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'QUOTATION_ALREADY_CONVERTED');
    assert.equal(order.status, 'DRAFT');
    assert.equal(order.creatorId, seller.id);
    assert.equal(order.currency, 'USD');
    assert.equal(order.customerPartner.id, partnerId);
    assert.equal(order.totalMinor, 1497);
    assert.deepEqual(order.items, [{ sku: 'ITEM', quantity: 3, unitPriceMinor: 499, totalMinor: 1497 }]);
    assert.equal(conversion.salesOrderId, order.id);
    assert.equal((await getQuotation(db, manager, approved.id)).conversion.salesOrderId, order.id);
    const nextRevision = await transaction(db, client => actOnQuotation(client, agent, approved.id, 'revise', {
      ...reference, version: approved.version, lines: [{ sku: 'ITEM', quantity: 1, unitPriceMinor: 100 }],
    }));
    assert.equal(nextRevision.revision, 2);
    const convertedDossier = await exportQuotationRevisionDossier(db, manager, approved.id, 1);
    assert.deepEqual(convertedDossier.conversion, nextRevision.conversion);
    assert.equal((await exportQuotationRevisionDossier(db, manager, approved.id, 2)).conversion, null);
    const sellerQuote = (await listQuotationsForSale(db, seller)).quotations[0];
    assert.equal(sellerQuote.version, approved.version);
    assert.equal(sellerQuote.revision, approved.revision);
    assert.equal(sellerQuote.totalMinor, '1497');
    assert.equal(sellerQuote.conversion.quotationVersion, approved.version);
    const linked = await readQuotationSaleReadiness(db, seller, { status: 'CONVERTED' });
    assert.deepEqual(linked.summary, { ready: '0', blocked: '0', converted: '1' });
    assert.deepEqual(linked.quotations.map(row => [row.revision, row.version, row.conversion.salesOrderId, row.blockers]),
      [[approved.revision, approved.version, order.id, []]]);
    await assert.rejects(db.query('DELETE FROM erp_crm_quotation_conversion WHERE quotation_id = $1', [approved.id]));
    const { rows } = await db.query(`SELECT (SELECT count(*)::int FROM erp_sales_order) AS orders,
      (SELECT count(*)::int FROM erp_stock_movement) AS movements, (SELECT count(*)::int FROM erp_ledger_entry) AS entries`);
    assert.deepEqual(rows[0], { orders: 1, movements: 0, entries: 0 });
  });

  await t.test('pagina a prontidão por cliente e restringe filtros e cursores à filial', async () => {
    const readyOpportunity = await transaction(db, client => createOpportunity(client, agent, { partnerId, title: 'Pronta para venda' }));
    const readyQuote = await transaction(db, async client => {
      const draft = await createQuotation(client, agent, { ...reference, opportunityId: readyOpportunity.id,
        lines: [{ sku: 'ITEM', quantity: 1, unitPriceMinor: '150' }] });
      const submitted = await actOnQuotation(client, agent, draft.id, 'submit', { ...reference, version: draft.version });
      return actOnQuotation(client, manager, draft.id, 'approve', { ...reference, version: submitted.version });
    });
    const selection = { partnerId: partnerId.toUpperCase(), limit: '1' };
    const first = await readQuotationSaleReadiness(db, seller, selection);
    assert.deepEqual(first.filters, { status: null, partnerId, limit: 1 });
    assert.equal(first.filteredCount, '2');
    assert.equal(first.nextCursor, readyQuote.id);
    assert.deepEqual(first.quotations.map(row => row.id), [readyQuote.id]);
    const next = await readQuotationSaleReadiness(db, seller, { ...selection, cursor: first.nextCursor });
    assert.deepEqual(next.summary, first.summary);
    assert.equal(next.filteredCount, '2');
    assert.equal(next.nextCursor, null);
    assert.deepEqual(next.quotations.map(row => row.readinessStatus), ['CONVERTED']);
    const byOpportunity = await readQuotationSaleReadiness(db, seller,
      { ...selection, opportunityId: readyOpportunity.id, status: 'BLOCKED' });
    assert.deepEqual(byOpportunity.summary, { ready: '1', blocked: '0', converted: '0' });
    assert.equal(byOpportunity.filteredCount, '0');
    assert.deepEqual(byOpportunity.quotations, []);
    await assert.rejects(readQuotationSaleReadiness(db, { ...seller, branchId: 'other' }, { cursor: first.nextCursor }),
      { code: 'QUOTATION_INVALID_SALE_READINESS_CURSOR' });
  });

  await t.test('filtra situação antes do limite, com oportunidade da filial', async () => {
    await transaction(db, async client => {
      for (let index = 0; index < 101; index++) {
        const recentOpportunity = await createOpportunity(client, agent, { partnerId, title: `Cotação recente ${index}` });
        await createQuotation(client, agent, { ...reference, opportunityId: recentOpportunity.id, lines });
      }
    });
    const all = await listQuotations(db, manager);
    assert.equal(all.truncated, true);
    assert.ok(!all.quotations.some(row => row.id === quote.id));
    const filtered = await listQuotations(db, manager, { status: 'REJECTED' });
    assert.equal(filtered.truncated, false);
    assert.deepEqual(filtered.quotations.map(row => row.id), [quote.id]);
    assert.deepEqual(await listQuotations(db, manager, { status: 'REJECTED', opportunityId: opportunity.id }), filtered);
    assert.deepEqual((await listQuotations(db, manager, { status: 'DRAFT', opportunityId: opportunity.id })).quotations, []);
    assert.deepEqual((await listQuotations(db, { ...manager, branchId: 'other' }, { status: 'REJECTED' })).quotations, []);
    const selection = { status: 'REJECTED', opportunityId: opportunity.id };
    assert.deepEqual(await exportQuotationRegistry(db, manager, selection), { schemaVersion: 1, filters: selection, ...filtered });
    assert.deepEqual(await exportQuotationRegistry(db, manager),
      { schemaVersion: 1, filters: { opportunityId: null, status: null }, ...all });
    assert.deepEqual(await exportQuotationRegistry(db, { ...manager, branchId: 'other' }, selection),
      { schemaVersion: 1, filters: selection, quotations: [], truncated: false });
    await assert.rejects(exportQuotationRegistry(db, { ...manager, role: 'sales' }, selection), { code: 'QUOTATION_ACCESS_DENIED' });
    await assert.rejects(exportQuotationRegistry(db, manager, { status: 'INVALID' }), { code: 'CRM_QUOTATION_INVALID_STATUS' });
    await assert.rejects(exportQuotationRegistry(db, manager, { opportunityId: 'INVALID' }), { code: 'QUOTATION_INVALID_ID' });
  });
});
