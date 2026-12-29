import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { simulatePurchasePayment } from './purchase-payment-simulation.mjs';
import { createPurchasePaymentRule, diagnosePurchasePaymentRules, listPurchasePaymentRules, reportPurchasePaymentRuleApplications,
  reviewPurchasePaymentRule } from './purchase-payment-rules.mjs';
import { createPurchaseStore, transaction } from '../platform/store.mjs';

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
  await apply('../platform/003-sales-references.sql');
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG');`);
  await apply('./004-accounting.sql');
  await apply('./009-chart-of-accounts.sql');
  await apply('./199-purchase-payment-rules.sql');
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
    VALUES ('co', 'BANK-LOCAL', 'Conta local de pagamento', 'ASSET', true);
    INSERT INTO erp_accounting_period VALUES ('co', '2027-02-01', 'CLOSED');`);
  await t.test('consulta de regras de compra oculta o parecer posterior ao corte', async () => {
    const controller = { companyId: 'co', branchId: 'main', id: 'controller', role: 'controller' };
    await assert.rejects(listPurchasePaymentRules(null, controller, { asOf: '2025-02-30' }),
      { code: 'INVALID_POSTING_RULE_CUTOFF' });
    await assert.rejects(listPurchasePaymentRules(null, controller, { account: 'BANK LOCAL' }),
      { code: 'INVALID_POSTING_RULE_ACCOUNT_FILTER' });
    await assert.rejects(listPurchasePaymentRules(null, { ...controller, role: 'treasury' }, { asOf: '2025-02-28' }),
      { code: 'PURCHASE_PAYMENT_RULE_DENIED' });
    await transaction(db, async client => {
      await client.query('SAVEPOINT historical_purchase_payment_rule');
      const id = randomUUID();
      await client.query(`INSERT INTO erp_purchase_payment_rule
        (id, company_id, branch_id, currency, credit_account, reason, created_by, created_at)
        VALUES ($1, 'co', 'main', 'BRL', 'BANK-LOCAL', 'Proposta', 'manager', '2025-02-28T23:59:59.999999Z')`, [id]);
      await client.query(`UPDATE erp_purchase_payment_rule SET status = 'REJECTED', reviewed_by = 'controller',
        reviewed_at = '2025-03-01T00:00:00Z', review_reason = 'Rejeição' WHERE id = $1`, [id]);
      const previous = await listPurchasePaymentRules(client, controller, { asOf: '2025-02-28', status: 'PENDING' });
      assert.deepEqual(previous.filters, { asOf: '2025-02-28', status: 'PENDING', currency: null });
      assert.deepEqual(previous.rules.map(rule => [rule.id, rule.status, rule.current, rule.reviewedAt, rule.reviewReason]),
        [[id, 'PENDING', false, null, null]]);
      assert.deepEqual((await listPurchasePaymentRules(client, controller, { asOf: '2025-03-01' })).rules
        .map(rule => [rule.id, rule.status, rule.current, rule.reviewReason]), [[id, 'REJECTED', false, 'Rejeição']]);
      const approvedId = randomUUID();
      await client.query(`INSERT INTO erp_purchase_payment_rule
        (id, company_id, branch_id, currency, credit_account, reason, created_by, created_at)
        VALUES ($1, 'co', 'main', 'BRL', 'BANK-LOCAL', 'Nova proposta', 'manager', '2025-03-01T00:00:00Z')`, [approvedId]);
      await client.query(`UPDATE erp_purchase_payment_rule SET status = 'APPROVED', reviewed_by = 'controller',
        reviewed_at = '2025-03-02T00:00:00Z', review_reason = 'Aprovação' WHERE id = $1`, [approvedId]);
      const paymentPage = await listPurchasePaymentRules(client, controller, { limit: '1', asOf: '2025-03-02' });
      assert.deepEqual([paymentPage.filteredCount, paymentPage.nextCursor, paymentPage.rules[0].current], ['2', approvedId, true]);
      const paymentTail = await listPurchasePaymentRules(client, controller, {
        limit: '1', asOf: '2025-03-02', cursor: approvedId,
      });
      assert.deepEqual([paymentTail.filteredCount, paymentTail.nextCursor, paymentTail.rules[0].id], ['2', null, id]);
      const byAccount = await listPurchasePaymentRules(client, controller, { limit: 1, account: 'BANK-LOCAL', asOf: '2025-03-02' });
      assert.equal(byAccount.filters.account, 'BANK-LOCAL');
      assert.deepEqual([byAccount.filteredCount, byAccount.nextCursor, byAccount.rules], ['2', approvedId, paymentPage.rules]);
      assert.deepEqual((await listPurchasePaymentRules(client, controller, { limit: 1, account: 'BANK' })).rules, []);
      assert.deepEqual((await listPurchasePaymentRules(client, { ...controller, branchId: 'other' },
        { limit: 1, account: 'BANK-LOCAL' })).rules, []);
      const beforeApproval = await diagnosePurchasePaymentRules(client, controller, { asOf: '2025-03-01', currency: 'BRL' });
      assert.deepEqual(beforeApproval, { schemaVersion: 1, currency: 'BRL', asOf: '2025-03-01', accountBasis: 'CURRENT_CHART',
        current: [{ ruleId: null, currency: 'BRL', credit: { code: 'BANK', issues: [] },
          payable: { code: 'ACCOUNTS_PAYABLE', issues: [] }, ready: true }] });
      const historicalPending = asOf => diagnosePurchasePaymentRules(client, controller, { asOf, currency: 'BRL', pending: '1' });
      assert.deepEqual((await historicalPending('2025-02-28')).proposals.map(({ ruleId }) => ruleId), [id]);
      assert.deepEqual(await historicalPending('2025-03-01'), { ...beforeApproval, pending: '1',
        proposals: [{ ruleId: approvedId, currency: 'BRL', credit: { code: 'BANK-LOCAL', issues: [] }, approvalReady: true }] });
      await client.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'co' AND code = 'BANK-LOCAL'");
      assert.deepEqual((await historicalPending('2025-03-01')).proposals[0].credit.issues, ['INACTIVE']);
      assert.equal((await historicalPending('2025-03-01')).proposals[0].approvalReady, false);
      assert.deepEqual((await historicalPending('2025-03-02')).proposals, []);
      const afterApproval = await diagnosePurchasePaymentRules(client, controller, { asOf: '2025-03-02', currency: 'BRL' });
      assert.deepEqual(afterApproval.current[0], { ...beforeApproval.current[0], ruleId: approvedId,
        credit: { code: 'BANK-LOCAL', issues: ['INACTIVE'] }, ready: false });
      assert.equal((await diagnosePurchasePaymentRules(client, { ...controller, branchId: 'other' }, { asOf: '2025-03-02' })).current[0].ruleId, null);
      await client.query('ROLLBACK TO historical_purchase_payment_rule');
    });
  });
  await assert.rejects(diagnosePurchasePaymentRules(null, { companyId: 'co', branchId: 'main', id: 'controller', role: 'controller' },
    { asOf: '2025-02-30' }), { code: 'INVALID_POSTING_RULE_CUTOFF' });
  await assert.rejects(diagnosePurchasePaymentRules(null, { companyId: 'co', branchId: 'main', id: 'controller', role: 'controller' },
    { pending: '0' }), { code: 'INVALID_PURCHASE_PAYMENT_PENDING_DIAGNOSIS' });
  const orderId = randomUUID();
  const snapshot = { id: orderId, companyId: 'co', branchId: 'main', status: 'APPROVED', currency: 'BRL',
    invoices: [{ id: 'N1', status: 'PARTIALLY_PAID', totalMinor: 4000, paidMinor: 750 }],
    payments: [{ id: 'LEGACY', invoiceId: 'N1', amountMinor: 750, status: 'RECORDED' }], receipts: [], journal: [], timeline: [] };
  await db.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, 'co', 'main', $2)", [orderId, snapshot]);
  const actor = { id: 'controller', role: 'controller', companyId: 'co', branchId: 'main' };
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

  const manager = { ...actor, id: 'manager', role: 'accounting_manager' };
  const propose = creditAccount => transaction(db, client => createPurchasePaymentRule(client, manager, {
    currency: 'BRL', creditAccount, reason: 'Definir conta de pagamento',
  }));
  const approve = (id, reviewer = actor) => transaction(db, client =>
    reviewPurchasePaymentRule(client, reviewer, id, { decision: 'approve', reason: 'Conferência independente' }));
  await assert.rejects(propose('ACCOUNTS_PAYABLE'), { code: 'INVALID_PURCHASE_PAYMENT_RULE_INPUT' });
  await assert.rejects(propose('SALES'), { code: 'PURCHASE_PAYMENT_RULE_ACCOUNT_UNAVAILABLE' });
  const first = await propose('BANK-LOCAL');
  await transaction(db, async client => {
    await client.query('SAVEPOINT purchase_payment_pending_diagnosis');
    const pendingOptions = { currency: 'BRL', pending: '1' };
    const ready = await diagnosePurchasePaymentRules(client, actor, pendingOptions);
    assert.equal(ready.current[0].ruleId, null);
    assert.equal(ready.proposals[0].approvalReady, true);
    assert.equal(ready.accountBasis, 'CURRENT_CHART');
    assert.equal(ready.reversalExposure[0].paymentCount, '1');
    assert.deepEqual((await diagnosePurchasePaymentRules(client, { ...actor, branchId: 'other' }, pendingOptions)).proposals, []);
    await client.query("UPDATE erp_chart_account SET postable = false WHERE company_id = 'co' AND code = 'BANK-LOCAL'");
    assert.deepEqual((await diagnosePurchasePaymentRules(client, actor, pendingOptions)).proposals, [
      { ruleId: first.id, currency: 'BRL', credit: { code: 'BANK-LOCAL', issues: ['NOT_POSTABLE'] }, approvalReady: false },
    ]);
    await assert.rejects(reviewPurchasePaymentRule(client, actor, first.id, { decision: 'approve', reason: 'Conferência' }),
      { code: 'PURCHASE_PAYMENT_RULE_ACCOUNT_UNAVAILABLE' });
    await client.query('ROLLBACK TO SAVEPOINT purchase_payment_pending_diagnosis');
  });
  await assert.rejects(propose('BANK'), { code: 'PURCHASE_PAYMENT_RULE_PENDING' });
  await assert.rejects(approve(first.id, { ...actor, id: manager.id }), { code: 'PURCHASE_PAYMENT_RULE_SEGREGATION' });
  assert.equal((await simulation()).paymentRuleId, null);
  await approve(first.id);
  const approved = await simulation();
  assert.equal(approved.paymentRuleId, first.id);
  assert.equal(approved.current.paymentLines[1].account, 'BANK-LOCAL');
  const rules = await listPurchasePaymentRules(db, actor);
  assert.deepEqual(rules.rules.map(rule => [rule.id, rule.current]), [[first.id, true]]);
  assert.deepEqual((await listPurchasePaymentRules(db, { ...actor, branchId: 'other' })).rules, []);

  const store = createPurchaseStore(db);
  const posted = await store.mutate({ actor: { ...actor, role: 'treasury' }, id: orderId, action: 'pay',
    payload: { invoiceId: 'N1', paymentId: 'P-NEW', amountMinor: 3250 }, key: randomUUID() });
  assert.equal(posted.payments.at(-1).paymentRuleId, first.id);
  assert.equal(posted.journal.at(-1).lines[1].account, 'BANK-LOCAL');
  const replacement = await propose('BANK');
  await approve(replacement.id);
  await transaction(db, async client => {
    await client.query('SAVEPOINT historical_account_availability');
    await client.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'co' AND code = 'BANK-LOCAL'");
    const diagnosis = await diagnosePurchasePaymentRules(client, actor, { currency: 'BRL' });
    assert.deepEqual(diagnosis.current.map(row => [row.ruleId, row.credit.code, row.ready]), [[replacement.id, 'BANK', true]]);
    assert.deepEqual(diagnosis.reversalExposure, [
      { currency: 'BRL', paymentCount: '2', blockedCount: '1', blockedMinor: '3250', unverifiedCount: '1' },
    ]);
    assert.deepEqual(diagnosis.payments.map(row => [row.paymentId, row.status, row.unavailableAccounts]), [
      ['P-NEW', 'BLOCKED', ['BANK-LOCAL']], ['LEGACY', 'UNVERIFIED', []],
    ]);
    await client.query('ROLLBACK TO SAVEPOINT historical_account_availability');
  });
  const remoteDiagnosis = await diagnosePurchasePaymentRules(db, { ...actor, branchId: 'other' }, { currency: 'BRL' });
  assert.equal(remoteDiagnosis.current[0].ruleId, null);
  assert.deepEqual(remoteDiagnosis.reversalExposure, []);
  await assert.rejects(diagnosePurchasePaymentRules(null, { ...actor, role: 'treasury' }), { code: 'PURCHASE_PAYMENT_RULE_DENIED' });
  const reversal = await store.mutate({ actor, id: orderId, action: 'reverse',
    payload: { type: 'payment', id: 'P-NEW', reason: 'Estornar pagamento após trocar a regra' }, key: randomUUID() });
  assert.equal(reversal.payments.at(-1).paymentRuleId, first.id);
  assert.equal(reversal.journal.at(-1).lines[1].account, 'BANK-LOCAL');
  assert.equal(reversal.journal.at(-1).lines[1].debitMinor, 3250);
  const afterReversal = await diagnosePurchasePaymentRules(db, actor);
  assert.deepEqual(afterReversal.payments.map(row => row.paymentId), ['LEGACY']);
  const { rows: ledger } = await db.query(`SELECT line.account, line.debit_minor::text AS debit, line.credit_minor::text AS credit
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id WHERE entry.document_id = $1
    AND line.account = 'BANK-LOCAL' ORDER BY entry.id`, [orderId]);
  assert.deepEqual(ledger, [{ account: 'BANK-LOCAL', debit: '0', credit: '3250' },
    { account: 'BANK-LOCAL', debit: '3250', credit: '0' }]);
  const applications = await reportPurchasePaymentRuleApplications(db, actor, orderId);
  const [payment] = applications.entries;
  assert.equal(applications.nextBefore, null);
  assert.deepEqual([payment.paymentId, payment.invoiceId, payment.paymentStatus], ['P-NEW', 'N1', 'REVERSED']);
  assert.equal(payment.rule.id, first.id);
  assert.equal(payment.rule.creditAccount, 'BANK-LOCAL');
  assert.equal(payment.posting.status, 'MATCHED');
  assert.equal(payment.reversal.status, 'MATCHED');
  assert.deepEqual(payment.posting.recordedLines, payment.posting.postedLines);
  assert.deepEqual(payment.reversal.recordedLines, payment.reversal.postedLines);
  assert.equal(payment.reversal.postedLines[1].debitMinor, '3250');
  await transaction(db, async client => {
    await client.query('SAVEPOINT audit_purchase_payment');
    const divergent = structuredClone(reversal);
    const document = divergent.payments.at(-1);
    const journal = divergent.journal.find(row => row.id === document.journalId);
    journal.lines[1].account = 'BANK';
    journal.sourceId = 'OUTRO-PAGAMENTO';
    await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [orderId, divergent]);
    const detailed = await reportPurchasePaymentRuleApplications(client, actor, orderId, { detail: '1' });
    assert.equal(detailed.entries[0].posting.status, 'DIVERGENT');
    assert.deepEqual(detailed.entries[0].posting.differences, ['sourceReference', 'lines']);
    assert.deepEqual(detailed.entries[0].reversal.differences, []);
    journal.id = document.journalId = 'AUSENTE-NO-RAZAO';
    await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [orderId, divergent]);
    assert.equal((await reportPurchasePaymentRuleApplications(client, actor, orderId)).entries[0].posting.status, 'MISSING_ENTRY');
    document.journalId = 'AUSENTE-NO-DIARIO';
    await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [orderId, divergent]);
    assert.equal((await reportPurchasePaymentRuleApplications(client, actor, orderId)).entries[0].posting.status, 'MISSING_JOURNAL');
    await client.query('ROLLBACK TO SAVEPOINT audit_purchase_payment');
  });
  assert.deepEqual((await reportPurchasePaymentRuleApplications(db, actor, orderId, { before: '1' })).entries, []);
  await assert.rejects(reportPurchasePaymentRuleApplications(db, actor, orderId, { detail: '0' }),
    { code: 'INVALID_PURCHASE_PAYMENT_RULE_APPLICATION_DETAIL' });
  await assert.rejects(reportPurchasePaymentRuleApplications(db, { ...actor, branchId: 'other' }, orderId),
    { code: 'PURCHASE_PAYMENT_RULE_APPLICATION_ORDER_NOT_FOUND' });
  await assert.rejects(reportPurchasePaymentRuleApplications(db, { ...actor, role: 'treasury' }, orderId),
    { code: 'PURCHASE_PAYMENT_RULE_DENIED' });
});
