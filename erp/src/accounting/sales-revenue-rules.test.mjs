import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { createSalesStore } from '../platform/sales-store.mjs';
import { transaction } from '../platform/store.mjs';
import { createSalesRevenueRule, diagnoseHistoricalSalesReturns, diagnoseSalesRevenueRules, listSalesRevenueRules,
  reportSalesRuleApplications, reviewSalesRevenueRule, simulateSalesRevenueRule } from './sales-revenue-rules.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('faturamento usa a conta aprovada por filial e moeda e conserva partidas anteriores', { skip: !url }, async t => {
  const schema = `erp_sales_rule_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    const apply = async file => client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../platform/003-sales-references.sql']) {
      await apply(file);
    }
    await client.query(`INSERT INTO erp_company VALUES ('a','Empresa A'), ('b','Empresa B');
      INSERT INTO erp_branch VALUES ('a','sp','Matriz','BR-SP'), ('a','mg','Filial','BR-MG'), ('b','sp','Externa','BR-SP')`);
    for (const file of ['./004-accounting.sql', './009-chart-of-accounts.sql', './194-sales-revenue-rules.sql',
      './196-sales-return-accounts.sql', './197-sales-collection-accounts.sql', './198-sales-refund-accounts.sql']) await apply(file);
    await client.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
      VALUES ('a','SALES-LOCAL','Receita local','REVENUE',true), ('a','SALES-WHOLESALE','Receita atacado','REVENUE',true),
        ('a','RETURNS-LOCAL','Devoluções locais','REVENUE',true), ('a','RETURNS-WHOLESALE','Devoluções atacado','REVENUE',true),
        ('a','BANK-LOCAL','Recebimentos locais','ASSET',true)`);
  });
  const sales = createSalesStore(db);
  const manager = { companyId: 'a', branchId: 'sp', id: 'manager', role: 'accounting_manager' };
  const controller = { ...manager, id: 'controller', role: 'controller' };
  await t.test('reconstitui vigência e pareceres no fim do dia UTC antes de aplicar a situação', async () => {
    const [original, revised, future] = [randomUUID(), randomUUID(), randomUUID()];
    await transaction(db, async client => {
      await client.query('SAVEPOINT historical_sales_rule_register');
      for (const [id, account, created, reviewed, decision] of [
        [original, 'SALES-LOCAL', '2025-02-01T15:00:00Z', '2025-02-02T23:59:59.999999Z', 'APPROVED'],
        [revised, 'SALES-WHOLESALE', '2025-02-02T23:59:59.999999Z', '2025-02-03T00:00:00Z', 'APPROVED'],
        [future, 'SALES-LOCAL', '2025-02-03T00:00:00Z', '2025-02-03T00:00:01Z', 'REJECTED'],
      ]) {
        await client.query(`INSERT INTO erp_sales_revenue_rule (id, company_id, branch_id, currency, revenue_account, reason, created_by, created_at)
          VALUES ($1, 'a', 'sp', 'BRL', $2, 'Proposta', 'manager', $3)`, [id, account, created]);
        await client.query(`UPDATE erp_sales_revenue_rule SET status = $2, reviewed_at = $3, reviewed_by = 'controller',
          review_reason = 'Parecer' WHERE id = $1`, [id, decision, reviewed]);
      }
      const asOf = '2025-02-02';
      const previous = await listSalesRevenueRules(client, controller, { asOf });
      assert.equal(previous.asOf, asOf);
      assert.deepEqual(previous.rules.map(({ id, status, current }) => [id, status, current]),
        [[revised, 'PENDING', false], [original, 'APPROVED', true]]);
      const firstPage = await listSalesRevenueRules(client, controller, { asOf, limit: '1' });
      assert.deepEqual(firstPage, { asOf, rules: previous.rules.slice(0, 1), truncated: true,
        filteredCount: '2', nextCursor: revised });
      assert.deepEqual(await listSalesRevenueRules(client, controller, { asOf, limit: '1', cursor: revised }),
        { asOf, rules: previous.rules.slice(1), truncated: false, filteredCount: '2', nextCursor: null });
      assert.deepEqual(await listSalesRevenueRules(client, controller, { asOf, limit: '1', cursor: original }),
        { asOf, rules: [], truncated: false, filteredCount: '2', nextCursor: null });
      for (const selection of [{ asOf, cursor: future }, { asOf, cursor: revised, status: 'APPROVED' }]) {
        await assert.rejects(listSalesRevenueRules(client, controller, selection), { code: 'INVALID_POSTING_RULE_CURSOR' });
      }
      await assert.rejects(listSalesRevenueRules(client, { ...controller, branchId: 'mg' }, { asOf, cursor: revised }),
        { code: 'INVALID_POSTING_RULE_CURSOR' });
      const [pending] = (await listSalesRevenueRules(client, controller, { asOf, status: 'PENDING' })).rules;
      assert.deepEqual([pending.id, pending.reviewedBy, pending.reviewedAt, pending.reviewReason], [revised, null, null, null]);
      assert.deepEqual((await listSalesRevenueRules(client, controller, { asOf: '2025-02-03' })).rules
        .map(({ id, status, current }) => [id, status, current]),
      [[future, 'REJECTED', false], [revised, 'APPROVED', true], [original, 'APPROVED', false]]);
      const superseded = await listSalesRevenueRules(client, controller, {
        asOf: '2025-02-03', status: 'APPROVED', cursor: revised, limit: 1,
      });
      assert.deepEqual(superseded.rules.map(({ id, current }) => [id, current]), [[original, false]]);
      const reviewWindow = { reviewedFrom: asOf, reviewedTo: asOf, status: 'APPROVED', limit: 1 };
      const olderDecision = await listSalesRevenueRules(client, controller, reviewWindow);
      assert.equal(olderDecision.filteredCount, '1');
      assert.equal(olderDecision.reviewedFrom, asOf);
      assert.deepEqual(olderDecision.rules.map(({ id, current }) => [id, current]), [[original, false]]);
      const accountSelection = { account: 'SALES-LOCAL', status: 'APPROVED', limit: 1 };
      const accountPage = await listSalesRevenueRules(client, controller, accountSelection);
      assert.deepEqual([accountPage.account, accountPage.filteredCount, accountPage.nextCursor], ['SALES-LOCAL', '1', null]);
      assert.deepEqual(accountPage.rules.map(({ id, current }) => [id, current]), [[original, false]]);
      assert.equal((await listSalesRevenueRules(client, controller, { ...accountSelection, asOf })).rules[0].current, true);
      await assert.rejects(listSalesRevenueRules(client, controller, { ...accountSelection, cursor: revised }),
        { code: 'INVALID_POSTING_RULE_CURSOR' });
      const beforeRevision = await listSalesRevenueRules(client, controller, { ...reviewWindow, asOf });
      assert.deepEqual(beforeRevision.rules.map(({ id, current }) => [id, current]), [[original, true]]);
      assert.deepEqual((await listSalesRevenueRules(client, controller, { asOf, reviewedFrom: '2025-02-03' })).rules, []);
      await assert.rejects(listSalesRevenueRules(client, controller, { ...reviewWindow, cursor: revised }),
        { code: 'INVALID_POSTING_RULE_CURSOR' });
      assert.deepEqual((await listSalesRevenueRules(client, { ...controller, branchId: 'mg' }, { asOf })).rules, []);
      await client.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'SALES-LOCAL'");
      const diagnosis = await diagnoseSalesRevenueRules(client, controller, { asOf, currency: 'BRL' });
      assert.equal(diagnosis.accountBasis, 'CURRENT_CHART');
      assert.equal(diagnosis.asOf, asOf);
      const [configured] = diagnosis.operations;
      assert.equal(configured.ruleId, original);
      assert.equal(configured.invoiceReady, false);
      assert.deepEqual(configured.revenue, { code: 'SALES-LOCAL', issues: ['INACTIVE'] });
      const proposalDiagnosis = await diagnoseSalesRevenueRules(client, controller, { asOf, pending: '1' });
      assert.deepEqual(proposalDiagnosis.proposals, [{ currency: 'BRL', ruleId: revised, approvalReady: true,
        accounts: { revenue: { code: 'SALES-WHOLESALE', issues: [] } } }]);
      assert.deepEqual((await diagnoseSalesRevenueRules(client, controller, { asOf: '2025-02-03', pending: '1' })).proposals, []);
      assert.equal((await diagnoseSalesRevenueRules(client, controller, { asOf: '2025-02-03', currency: 'BRL' })).operations[0].ruleId, revised);
      assert.equal((await diagnoseSalesRevenueRules(client, { ...controller, branchId: 'mg' }, { asOf })).operations[0].ruleId, null);
      await client.query('ROLLBACK TO historical_sales_rule_register');
    });
  });
  await assert.rejects(diagnoseSalesRevenueRules(null, controller, { asOf: '2025-02-30' }), { code: 'INVALID_POSTING_RULE_CUTOFF' });
  await assert.rejects(diagnoseSalesRevenueRules(null, controller, { pending: '0' }), { code: 'INVALID_SALES_REVENUE_PENDING_DIAGNOSIS' });
  const propose = (revenueAccount, returnAccount, collectionAccount, refundAccount) => transaction(db, client => createSalesRevenueRule(client, manager,
    { currency: 'BRL', revenueAccount, returnAccount, collectionAccount, refundAccount, reason: 'Configurar faturamento' }));
  const review = (id, decision, actor = controller) => transaction(db, client =>
    reviewSalesRevenueRule(client, actor, id, { decision, reason: 'Conferir classificação' }));
  await assert.rejects(propose('BANK'), { code: 'SALES_REVENUE_RULE_INVALID_ACCOUNT' });
  await assert.rejects(propose('SALES', 'BANK'), { code: 'SALES_REVENUE_RULE_INVALID_ACCOUNT' });
  await assert.rejects(propose('SALES', ['RETURNS-LOCAL']), { code: 'SALES_REVENUE_RULE_INVALID_RETURN_ACCOUNT' });
  await assert.rejects(propose('SALES', null, 'ACCOUNTS_RECEIVABLE'), { code: 'SALES_REVENUE_RULE_INVALID_COLLECTION_ACCOUNT' });
  await assert.rejects(propose('SALES', null, 'SALES'), { code: 'SALES_REVENUE_RULE_INVALID_COLLECTION_ACCOUNT' });
  await assert.rejects(propose('SALES', null, null, 'ACCOUNTS_RECEIVABLE'), { code: 'SALES_REVENUE_RULE_INVALID_REFUND_ACCOUNT' });
  const first = await propose('sales-local', 'returns-local', 'bank-local', 'bank-local');
  assert.equal(first.returnAccount, 'RETURNS-LOCAL');
  const sampleAmount = { amountMinor: '9007199254740991' };
  const simulation = await simulateSalesRevenueRule(db, controller, first.id, sampleAmount);
  assert.equal(simulation.selected.status, 'PENDING');
  assert.equal(simulation.current.ruleId, null);
  assert.deepEqual(simulation.current.invoiceLines, [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: sampleAmount.amountMinor, creditMinor: '0' },
    { account: 'SALES', debitMinor: '0', creditMinor: sampleAmount.amountMinor },
  ]);
  assert.deepEqual(simulation.selected.returnLines, [
    { account: 'RETURNS-LOCAL', debitMinor: sampleAmount.amountMinor, creditMinor: '0' },
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '0', creditMinor: sampleAmount.amountMinor },
  ]);
  assert.deepEqual(simulation.selected.collectionLines, [
    { account: 'BANK-LOCAL', debitMinor: sampleAmount.amountMinor, creditMinor: '0' },
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '0', creditMinor: sampleAmount.amountMinor },
  ]);
  assert.deepEqual(simulation.selected.refundLines, [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: sampleAmount.amountMinor, creditMinor: '0' },
    { account: 'BANK-LOCAL', debitMinor: '0', creditMinor: sampleAmount.amountMinor },
  ]);
  assert.equal((await db.query('SELECT * FROM erp_ledger_entry')).rowCount, 0);
  for (const actor of [{ ...controller, branchId: 'mg' }, { ...controller, companyId: 'b' }]) {
    await assert.rejects(simulateSalesRevenueRule(db, actor, first.id, sampleAmount), { code: 'SALES_REVENUE_RULE_NOT_FOUND' });
  }
  await assert.rejects(simulateSalesRevenueRule(db, { ...manager, role: 'billing' }, first.id, sampleAmount),
    { code: 'SALES_REVENUE_RULE_DENIED' });
  for (const invalid of ['0', '9007199254740992', '10\n', '1.0', undefined]) {
    await assert.rejects(simulateSalesRevenueRule(db, manager, first.id, { amountMinor: invalid }),
      { code: 'INVALID_SALES_REVENUE_SIMULATION_AMOUNT' });
  }
  const pendingDiagnosis = await diagnoseSalesRevenueRules(db, manager, { currency: 'BRL' });
  assert.deepEqual(pendingDiagnosis.operations, [{ currency: 'BRL', ruleId: null, invoiceReady: true, returnReady: true,
    revenue: { code: 'SALES', issues: [] }, returns: { code: 'SALES_RETURNS', issues: [] },
    receivable: { code: 'ACCOUNTS_RECEIVABLE', issues: [] }, collection: { code: 'BANK', issues: [] }, collectionReady: true,
    refund: { code: 'BANK', issues: [] }, refundReady: true }]);
  const diagnosticSelection = { currency: 'BRL', pending: '1' };
  const checkedProposal = await diagnoseSalesRevenueRules(db, manager, diagnosticSelection);
  assert.deepEqual(checkedProposal.operations, pendingDiagnosis.operations);
  assert.deepEqual(checkedProposal.proposals, [{ currency: 'BRL', ruleId: first.id, approvalReady: true, accounts: {
    revenue: { code: 'SALES-LOCAL', issues: [] }, returns: { code: 'RETURNS-LOCAL', issues: [] },
    collection: { code: 'BANK-LOCAL', issues: [] }, refund: { code: 'BANK-LOCAL', issues: [] },
  } }]);
  for (const other of [{ ...controller, branchId: 'mg' }, { ...controller, companyId: 'b' }]) {
    assert.deepEqual((await diagnoseSalesRevenueRules(db, other, diagnosticSelection)).proposals, []);
  }
  await transaction(db, async client => {
    await client.query('SAVEPOINT pending_sales_accounts');
    await client.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'RETURNS-LOCAL'");
    await client.query("UPDATE erp_chart_account SET postable = false WHERE company_id = 'a' AND code = 'BANK-LOCAL'");
    const [blockedProposal] = (await diagnoseSalesRevenueRules(client, controller, diagnosticSelection)).proposals;
    assert.equal(blockedProposal.approvalReady, false);
    assert.deepEqual(blockedProposal.accounts.returns.issues, ['INACTIVE']);
    assert.deepEqual(blockedProposal.accounts.refund.issues, ['NOT_POSTABLE']);
    await assert.rejects(reviewSalesRevenueRule(client, controller, first.id, { decision: 'approve', reason: 'Bloqueio' }),
      { code: 'SALES_REVENUE_RULE_INVALID_ACCOUNT' });
    await client.query('ROLLBACK TO pending_sales_accounts');
  });
  await assert.rejects(propose('SALES-WHOLESALE'), { code: 'SALES_REVENUE_RULE_PENDING' });
  await assert.rejects(review(first.id, 'approve', { ...controller, id: manager.id }), { code: 'SALES_REVENUE_RULE_SEGREGATION' });
  await assert.rejects(review(first.id, 'approve', { ...controller, branchId: 'mg' }), { code: 'SALES_REVENUE_RULE_NOT_FOUND' });

  async function createOrder({ companyId, branchId, currency = 'BRL' }) {
    const id = randomUUID();
    const snapshot = { id, companyId, branchId, currency, status: 'SHIPPED', invoices: [], journal: [], timeline: [],
      returns: [], receipts: [], refunds: [], stockEffects: [], shipments: [{ id: 'EXP', items: [{ sku: 'SKU', quantity: 5 }] }],
      items: [{ sku: 'SKU', unitPriceMinor: 950 }] };
    await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [id, companyId, branchId, snapshot]);
    return snapshot;
  }
  async function invoice({ id, companyId, branchId }, invoiceId) {
    return transaction(db, client => sales.mutateWithClient(client, {
      actor: { companyId, branchId, id: 'billing', role: 'billing' }, id, action: 'invoice',
      payload: { invoiceId, items: [{ shipmentId: 'EXP', sku: 'SKU', quantity: 1 }] },
    }));
  }
  async function returnInvoice({ id, companyId, branchId }, invoiceId, returnId) {
    return transaction(db, client => sales.mutateWithClient(client, {
      actor: { companyId, branchId, id: 'warehouse', role: 'warehouse' }, id, action: 'return',
      payload: { invoiceId, returnId, reason: 'Devolução conferida',
        items: [{ shipmentId: 'EXP', sku: 'SKU', positionId: 'principal', quantity: 1 }] },
    }));
  }
  const order = await createOrder(manager);
  const defaultInvoice = (await invoice(order, 'FAT-1')).journal[0];
  assert.equal(defaultInvoice.lines[1].account, 'SALES');
  assert.equal(defaultInvoice.revenueRuleId, undefined);
  await review(first.id, 'approve');
  const configuredInvoice = (await invoice(order, 'FAT-2')).journal[1];
  assert.equal(configuredInvoice.revenueRuleId, first.id);
  assert.equal(configuredInvoice.returnAccount, 'RETURNS-LOCAL');
  assert.deepEqual(configuredInvoice.lines, [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: 950, creditMinor: 0 },
    { account: 'SALES-LOCAL', debitMinor: 0, creditMinor: 950 },
  ]);

  const rejected = await propose('SALES-WHOLESALE');
  await review(rejected.id, 'reject');
  assert.equal((await invoice(order, 'FAT-3')).journal.at(-1).revenueRuleId, first.id);
  const replacement = await propose('SALES-WHOLESALE', 'RETURNS-WHOLESALE');
  await review(replacement.id, 'approve');
  const replaced = await invoice(order, 'FAT-4');
  assert.deepEqual(replaced.journal.slice(0, 2), [defaultInvoice, configuredInvoice]);
  assert.equal(replaced.journal.at(-1).lines[1].account, 'SALES-WHOLESALE');
  assert.equal(replaced.journal.at(-1).revenueRuleId, replacement.id);
  const list = await listSalesRevenueRules(db, controller, { currency: 'BRL' });
  assert.deepEqual(list.rules.map(row => [row.id, row.current]), [[replacement.id, true], [rejected.id, false], [first.id, false]]);
  assert.deepEqual((await listSalesRevenueRules(db, controller, { account: 'RETURNS-WHOLESALE' })).rules.map(row => row.id),
    [replacement.id]);
  const diagnosis = await diagnoseSalesRevenueRules(db, controller);
  assert.deepEqual(diagnosis.operations.map(row => [row.currency, row.ruleId]), [['BRL', replacement.id], [null, null]]);
  assert.deepEqual(diagnosis.operations[0].returns, { code: 'RETURNS-WHOLESALE', issues: [] });
  assert.deepEqual(await diagnoseSalesRevenueRules(db, { ...controller, branchId: 'mg' }, { currency: 'BRL' }), pendingDiagnosis);
  assert.deepEqual(await diagnoseSalesRevenueRules(db, { ...controller, companyId: 'b' }, { currency: 'BRL' }), pendingDiagnosis);
  await assert.rejects(diagnoseSalesRevenueRules(null, { ...manager, role: 'billing' }), { code: 'SALES_REVENUE_RULE_DENIED' });
  await assert.rejects(diagnoseSalesRevenueRules(null, manager, { currency: 'usd' }), { code: 'SALES_REVENUE_RULE_INVALID_FILTERS' });
  const { rows: [posted] } = await db.query(`SELECT line.account, line.credit_minor FROM erp_ledger_line line
    JOIN erp_ledger_entry entry ON entry.id = line.entry_id
    WHERE entry.document_id = $1 AND entry.source_reference = 'FAT-2' AND line.credit_minor > 0`, [order.id]);
  assert.deepEqual(posted, { account: 'SALES-LOCAL', credit_minor: '950' });
  for (const [invoiceId, account, ruleId] of [
    ['FAT-1', 'SALES_RETURNS', undefined],
    ['FAT-2', 'RETURNS-LOCAL', first.id],
    ['FAT-4', 'RETURNS-WHOLESALE', replacement.id],
  ]) {
    const returned = await returnInvoice(order, invoiceId, `DEV-${invoiceId}`);
    assert.deepEqual(returned.journal.at(-1).lines, [
      { account, debitMinor: 950, creditMinor: 0 },
      { account: 'ACCOUNTS_RECEIVABLE', debitMinor: 0, creditMinor: 950 },
    ]);
    assert.equal(returned.journal.at(-1).revenueRuleId, ruleId);
  }
  const { rows: [postedReturn] } = await db.query(`SELECT line.account, line.debit_minor FROM erp_ledger_line line
    JOIN erp_ledger_entry entry ON entry.id = line.entry_id
    WHERE entry.document_id = $1 AND entry.source_reference = 'DEV-FAT-2' AND line.debit_minor > 0`, [order.id]);
  assert.deepEqual(postedReturn, { account: 'RETURNS-LOCAL', debit_minor: '950' });
  const applications = await reportSalesRuleApplications(db, controller, order.id);
  assert.equal(applications.entries.length, 7);
  assert.equal(applications.nextBefore, null);
  assert.ok(applications.entries.every(row => row.status === 'MATCHED' && row.ledgerEntryId));
  const historicalReturn = applications.entries.find(row => row.reference === 'DEV-FAT-2');
  assert.equal(historicalReturn.invoiceId, 'FAT-2');
  assert.deepEqual([historicalReturn.ruleId, historicalReturn.rule.id], [first.id, first.id]);
  assert.deepEqual(historicalReturn.postedLines, [
    { account: 'RETURNS-LOCAL', debitMinor: '950', creditMinor: '0' },
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '0', creditMinor: '950' },
  ]);
  assert.equal(applications.entries.find(row => row.reference === 'FAT-1').ruleId, null);
  assert.deepEqual((await reportSalesRuleApplications(db, controller, order.id, { before: '2' })).entries.map(row => row.reference), ['FAT-1']);
  for (const actor of [{ ...controller, branchId: 'mg' }, { ...controller, companyId: 'b' }]) {
    await assert.rejects(reportSalesRuleApplications(db, actor, order.id), { code: 'SALES_RULE_APPLICATION_ORDER_NOT_FOUND' });
  }
  await assert.rejects(reportSalesRuleApplications(null, { ...manager, role: 'billing' }, order.id), { code: 'SALES_REVENUE_RULE_DENIED' });
  await assert.rejects(reportSalesRuleApplications(null, manager, order.id, { before: '0' }), { code: 'INVALID_SALES_RULE_APPLICATION_CURSOR' });
  await transaction(db, async client => {
    await client.query('SAVEPOINT audit_postings_fixture');
    await client.query(`UPDATE erp_sales_order SET snapshot = jsonb_set(snapshot, '{journal,0,lines,1,account}', '"SALES-LOCAL"')
      WHERE id = $1`, [order.id]);
    const divergent = await reportSalesRuleApplications(client, controller, order.id, { before: '2' });
    assert.equal(divergent.entries[0].status, 'DIVERGENT');
    await client.query(`UPDATE erp_sales_order SET snapshot = jsonb_set(snapshot, '{journal,0,id}', '"MISSING"') WHERE id = $1`, [order.id]);
    const missing = await reportSalesRuleApplications(client, controller, order.id, { before: '2' });
    assert.equal(missing.entries[0].status, 'MISSING_ENTRY');
    await client.query('ROLLBACK TO SAVEPOINT audit_postings_fixture');
  });
  await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'RETURNS-LOCAL'");
  const blockedHistoricalSimulation = await simulateSalesRevenueRule(db, manager, first.id, { amountMinor: '950' });
  assert.equal(blockedHistoricalSimulation.selected.invoiceReady, false);
  assert.equal(blockedHistoricalSimulation.selected.returnReady, false);
  assert.deepEqual(blockedHistoricalSimulation.selected.returns.issues, ['INACTIVE']);
  assert.equal(blockedHistoricalSimulation.current.ruleId, replacement.id);
  assert.equal(blockedHistoricalSimulation.current.returnReady, true);
  const invoiceDay = replaced.invoices[2].occurredAt.slice(0, 10);
  const historicalFilters = { currency: 'BRL', from: invoiceDay, to: invoiceDay };
  const historical = await diagnoseHistoricalSalesReturns(db, controller, historicalFilters);
  assert.deepEqual(historical.groups, [{ currency: 'BRL', invoiceCount: '1', blockedCount: '1', blockedRemainingMinor: '950' }]);
  assert.deepEqual(historical.blockedInvoices, [{ orderId: order.id, invoiceId: 'FAT-3', currency: 'BRL',
    issuedOn: invoiceDay, remainingMinor: '950', ruleId: first.id, returnAccount: 'RETURNS-LOCAL',
    returnAccountUnavailable: true, receivableAccountUnavailable: false }]);
  assert.equal(historical.truncated, false);
  await assert.rejects(returnInvoice(order, 'FAT-3', 'DEV-BLOQUEADA'), { code: 'UNAVAILABLE_POSTING_ACCOUNT' });
  assert.equal((await sales.get(manager, order.id)).returns.length, 3);
  assert.deepEqual((await diagnoseHistoricalSalesReturns(db, { ...controller, branchId: 'mg' }, historicalFilters)).groups, []);
  await assert.rejects(diagnoseHistoricalSalesReturns(null, { ...manager, role: 'billing' }), { code: 'SALES_REVENUE_RULE_DENIED' });
  await assert.rejects(diagnoseHistoricalSalesReturns(null, manager, { from: '2026-02-30' }), { code: 'INVALID_HISTORICAL_RETURN_FILTERS' });
  for (const scope of [{ ...manager, branchId: 'mg' }, { ...manager, companyId: 'b' }, { ...manager, currency: 'USD' }]) {
    const fallback = await invoice(await createOrder(scope), `FAT-${randomUUID()}`);
    assert.equal(fallback.journal[0].lines[1].account, 'SALES');
  }
  await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'SALES-WHOLESALE'");
  const blocked = (await diagnoseSalesRevenueRules(db, controller, { currency: 'BRL' })).operations[0];
  assert.deepEqual(blocked.revenue.issues, ['INACTIVE']);
  assert.equal(blocked.invoiceReady, false);
  assert.equal(blocked.returnReady, true);
  await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'RETURNS-WHOLESALE'");
  const returnBlocked = (await diagnoseSalesRevenueRules(db, controller, { currency: 'BRL' })).operations[0];
  assert.deepEqual(returnBlocked.returns.issues, ['INACTIVE']);
  assert.equal(returnBlocked.returnReady, false);
  await assert.rejects(invoice(order, 'FAT-5'), { code: 'SALES_REVENUE_RULE_INVALID_ACCOUNT' });
  assert.equal((await sales.get(manager, order.id)).invoices.length, 4);
  const collect = receiptId => transaction(db, client => sales.mutateWithClient(client, {
    actor: { ...manager, role: 'treasury', id: 'treasury' }, id: order.id, action: 'collect',
    payload: { receiptId, invoiceId: 'FAT-3', amountMinor: 200 },
  }));
  const standardCollection = await collect('COL-DEFAULT');
  assert.equal(standardCollection.journal.at(-1).lines[0].account, 'BANK');
  const collectionRule = await propose('SALES', null, 'BANK-LOCAL');
  await review(collectionRule.id, 'approve');
  const configuredCollection = await collect('COL-CONFIGURED');
  assert.deepEqual(configuredCollection.journal.at(-1).lines, [
    { account: 'BANK-LOCAL', debitMinor: 200, creditMinor: 0 },
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: 0, creditMinor: 200 },
  ]);
  await review((await propose('SALES')).id, 'approve');
  const updated = await reportSalesRuleApplications(db, controller, order.id);
  const [configuredEvidence, standardEvidence] = updated.entries;
  assert.deepEqual([configuredEvidence.ruleId, configuredEvidence.rule.collectionAccount, configuredEvidence.invoiceId,
    configuredEvidence.status, configuredEvidence.postedLines[0].account], [collectionRule.id, 'BANK-LOCAL', 'FAT-3', 'MATCHED', 'BANK-LOCAL']);
  assert.deepEqual([standardEvidence.ruleId, standardEvidence.postedLines[0].account], [null, 'BANK']);
  await db.query("UPDATE erp_chart_account SET active = true WHERE company_id = 'a' AND code = 'RETURNS-LOCAL'");
  await returnInvoice(order, 'FAT-3', 'DEV-FAT-3');
  const refund = refundId => transaction(db, client => sales.mutateWithClient(client, {
    actor: { ...manager, role: 'treasury', id: 'treasury' }, id: order.id, action: 'refund',
    payload: { refundId, returnId: 'DEV-FAT-3', amountMinor: 75 },
  }));
  assert.equal((await refund('REF-DEFAULT')).journal.at(-1).lines[1].account, 'BANK');
  const refundRule = await propose('SALES', null, null, 'BANK-LOCAL');
  await review(refundRule.id, 'approve');
  const configuredRefund = await refund('REF-CONFIGURED');
  assert.equal(configuredRefund.journal.at(-1).revenueRuleId, refundRule.id);
  assert.deepEqual(configuredRefund.journal.at(-1).lines, [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: 75, creditMinor: 0 },
    { account: 'BANK-LOCAL', debitMinor: 0, creditMinor: 75 },
  ]);
  const [refundEvidence] = (await reportSalesRuleApplications(db, controller, order.id)).entries;
  assert.deepEqual([refundEvidence.kind, refundEvidence.rule.refundAccount, refundEvidence.invoiceId,
    refundEvidence.status, refundEvidence.postedLines[1].account], ['REFUND', 'BANK-LOCAL', 'FAT-3', 'MATCHED', 'BANK-LOCAL']);
  await assert.rejects(db.query('DELETE FROM erp_sales_revenue_rule WHERE id = $1', [first.id]), { code: '55000' });
});
