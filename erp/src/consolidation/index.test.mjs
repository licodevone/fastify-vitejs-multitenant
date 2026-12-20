import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createAccount } from '../accounting/chart.mjs';
import { changePeriod, postJournalDelta } from '../accounting/index.mjs';
import { getConsolidatedTrialBalance, listConsolidationGroups, listEliminationLines, previewElimination } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const controller = { id: 'horizonte-sp-group_controller', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'group_controller' };
const april = { groupId: 'grupo-piloto', period: '2026-04' };

test('exige papel de grupo e parâmetros válidos antes de consultar o razão', async () => {
  await assert.rejects(listConsolidationGroups(null, { ...controller, role: 'controller' }), { code: 'CONSOLIDATION_ACCESS_DENIED' });
  await assert.rejects(getConsolidatedTrialBalance(null, controller, { ...april, period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(previewElimination(null, controller, { ...april, lines: [
    { entryId: '9223372036854775808', lineNumber: 1 }, { entryId: '1', lineNumber: 1 },
  ] }), { code: 'INVALID_ELIMINATION_SELECTION' });
});

test('balancete por grupo usa concessão explícita, vigência, mês local, equivalência contábil e moeda', { skip: !testUrl }, async t => {
  const schema = `erp_group_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('horizonte','Horizonte'), ('vertice','Vértice'), ('outside','Externa')");
    await client.query(`INSERT INTO erp_branch VALUES ('horizonte','horizonte-sp','São Paulo','BR-SP'),
      ('horizonte','horizonte-mg','Minas Gerais','BR-MG'), ('vertice','vertice-pr','Paraná','BR-PR'), ('outside','outside-sp','São Paulo','BR-SP')`);
    for (const path of ['../accounting/004-accounting.sql', '../accounting/009-chart-of-accounts.sql', './019-consolidation-groups.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
  });
  const groups = await listConsolidationGroups(db, controller);
  assert.deepEqual(groups, { groups: [{ id: 'grupo-piloto', name: 'Grupo piloto' }] });
  assert.deepEqual(await listConsolidationGroups(db, { ...controller, id: 'outra-pessoa' }), { groups: [] });
  await assert.rejects(getConsolidatedTrialBalance(db, { ...controller, branchId: 'horizonte-mg' }, april),
    { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
  await assert.rejects(getConsolidatedTrialBalance(db, { ...controller, companyId: 'vertice', branchId: 'vertice-pr' }, april),
    { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });

  const localAccount = { code: 'EXTRA-1', name: 'Conta local sem equivalência', type: 'ASSET', postable: true, reason: 'Estrutura local' };
  const vertice = { ...controller, companyId: 'vertice', branchId: 'vertice-pr' };
  for (const actor of [controller, vertice]) {
    await transaction(db, client => createAccount(client, { ...actor, role: 'accounting_manager' }, localAccount));
  }
  await db.query("INSERT INTO erp_consolidation_group VALUES ('outro-grupo','Outro grupo')");
  await db.query("INSERT INTO erp_consolidation_member VALUES ('outro-grupo','outside','2000-01-01',NULL)");
  const outside = { ...controller, companyId: 'outside', branchId: 'outside-sp' };

  const book = (actor, amount, { currency = 'BRL', account = 'INVENTORY', occurredAt = '2026-05-01T01:00:00.000Z' } = {}) =>
    transaction(db, client => postJournalDelta(client, actor, { module: 'purchase', documentId: randomUUID(), entries: [{
      id: 'J-1', sourceType: 'receipt', sourceId: 'ref', currency, occurredAt,
      lines: [{ account, debitMinor: amount, creditMinor: 0 },
        { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: amount }],
    }] }));
  const max = Number.MAX_SAFE_INTEGER;
  await book(controller, max);
  await book({ ...controller, branchId: 'horizonte-mg' }, max);
  await book(vertice, max);
  await book(vertice, 11, { currency: 'USD' });
  await book(vertice, 2, { account: localAccount.code });
  await book(controller, 3, { account: localAccount.code });
  await book(outside, 90000);
  await book(vertice, 200, { occurredAt: '2026-05-01T10:00:00.000Z' });
  await transaction(db, client => changePeriod(client, { ...vertice, role: 'accounting_manager' },
    { period: '2026-04', action: 'close', reason: 'Controle do teste' }));

  const view = await getConsolidatedTrialBalance(db, controller, april);
  assert.equal(view.updatedAt instanceof Date, true);
  assert.equal(view.period, '2026-04');
  assert.deepEqual(view.entities.map(({ companyId, periodStatus }) => [companyId, periodStatus]), [
    ['horizonte', 'OPEN'], ['vertice', 'CLOSED'],
  ]);
  const getBalance = (list, account, currency) => list.find(row => row.account === account && row.currency === currency);
  assert.equal(getBalance(view.entities[0].balances, 'INVENTORY', 'BRL').debitMinor, '18014398509481982');
  assert.equal(getBalance(view.totals, 'INVENTORY', 'BRL').debitMinor, '27021597764222973');
  assert.equal(getBalance(view.totals, 'INVENTORY', 'USD').debitMinor, '11');
  assert.equal(getBalance(view.totals, 'ACCOUNTS_PAYABLE', 'BRL').netMinor, '-27021597764222978');
  assert.equal(view.unmappedBalanceRows, 2);
  assert.equal(getBalance(view.entities[0].balances, localAccount.code, 'BRL').groupAccount, null);
  assert.equal(getBalance(view.totals, localAccount.code, 'BRL'), undefined);
  await db.query("UPDATE erp_consolidation_member SET after_last_period = '2026-05-01' WHERE company_id = 'vertice'");
  const may = await getConsolidatedTrialBalance(db, controller, { ...april, period: '2026-05' });
  assert.deepEqual(may.entities.map(row => row.companyId), ['horizonte']);
  assert.equal(may.entities[0].periodStatus, 'UNREGISTERED');
  assert.deepEqual(may.totals, []);
  await t.test('prévia usa linhas mapeadas, escopo, valores exatos e lançamentos ainda vigentes', async () => {
    const reversible = { id: 'original', sourceType: 'receipt', sourceId: 'estornado', currency: 'BRL', occurredAt: '2026-04-28T12:00:00.000Z',
      lines: [{ account: 'INVENTORY', debitMinor: 800, creditMinor: 0 }, { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 800 }] };
    await transaction(db, client => postJournalDelta(client, controller, { module: 'purchase', documentId: randomUUID(), entries: [reversible, {
      ...reversible, id: 'reversal', reversalOf: reversible.id,
      lines: reversible.lines.map(line => ({ account: line.account, debitMinor: line.creditMinor, creditMinor: line.debitMinor })),
    }] }));
    const before = await db.query('SELECT count(*) FROM erp_ledger_entry');
    const { lines } = await listEliminationLines(db, controller, april);
    assert.ok(lines.every(row => row.companyId !== 'outside' && row.account !== localAccount.code && row.sourceReference !== 'estornado'));
    const lhs = lines.find(row => row.companyId === 'horizonte' && row.debitMinor === String(max));
    const rhs = lines.find(row => row.companyId === 'vertice' && row.creditMinor === String(max));
    const key = ({ entryId, lineNumber }) => ({ entryId, lineNumber });
    const preview = await previewElimination(db, controller, { ...april, lines: [key(lhs), key(rhs)] });
    assert.equal(preview.amountMinor, String(max));
    assert.equal(preview.currency, 'BRL');
    assert.equal(preview.eligible, true);
    assert.equal(preview.adjustments.find(row => row.companyId === lhs.companyId).creditMinor, String(max));
    assert.equal(preview.adjustments.find(row => row.companyId === rhs.companyId).debitMinor, String(max));
    assert.deepEqual(await previewElimination(db, controller, { ...april, lines: [key(rhs), key(lhs)] }), preview);
    for (const mismatch of [
      lines.find(row => row.companyId === lhs.companyId && row.creditMinor === String(max)),
      lines.find(row => row.companyId === rhs.companyId && row.currency === 'USD' && row.creditMinor === '11'),
      lines.find(row => row.companyId === rhs.companyId && row.currency === 'BRL' && row.creditMinor === '2'),
    ]) {
      await assert.rejects(previewElimination(db, controller, { ...april, lines: [key(lhs), key(mismatch)] }),
        { code: 'ELIMINATION_LINES_INCOMPATIBLE' });
    }
    await assert.rejects(previewElimination(db, controller, { ...april, period: '2026-05', lines: [key(lhs), key(rhs)] }),
      { code: 'ELIMINATION_LINES_INCOMPATIBLE' });
    await assert.rejects(previewElimination(db, { ...controller, branchId: 'horizonte-mg' }, { ...april, lines: [key(lhs), key(rhs)] }),
      { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
    assert.deepEqual((await db.query('SELECT count(*) FROM erp_ledger_entry')).rows, before.rows);
  });
  await db.query("UPDATE erp_consolidation_grant SET revoked_at = now() WHERE actor_id = 'horizonte-sp-group_controller'");
  await assert.rejects(getConsolidatedTrialBalance(db, controller, april), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
  await assert.rejects(listEliminationLines(db, controller, april), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
});
