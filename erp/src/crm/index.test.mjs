import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnOpportunity, createOpportunity, exportOpportunityRegistry, getOpportunity, listEligibleSalesOrders, listOpportunities,
  readOpportunityRegistry } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('filtro de situação rejeita valores inválidos antes de consultar oportunidades', async () => {
  const agent = { id: 'agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
  for (const status of ['UNKNOWN', '', 'open', ['OPEN', 'WON']]) {
    await assert.rejects(listOpportunities(null, agent, { status }), { code: 'INVALID_CRM_OPPORTUNITY_STATUS' });
    await assert.rejects(exportOpportunityRegistry(null, agent, { status }), { code: 'INVALID_CRM_OPPORTUNITY_STATUS' });
  }
  await assert.rejects(listOpportunities(null, { ...agent, role: 'employee' }, { status: 'OPEN' }),
    { code: 'CRM_ACCESS_DENIED' });
  await assert.rejects(exportOpportunityRegistry(null, { ...agent, role: 'employee' }), { code: 'CRM_ACCESS_DENIED' });
  await assert.rejects(readOpportunityRegistry(null, agent, { currency: 'brl' }), { code: 'INVALID_CRM_CURRENCY' });
  await assert.rejects(readOpportunityRegistry(null, agent, { partnerId: 'parceiro' }), { code: 'INVALID_CRM_IDENTIFIER' });
  for (const limit of ['0', '101', '2.5', '010', null]) {
    await assert.rejects(readOpportunityRegistry(null, agent, { limit }), { code: 'INVALID_CRM_OPPORTUNITY_LIMIT' });
  }
  await assert.rejects(readOpportunityRegistry(null, agent, { cursor: 'cursor' }), { code: 'INVALID_CRM_IDENTIFIER' });
});

test('oportunidades preservam identidade, escopo, segregação e histórico de vínculo', { skip: !url }, async t => {
  const schema = `erp_crm_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', './015-crm.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const partner = async (company, kind, taxId, active = true) => {
    const id = randomUUID();
    await db.query('INSERT INTO erp_partner (id,company_id,name,tax_id,kind,active) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, company, 'Cliente de teste', taxId, kind, active]);
    return id;
  };
  const customer = await partner('co', 'customer', '00000000000001');
  const differentCustomer = await partner('co', 'both', '00000000000002');
  const supplier = await partner('co', 'supplier', '00000000000003');
  const inactive = await partner('co', 'customer', '00000000000004', false);
  const external = await partner('external', 'customer', '00000000000001');
  const sale = async (branchId, partnerId, status = 'DRAFT') => {
    const id = randomUUID();
    const snapshot = { id, customer: 'Cliente de teste', status, totalMinor: 1000, currency: 'BRL',
      ...(partnerId ? { customerPartner: { id: partnerId } } : {}) };
    await db.query("INSERT INTO erp_sales_order (id,company_id,branch_id,snapshot) VALUES ($1,'co',$2,$3)", [id, branchId, snapshot]);
    return id;
  };
  const wrongPartySale = await sale('main', differentCustomer);
  const cancelledSale = await sale('main', customer, 'CANCELLED');
  const legacySale = await sale('main');
  const wrongBranchSale = await sale('other', customer);
  const eligibleSale = await sale('main', customer);
  const concurrentSale = await sale('main', customer, 'CONFIRMED');
  const agent = { id: 'agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
  const manager = { ...agent, id: 'manager', role: 'crm_manager' };
  const other = { ...agent, branchId: 'other' };
  const create = (actor, partnerId = customer) => transaction(db, client =>
    createOpportunity(client, actor, { partnerId, title: 'Venda de teste', estimatedAmountMinor: 2300 }));
  const act = (actor, id, action, salesOrderId) => transaction(db, client =>
    actOnOpportunity(client, actor, id, action, { reason: 'Evidência do piloto', salesOrderId }));

  await assert.rejects(create(manager), { code: 'CRM_ACCESS_DENIED' });
  await assert.rejects(create(agent, supplier), { code: 'CRM_CUSTOMER_INELIGIBLE' });
  await assert.rejects(create(agent, inactive), { code: 'CRM_CUSTOMER_INELIGIBLE' });
  await assert.rejects(create(agent, external), { code: 'CRM_PARTNER_NOT_FOUND' });
  const first = await create(agent);
  assert.deepEqual(await listOpportunities(db, other), []);
  await assert.rejects(getOpportunity(db, other, first.id), { code: 'CRM_OPPORTUNITY_NOT_FOUND' });
  await assert.rejects(act(agent, first.id, 'propose'), { code: 'CRM_STATE_CONFLICT' });
  await act(agent, first.id, 'qualify');
  await act(agent, first.id, 'propose');
  await assert.rejects(act(agent, first.id, 'win'), { code: 'CRM_ACCESS_DENIED' });
  await assert.rejects(act({ ...manager, id: agent.id }, first.id, 'win'), { code: 'CRM_SEGREGATION_REQUIRED' });
  assert.deepEqual(new Set((await listEligibleSalesOrders(db, manager, first.id)).map(({ id }) => id)), new Set([eligibleSale, concurrentSale]));
  for (const rejectedSale of [wrongPartySale, cancelledSale, legacySale]) {
    await assert.rejects(act(manager, first.id, 'win', rejectedSale), { code: 'CRM_SALE_INELIGIBLE' });
  }
  await assert.rejects(act(manager, first.id, 'win', wrongBranchSale), { code: 'CRM_SALE_NOT_FOUND' });
  const won = await act(manager, first.id, 'win', eligibleSale);
  assert.equal(won.status, 'WON');
  assert.equal(won.salesOrderId, eligibleSale);
  assert.deepEqual(won.history.map(event => event.action), ['create', 'qualify', 'propose', 'win']);
  assert.equal(won.history.at(-1).salesOrderId, eligibleSale);
  await assert.rejects(act(manager, first.id, 'lose'), { code: 'CRM_STATE_CONFLICT' });
  await assert.rejects(act(manager, first.id, 'link', concurrentSale), { code: 'CRM_STATE_CONFLICT' });

  const separatelyWon = await Promise.all([1, 2].map(async () => {
    const open = await create(agent);
    await act(agent, open.id, 'qualify');
    await act(agent, open.id, 'propose');
    return act(manager, open.id, 'win');
  }));
  const links = await Promise.allSettled(separatelyWon.map(({ id }) => act(manager, id, 'link', concurrentSale)));
  assert.equal(links.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(links.find(result => result.status === 'rejected').reason.code, 'CRM_SALE_ALREADY_LINKED');
  assert.equal((await getOpportunity(db, agent, links.find(result => result.status === 'fulfilled').value.id)).history.at(-1).action, 'link');

  const pending = await create(agent);
  await create(other);
  const externalAgent = { ...agent, companyId: 'external' };
  await create(externalAgent, external);
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [customer]);
  await assert.rejects(act(agent, pending.id, 'qualify'), { code: 'CRM_CUSTOMER_INELIGIBLE' });
  const lost = await act(manager, pending.id, 'lose');
  assert.equal(lost.status, 'LOST');
  assert.equal(lost.partnerName, 'Cliente de teste');

  await t.test('filtra no escopo da filial antes do limite das ocorrências mais recentes', async () => {
    await db.query(`INSERT INTO erp_crm_opportunity (id, company_id, branch_id, partner_id, partner_name,
      partner_version, title, currency, status, created_by, updated_at)
      SELECT gen_random_uuid(), 'co', 'main', $1, 'Cliente de teste', 1, 'Nova oportunidade', 'BRL',
        'OPEN', 'agent', statement_timestamp() + interval '101 seconds'
      FROM generate_series(1, 101) AS n`, [customer]);

    const unfiltered = await listOpportunities(db, agent);
    const open = await listOpportunities(db, agent, { status: 'OPEN' });
    assert.equal(open.length, 100);
    assert.deepEqual(open, unfiltered);
    assert.ok(open.every(row => row.companyId === 'co' && row.branchId === 'main' && row.status === 'OPEN'));
    assert.deepEqual((await listOpportunities(db, manager, { status: 'LOST' })).map(row => row.id), [lost.id]);
    assert.deepEqual(await listOpportunities(db, other, { status: 'LOST' }), []);
    assert.deepEqual(await listOpportunities(db, externalAgent, { status: 'LOST' }), []);

    const openReport = await exportOpportunityRegistry(db, agent, { status: 'OPEN' });
    const openSummary = { status: 'OPEN', currency: 'BRL', opportunityCount: '101', estimatedTotalMinor: '0',
      missingEstimateCount: '101', linkedSaleCount: '0' };
    assert.deepEqual(openReport, { schemaVersion: 1, filters: { status: 'OPEN' }, opportunities: open, truncated: true, summary: [openSummary] });
    const firstPage = await readOpportunityRegistry(db, agent, { status: 'OPEN', limit: '100' });
    assert.deepEqual(firstPage, { opportunities: open, summary: [openSummary], truncated: true, nextCursor: open.at(-1).id });
    const nextSelection = { status: 'OPEN', limit: '100', cursor: firstPage.nextCursor.toUpperCase() };
    const lastPage = await readOpportunityRegistry(db, agent, nextSelection);
    assert.equal(lastPage.opportunities.length, 1);
    assert.ok(lastPage.opportunities[0].id < open.at(-1).id);
    assert.deepEqual(lastPage.summary, [openSummary]);
    assert.equal(lastPage.truncated, false);
    assert.deepEqual(await exportOpportunityRegistry(db, agent, nextSelection), {
      schemaVersion: 1, filters: { ...nextSelection, limit: 100, cursor: firstPage.nextCursor }, ...lastPage,
    });
    for (const actor of [other, externalAgent]) {
      await assert.rejects(readOpportunityRegistry(db, actor, nextSelection), { code: 'INVALID_CRM_OPPORTUNITY_CURSOR' });
    }
    const unfilteredReport = await exportOpportunityRegistry(db, agent);
    assert.deepEqual(unfilteredReport.summary, [
      { ...openSummary, status: 'LOST', opportunityCount: '1', estimatedTotalMinor: '2300', missingEstimateCount: '0' },
      openSummary, { ...openSummary, status: 'WON', opportunityCount: '3', estimatedTotalMinor: '6900', missingEstimateCount: '0', linkedSaleCount: '2' },
    ]);
    assert.deepEqual(unfilteredReport.opportunities, open);
    const lostReport = await exportOpportunityRegistry(db, manager, { status: 'LOST' });
    assert.equal(lostReport.truncated, false);
    assert.equal(lostReport.opportunities[0].estimatedAmountMinor, 2300);
    assert.deepEqual(lostReport.opportunities, await listOpportunities(db, manager, { status: 'LOST' }));
    for (const actor of [other, externalAgent]) {
      const report = await exportOpportunityRegistry(db, actor, { status: 'LOST' });
      assert.deepEqual(report, { ...lostReport, opportunities: [], summary: [] });
    }
    await db.query(`INSERT INTO erp_crm_opportunity (id, company_id, branch_id, partner_id, partner_name,
      partner_version, title, currency, status, created_by, estimated_amount_minor)
      SELECT gen_random_uuid(), 'co', 'main', $1, 'Outro cliente', 1, 'Projeto', 'USD', 'OPEN', 'agent', 9007199254740991
      FROM generate_series(1, 2)`, [differentCustomer]);
    const selection = { status: 'OPEN', currency: 'USD', partnerId: differentCustomer.toUpperCase() };
    const filtered = await readOpportunityRegistry(db, agent, selection);
    assert.equal(filtered.opportunities.length, 2);
    assert.deepEqual(filtered.summary, [{ ...openSummary, currency: 'USD', opportunityCount: '2',
      estimatedTotalMinor: '18014398509481982', missingEstimateCount: '0' }]);
    assert.deepEqual(await exportOpportunityRegistry(db, agent, selection),
      { schemaVersion: 1, filters: { ...selection, partnerId: differentCustomer }, ...filtered });

    const stageIds = [randomUUID(), randomUUID()];
    await db.query(`INSERT INTO erp_crm_opportunity (id, company_id, branch_id, partner_id, partner_name,
      partner_version, title, currency, status, created_by, created_at, updated_at)
      SELECT id, 'co', 'main', $2, 'Outro cliente', 1, 'Qualificação', 'USD', 'QUALIFIED', 'agent',
        statement_timestamp() - interval '10 days', statement_timestamp() + number * interval '1 second'
      FROM unnest($1::uuid[]) WITH ORDINALITY AS seed(id, number)`, [stageIds, differentCustomer]);
    await db.query(`INSERT INTO erp_crm_opportunity_event (opportunity_id, action, previous_status, next_status, actor_id, occurred_at)
      SELECT id, 'qualify', 'OPEN', 'QUALIFIED', 'agent', statement_timestamp() - number * interval '2 days' - interval '1 minute'
      FROM unnest($1::uuid[]) WITH ORDINALITY AS seed(id, number)`, [stageIds]);
    const aging = { status: 'QUALIFIED', minStageDays: '2', limit: '1' };
    const agedFirst = await readOpportunityRegistry(db, agent, aging);
    assert.deepEqual(agedFirst.opportunities.map(row => [row.id, row.stageDays]), [[stageIds[1], 4]]);
    assert.equal(agedFirst.summary[0].maxStageDays, '4');
    const agedNext = await exportOpportunityRegistry(db, agent, { ...aging, cursor: agedFirst.nextCursor });
    assert.deepEqual(agedNext.opportunities.map(row => [row.id, row.stageDays]), [[stageIds[0], 2]]);
    assert.deepEqual(agedNext.summary, agedFirst.summary);
    assert.equal(agedNext.filters.minStageDays, 2);
    assert.deepEqual((await readOpportunityRegistry(db, agent, { ...aging, minStageDays: '3' })).opportunities.map(row => row.id), [stageIds[1]]);
    assert.deepEqual((await readOpportunityRegistry(db, agent, { status: 'WON', minStageDays: 0 })).opportunities, []);
    assert.deepEqual((await readOpportunityRegistry(db, other, aging)).opportunities, []);
    await assert.rejects(readOpportunityRegistry(null, agent, { minStageDays: '-1' }), { code: 'INVALID_CRM_OPPORTUNITY_STAGE_AGE' });
  });
});
