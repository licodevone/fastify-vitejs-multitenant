import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createAccount, exportChartAccounts, listAccountHistory, listAccounts, readAccountSalesRuleUsage, reviseAccount, validatePostingAccounts } from './chart.mjs';
import { createSalesRevenueRule, reviewSalesRevenueRule } from './sales-revenue-rules.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const manager = { id: 'finance-lead', companyId: 'a', role: 'accounting_manager' };
const draft = { name: 'Conta de teste', type: 'ASSET', reason: 'Estrutura de teste' };

test('restringe o acesso antes de consultar o banco', async () => {
  await assert.rejects(listAccounts(null, { ...manager, role: 'requester' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportChartAccounts(null, { ...manager, role: 'requester' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportChartAccounts(null, manager, { cursor: 'código inválido' }), { code: 'INVALID_ACCOUNT_CODE' });
  await assert.rejects(listAccounts(null, manager, { type: 'OTHER' }), { code: 'INVALID_ACCOUNT_TYPE' });
  await assert.rejects(listAccounts(null, manager, { postable: 'yes' }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(listAccounts(null, manager, { subtreeCode: 'código inválido' }), { code: 'INVALID_ACCOUNT_CODE' });
  await assert.rejects(createAccount(null, { ...manager, role: 'controller' }, draft), { code: 'ACCOUNTING_ACCESS_DENIED' });
});

test('mantém contas, versões e uma hierarquia concorrente por empresa', { skip: !testUrl }, async t => {
  const schema = `erp_coa_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(pool, async client => {
    await client.query(await readFile(new URL('../platform/001-initial.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../platform/002-stock-and-sales.sql', import.meta.url), 'utf8'));
    await client.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
    await client.query(await readFile(new URL('./004-accounting.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('./009-chart-of-accounts.sql', import.meta.url), 'utf8'));
    await client.query(`INSERT INTO erp_branch VALUES ('a', 'main', 'Matriz A', 'BR-SP'),
      ('a', 'other', 'Filial A', 'BR-MG'), ('b', 'main', 'Matriz B', 'BR-SP')`);
    await client.query(await readFile(new URL('./194-sales-revenue-rules.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('./196-sales-return-accounts.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('./197-sales-collection-accounts.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('./198-sales-refund-accounts.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('./199-purchase-payment-rules.sql', import.meta.url), 'utf8'));
  });

  const create = input => transaction(pool, client => createAccount(client, manager, { ...draft, ...input }));
  const revise = (code, input) => transaction(pool, client => reviseAccount(client, manager, code, { reason: draft.reason, ...input }));
  const original = await listAccounts(pool, { ...manager, role: 'controller' });
  assert.equal(original.accounts.length, 13);
  assert.equal(original.accounts.find(row => row.code === 'BANK').system, true);
  assert.equal((await listAccountHistory(pool, manager, 'BANK')).history[0].actorId, 'system:migration-009');
  await assert.rejects(revise('BANK', { version: 1, active: false }), { code: 'SYSTEM_ACCOUNT_REQUIRED' });

  const first = await create({ code: '1.01', parentCode: '1', postable: false });
  await create({ code: '1.02', parentCode: '1', postable: false });
  const races = await Promise.allSettled([
    revise('1.01', { version: 1, parentCode: '1.02' }),
    revise('1.02', { version: 1, parentCode: '1.01' }),
  ]);
  assert.equal(races.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(races.find(result => result.status === 'rejected').reason.code, 'ACCOUNT_HIERARCHY_CYCLE');
  const group = await create({ code: '1.03', parentCode: '1', postable: false });
  const leaf = await create({ code: '1.03.01', parentCode: group.code, postable: true });
  assert.equal(leaf.version, 1);
  await assert.rejects(create({ code: '1.04', parentCode: leaf.code, postable: false }), { code: 'INVALID_ACCOUNT_PARENT' });
  await assert.rejects(create({ code: '1.04', parentCode: '2', postable: false }), { code: 'INVALID_ACCOUNT_PARENT' });
  await assert.rejects(revise(group.code, { version: 1, active: false }), { code: 'ACCOUNT_HAS_CHILDREN' });
  const disabled = await revise(leaf.code, { version: 1, active: false, name: 'Conta revisada' });
  assert.equal(disabled.version, 2);
  await assert.rejects(revise(leaf.code, { version: 1, active: true }), { code: 'STALE_ACCOUNT_VERSION' });
  await assert.rejects(revise(leaf.code, { version: 2, type: 'EXPENSE' }), { code: 'IMMUTABLE_ACCOUNT_FIELDS' });
  assert.equal((await revise(group.code, { version: 1, active: false })).active, false);
  await assert.rejects(revise(leaf.code, { version: 2, active: true }), { code: 'INVALID_ACCOUNT_PARENT' });
  const scopedPage = await listAccounts(pool, manager, { subtreeCode: group.code });
  assert.deepEqual(scopedPage.accounts.map(row => row.code), [group.code, leaf.code]);
  const subtreeSelection = { subtreeCode: '1', postable: true, active: false, cursor: group.code };
  assert.deepEqual(await exportChartAccounts(pool, manager, subtreeSelection), {
    schemaVersion: 1, filters: subtreeSelection, accounts: [disabled], nextCursor: null,
  });
  assert.deepEqual(await listAccounts(pool, { ...manager, companyId: 'b' }, { subtreeCode: group.code }),
    { accounts: [], nextCursor: null });

  const history = await listAccountHistory(pool, manager, leaf.code);
  assert.deepEqual(history.history.map(item => [item.version, item.actorId, item.snapshot.name]), [
    [2, manager.id, 'Conta revisada'], [1, manager.id, draft.name],
  ]);
  await assert.rejects(listAccountHistory(pool, { ...manager, companyId: 'b' }, first.code), { code: 'ACCOUNT_NOT_FOUND' });
  await assert.rejects(pool.query("DELETE FROM erp_chart_account_revision WHERE code = 'BANK'"), /append-only/);
  await transaction(pool, client => validatePostingAccounts(client, manager, [{ account: 'BANK' }]));
  await assert.rejects(transaction(pool, client => validatePostingAccounts(client, manager,
    [{ account: '1' }, { account: 'MISSING' }, { account: leaf.code }])), { code: 'UNAVAILABLE_POSTING_ACCOUNT' });

  await pool.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
    SELECT 'a', 'Z' || lpad(sequence::text, 3, '0'), 'Conta para paginação', 'ASSET', true
    FROM generate_series(1, 101) AS sequence`);
  const controller = { ...manager, role: 'controller' };
  const firstPage = await exportChartAccounts(pool, controller);
  assert.deepEqual(firstPage, { schemaVersion: 1, filters: { cursor: null }, ...await listAccounts(pool, controller) });
  assert.deepEqual(firstPage.accounts.find(row => row.code === leaf.code), disabled);
  assert.ok(firstPage.nextCursor);
  const nextPage = await exportChartAccounts(pool, controller, { cursor: ` ${firstPage.nextCursor} ` });
  assert.deepEqual(nextPage, { schemaVersion: 1, filters: { cursor: firstPage.nextCursor },
    ...await listAccounts(pool, controller, { cursor: firstPage.nextCursor }) });
  assert.ok(nextPage.accounts.length);
  assert.equal(nextPage.nextCursor, null);
  const selection = { code: ' Z101 ', type: 'ASSET', active: 'true', postable: true };
  const selected = await listAccounts(pool, controller, selection);
  assert.deepEqual(selected.accounts.map(row => row.code), ['Z101']);
  assert.deepEqual(await exportChartAccounts(pool, controller, selection), {
    schemaVersion: 1, filters: { cursor: null, code: 'Z101', type: 'ASSET', active: true, postable: true }, ...selected,
  });
  assert.deepEqual(await listAccounts(pool, controller, { ...selection, active: false }), { accounts: [], nextCursor: null });
  assert.deepEqual(await listAccounts(pool, { ...controller, companyId: 'b' }, selection), { accounts: [], nextCursor: null });
  const postingPage = await listAccounts(pool, controller, { type: 'ASSET', postable: true });
  const remainingPostingPage = await listAccounts(pool, controller, { type: 'ASSET', postable: true, cursor: postingPage.nextCursor });
  assert.ok(postingPage.nextCursor);
  assert.ok(remainingPostingPage.accounts.length);
  assert.ok(remainingPostingPage.accounts.every(row => row.type === 'ASSET' && row.postable && row.code > postingPage.nextCursor));
  assert.deepEqual(await exportChartAccounts(pool, { ...controller, companyId: 'b' }, { cursor: firstPage.nextCursor }), {
    schemaVersion: 1, filters: { cursor: firstPage.nextCursor }, accounts: [], nextCursor: null,
  });

  await t.test('protege contas usadas pelas regras vigentes da empresa', async () => {
    const local = { ...manager, branchId: 'main' };
    const foreign = { ...local, companyId: 'b' };
    const remote = { ...local, branchId: 'other' };
    const code = '4.NOVO';
    const createRevenue = actor => transaction(pool, client => createAccount(client, actor, {
      ...draft, code, type: 'REVENUE', parentCode: '4', postable: true,
    }));
    const propose = (actor, revenueAccount, returnAccount, collectionAccount, refundAccount) => transaction(pool, client => createSalesRevenueRule(client, actor, {
      currency: 'BRL', revenueAccount, returnAccount, collectionAccount, refundAccount, reason: draft.reason,
    }));
    const approve = (actor, rule) => transaction(pool, client => reviewSalesRevenueRule(client,
      { ...actor, role: 'controller', id: 'reviewer' }, rule.id, { decision: 'approve', reason: draft.reason }));
    await createRevenue(local);
    await createRevenue(foreign);
    const remoteRule = await propose(remote, 'SALES', code);
    await approve(remote, remoteRule);
    const localRule = await propose(local, code);
    assert.deepEqual(await readAccountSalesRuleUsage(pool, local, code), {
      schemaVersion: 1, accountCode: code, total: '1', branchTotal: '0', rules: [], truncated: false,
    });
    assert.deepEqual((await readAccountSalesRuleUsage(pool, remote, code)).rules,
      [{ id: remoteRule.id, currency: 'BRL', invoice: false, return: true, collection: false, refund: false }]);
    assert.equal((await readAccountSalesRuleUsage(pool, foreign, code)).total, '0');
    await assert.rejects(revise(code, { version: 1, postable: false }), { code: 'ACCOUNT_IN_ACTIVE_SALES_RULE' });
    await approve(remote, await propose(remote, 'SALES'));
    const attempts = await Promise.allSettled([approve(local, localRule), revise(code, { version: 1, active: false })]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    if (attempts[0].status === 'fulfilled') {
      assert.equal(attempts[1].reason.code, 'ACCOUNT_IN_ACTIVE_SALES_RULE');
      await approve(local, await propose(local, 'SALES'));
      assert.equal((await revise(code, { version: 1, active: false })).active, false);
    } else {
      assert.equal(attempts[0].reason.code, 'SALES_REVENUE_RULE_INVALID_ACCOUNT');
    }
    assert.equal((await readAccountSalesRuleUsage(pool, local, code)).total, '0');
    const cash = '1.CAIXA';
    await transaction(pool, client => createAccount(client, local, { ...draft, code: cash, type: 'ASSET', parentCode: '1', postable: true }));
    const receiptRule = await propose(remote, 'SALES', null, cash);
    await approve(remote, receiptRule);
    const use = await readAccountSalesRuleUsage(pool, remote, cash);
    assert.deepEqual(use.rules, [{ id: receiptRule.id, currency: 'BRL', invoice: false, return: false, collection: true, refund: false }]);
    await assert.rejects(revise(cash, { version: 1, active: false }), { code: 'ACCOUNT_IN_ACTIVE_SALES_RULE' });
    const refundRule = await propose(remote, 'SALES', null, null, cash);
    await approve(remote, refundRule);
    assert.deepEqual((await readAccountSalesRuleUsage(pool, remote, cash)).rules,
      [{ id: refundRule.id, currency: 'BRL', invoice: false, return: false, collection: false, refund: true }]);
    await assert.rejects(revise(cash, { version: 1, active: false }), { code: 'ACCOUNT_IN_ACTIVE_SALES_RULE' });
  });
});
