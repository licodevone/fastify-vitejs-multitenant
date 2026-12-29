import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, compareCashMovements, compareFinancialPositions, compareMonthlyIncomeStatements, comparePeriodBalances, exportAccountingPeriods, exportLedger, exportPeriodBalanceComparison, exportPeriodBalances, exportPeriodBalancesByType, listCashMovementEntries, listLedger, listPeriodBalances,
  listPeriods, postJournalDelta, previewResultClosing, readAccumulatedIncomeStatement, readAssetAccountMovements, readCashMovementSeries, readCashMovements, readEquityMovements, readFinancialPositionSeries, readLiabilityAccountMovements, readMonthlyIncomeStatement, readPeriodFinancialPosition,
  summarizePeriodBalancesByType } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'operator', companyId: 'main', branchId: 'sp', role: 'controller' };
const manager = { ...actor, role: 'accounting_manager' };

test('balancete acumulado valida o perfil e a competência antes da consulta', async () => {
  const db = { query: () => assert.fail('Consulta indevida') };
  for (const readPeriods of [listPeriods, exportAccountingPeriods]) {
    await assert.rejects(readPeriods(db, { ...actor, role: 'warehouse' }, { status: 'ARCHIVED' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
    for (const status of ['', null, 'ARCHIVED', ['OPEN', 'CLOSED']]) {
      await assert.rejects(readPeriods(db, actor, { status }), { code: 'INVALID_ACCOUNTING_PERIOD_STATUS' });
    }
    await assert.rejects(readPeriods(db, actor, { from: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
    await assert.rejects(readPeriods(db, actor, { to: '2026-04\n' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
    await assert.rejects(readPeriods(db, actor, { from: '2026-05', to: '2026-04' }), { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
  }
  await assert.rejects(listLedger(db, { ...actor, role: 'treasury' }, { period: '2026-04', module: 'purchase' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(listLedger(db, actor, { period: '2026-13', module: 'purchase' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  for (const module of ['', 'inventory', ['purchase', 'sales']]) {
    await assert.rejects(listLedger(db, actor, { period: '2026-04', module }), { code: 'INVALID_ACCOUNTING_LEDGER_MODULE' });
  }
  for (const sourceReference of ['', '   ', null, 'a\0b', 'x'.repeat(201), ['NF001', 'NF002']]) {
    await assert.rejects(listLedger(db, actor, { period: '2026-04', sourceReference }), { code: 'INVALID_ACCOUNTING_LEDGER_REFERENCE' });
  }
  await assert.rejects(exportLedger(db, { ...actor, role: 'treasury' }, { period: '2026-04' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportLedger(db, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(exportLedger(db, actor, { period: '2026-04', module: 'invalid' }), { code: 'INVALID_ACCOUNTING_LEDGER_MODULE' });
  await assert.rejects(exportLedger(db, actor, { period: '2026-04', sourceReference: ' ' }), { code: 'INVALID_ACCOUNTING_LEDGER_REFERENCE' });
  await assert.rejects(listPeriodBalances(db, { ...actor, role: 'treasury' }, { period: '2026-04' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(listPeriodBalances(db, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(listPeriodBalances(db, actor, { period: '2026-04', asOf: '2026-02-30' }),
    { code: 'INVALID_TRIAL_BALANCE_CUTOFF' });
  await assert.rejects(comparePeriodBalances(db, { ...actor, role: 'treasury' }, { from: '2026-04', to: '2026-05' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(comparePeriodBalances(db, actor, { from: '2026-04', to: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(comparePeriodBalances(db, actor, { from: '2026-05', to: '2026-04' }), { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
  await assert.rejects(exportPeriodBalanceComparison(db, { ...actor, role: 'treasury' }, { from: '2026-04', to: '2026-05' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportPeriodBalanceComparison(db, actor, { from: '2026-05', to: '2026-04' }), { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
  await assert.rejects(summarizePeriodBalancesByType(db, { ...actor, role: 'treasury' }, { period: '2026-04' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(summarizePeriodBalancesByType(db, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(exportPeriodBalancesByType(db, { ...actor, role: 'treasury' }, { period: '2026-04' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportPeriodBalancesByType(db, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(previewResultClosing(db, { ...actor, role: 'treasury' }, { period: '2026-06' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(previewResultClosing(db, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(previewResultClosing(db, actor, { period: '2026-06', equityAccount: '' }), { code: 'INVALID_RESULT_CLOSING_ACCOUNT' });
  await assert.rejects(readFinancialPositionSeries(db, actor, { originBreakdown: '1' }),
    { code: 'INVALID_FINANCIAL_POSITION_ORIGIN_BREAKDOWN' });
  await assert.rejects(readFinancialPositionSeries(db, actor, { account: 'BANK', originBreakdown: '0' }),
    { code: 'INVALID_FINANCIAL_POSITION_ORIGIN_BREAKDOWN' });
});

function post(id, currency = 'BRL', amount = 20, occurredAt = '2026-05-01T01:00:00.000Z') {
  return {
    id, currency, sourceType: 'receipt', sourceId: 'received-1', occurredAt,
    lines: [{ account: 'INVENTORY', debitMinor: amount, creditMinor: 0 },
      { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: amount }],
  };
}

async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

test('migrates the original journal, scopes reports, preserves exact totals and locks closed periods', { skip: !testUrl }, async t => {
  const schema = `accounting_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
    await pool.query(await readFile(new URL(path, import.meta.url), 'utf8'));
  }
  await pool.query("INSERT INTO erp_company VALUES ('main', 'Main'), ('other', 'Other')");
  await pool.query("INSERT INTO erp_branch VALUES ('main', 'sp', 'São Paulo', 'BR-SP'), ('main', 'mg', 'Minas Gerais', 'BR-MG'), ('other', 'pr', 'Paraná', 'BR-PR')");

  const doc = randomUUID();
  const sale = randomUUID();
  const old = post('J-1', 'BRL', Number.MAX_SAFE_INTEGER);
  await pool.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [doc, actor.companyId, actor.branchId, { journal: [old] }]);
  await pool.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [sale, 'main', 'mg', {
      journal: [{ ...post('J-1', 'USD'), sourceType: undefined, sourceId: undefined, kind: 'invoice', reference: 'NF001' }],
    }]);

  await withTransaction(pool, async client => {
    await client.query(await readFile(new URL('./004-accounting.sql', import.meta.url), 'utf8'));
  });
  assert.deepEqual(await listPeriods(pool, actor), [{ period: '2026-04', status: 'OPEN' }]);
  assert.deepEqual(await exportAccountingPeriods(pool, actor), {
    schemaVersion: 1, periods: [{ period: '2026-04', status: 'OPEN', history: [] }],
  });
  assert.equal((await listLedger(pool, actor, { period: '2026-04' })).entries[0].occurredAt, old.occurredAt);
  assert.equal((await listLedger(pool, { ...actor, branchId: 'mg' }, { period: '2026-04' })).entries[0].sourceReference, 'NF001');
  assert.deepEqual(await listLedger(pool, { ...actor, companyId: 'other', branchId: 'pr' }, { period: '2026-04' }),
    { entries: [], balances: [] });

  const added = { ...post('J-2', 'BRL', 2), sourceId: 'received-%_2' };
  const changed = { module: 'purchase', documentId: doc, previousEntries: [old], entries: [old, added] };
  await assert.rejects(withTransaction(pool, client => postJournalDelta(client, actor, {
    ...changed, entries: [added, old],
  })), { code: 'JOURNAL_HISTORY_CHANGE' });
  await assert.rejects(withTransaction(pool, client => changePeriod(client, actor, {
    period: '2026-04', action: 'close', reason: 'sem autorização',
  })), { code: 'ACCOUNTING_ACCESS_DENIED' });

  // Lock the period in the closing transaction, then run a concurrent posting through another connection.
  const closer = await pool.connect();
  try {
    await closer.query('BEGIN');
    await changePeriod(closer, manager, { period: '2026-04', action: 'close', reason: 'Conciliação do piloto' });
    const blocked = assert.rejects(withTransaction(pool, client => postJournalDelta(client, actor, changed)),
      { code: 'ACCOUNTING_PERIOD_CLOSED' });
    await closer.query('COMMIT');
    await blocked;
  } finally {
    await closer.query('ROLLBACK');
    closer.release();
  }

  const closedPeriods = await listPeriods(pool, { ...actor, branchId: 'mg' }, { status: 'CLOSED' });
  assert.deepEqual(closedPeriods, [{ period: '2026-04', status: 'CLOSED' }]);
  assert.deepEqual(await listPeriods(pool, actor, { status: 'OPEN' }), []);
  const closedExport = await exportAccountingPeriods(pool, actor, { status: 'CLOSED' });
  assert.deepEqual(closedExport.filters, { status: 'CLOSED' });
  assert.deepEqual(closedExport.periods.map(({ period, status }) => ({ period, status })), closedPeriods);
  assert.deepEqual(closedExport.periods[0].history.map(({ action }) => action), ['close']);
  assert.deepEqual(await exportAccountingPeriods(pool, { ...actor, companyId: 'other', branchId: 'pr' }, { status: 'CLOSED' }),
    { schemaVersion: 1, filters: { status: 'CLOSED' }, periods: [] });

  await withTransaction(pool, client => changePeriod(client, manager,
    { period: '2026-04', action: 'reopen', reason: 'Ajuste documentado' }));
  const periodExport = await exportAccountingPeriods(pool, actor);
  assert.deepEqual(await exportAccountingPeriods(pool, actor, { status: 'OPEN' }),
    { ...periodExport, filters: { status: 'OPEN' } });
  assert.deepEqual(periodExport.periods.map(({ period, status }) => ({ period, status })), await listPeriods(pool, actor));
  assert.deepEqual(periodExport.periods[0].history.map(({ action, actorId, reason }) => ({ action, actorId, reason })), [
    { action: 'close', actorId: manager.id, reason: 'Conciliação do piloto' },
    { action: 'reopen', actorId: manager.id, reason: 'Ajuste documentado' },
  ]);
  assert.ok(periodExport.periods[0].history.every(event => /^\d+$/.test(event.id) && Number.isFinite(Date.parse(event.occurredAt))));
  const periodWindow = { status: 'OPEN', from: '2026-04', to: '2026-04' };
  assert.deepEqual(await listPeriods(pool, actor, periodWindow), [{ period: '2026-04', status: 'OPEN' }]);
  assert.deepEqual(await exportAccountingPeriods(pool, actor, periodWindow),
    { schemaVersion: 1, filters: periodWindow, periods: [periodExport.periods[0]] });
  assert.deepEqual(await listPeriods(pool, actor, { from: '2026-05' }), []);
  assert.deepEqual(await listPeriods(pool, actor, { to: '2026-03' }), []);
  assert.deepEqual((await exportAccountingPeriods(pool, { ...actor, companyId: 'other' }, periodWindow)).periods, []);
  assert.deepEqual((await exportAccountingPeriods(pool, { ...actor, companyId: 'other', branchId: 'pr' })).periods, []);
  await assert.rejects(exportAccountingPeriods(pool, { ...actor, role: 'warehouse' }), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await withTransaction(pool, client => postJournalDelta(client, actor, changed));
  const report = await listLedger(pool, actor, { period: '2026-04' });
  assert.equal(report.entries.length, 2);
  assert.deepEqual(report.balances.find(line => line.account === 'INVENTORY'), {
    currency: 'BRL', account: 'INVENTORY', creditMinor: '0', debitMinor: '9007199254740993', netMinor: '9007199254740993',
  });
  assert.deepEqual(await listLedger(pool, actor, { period: '2026-04', module: 'purchase' }), report);
  const ledgerSelection = { period: '2026-04', module: 'purchase', account: 'INVENTORY', currency: 'BRL', limit: '1' };
  const firstPage = await listLedger(pool, actor, ledgerSelection);
  assert.deepEqual(firstPage, { entries: [report.entries[0]], balances: report.balances, total: '2', nextCursor: report.entries[0].id });
  const secondSelection = { ...ledgerSelection, cursor: firstPage.nextCursor };
  const secondPage = await listLedger(pool, actor, secondSelection);
  assert.deepEqual(secondPage, { entries: [report.entries[1]], balances: report.balances, total: '2', nextCursor: null });
  assert.deepEqual(await exportLedger(pool, actor, secondSelection), {
    schemaVersion: 1, ...secondPage, filters: { ...secondSelection, limit: 1, sourceReference: null },
  });
  assert.deepEqual(await listLedger(pool, actor, { ...secondSelection, cursor: report.entries[1].id }), {
    entries: [], balances: report.balances, total: '2', nextCursor: null,
  });
  await assert.rejects(listLedger(pool, { ...actor, branchId: 'mg' }, secondSelection), { code: 'INVALID_ACCOUNTING_LEDGER_CURSOR' });
  await assert.rejects(listLedger(null, actor, { ...ledgerSelection, cursor: '9223372036854775808' }), { code: 'INVALID_ACCOUNTING_LEDGER_CURSOR' });
  await assert.rejects(listLedger(null, actor, { ...ledgerSelection, limit: '101' }), { code: 'INVALID_ACCOUNTING_LEDGER_LIMIT' });
  for (const scope of [actor, { ...actor, companyId: 'other', branchId: 'pr' }]) {
    assert.deepEqual(await listLedger(pool, scope, { period: '2026-04', module: 'sales' }), { entries: [], balances: [] });
  }
  const branchSales = await listLedger(pool, { ...actor, branchId: 'mg' }, { period: '2026-04', module: 'sales' });
  assert.deepEqual(branchSales.entries.map(entry => [entry.module, entry.sourceReference]), [['sales', 'NF001']]);
  const reference = await listLedger(pool, actor, { period: '2026-04', module: 'purchase', sourceReference: ' %_ ' });
  assert.deepEqual(reference.entries.map(entry => entry.sourceReference), ['received-%_2']);
  assert.deepEqual(reference.balances.map(row => [row.account, row.netMinor]), [['INVENTORY', '2'], ['RECEIPT_CLEARING', '-2']]);
  const exportedReference = await exportLedger(pool, actor, { period: '2026-04', module: 'purchase', sourceReference: ' %_ ' });
  assert.deepEqual(JSON.parse(JSON.stringify(exportedReference)), {
    schemaVersion: 1, ...reference, filters: { period: '2026-04', module: 'purchase', sourceReference: '%_' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await exportLedger(pool, actor, { period: '2026-04' }))), {
    schemaVersion: 1, ...report, filters: { period: '2026-04', module: null, sourceReference: null },
  });
  assert.deepEqual(await exportLedger(pool, { ...actor, branchId: 'mg' }, { period: '2026-04', sourceReference: '%_' }), {
    schemaVersion: 1, entries: [], balances: [], filters: { period: '2026-04', module: null, sourceReference: '%_' },
  });
  const accountSelection = { period: '2026-04', module: 'purchase', account: ' INVENTORY ', currency: 'BRL' };
  assert.deepEqual(await listLedger(pool, actor, accountSelection), report);
  assert.deepEqual(await exportLedger(pool, actor, accountSelection), {
    schemaVersion: 1, ...report, filters: { ...accountSelection, account: 'INVENTORY', sourceReference: null },
  });
  assert.deepEqual(await listLedger(pool, actor, { ...accountSelection, sourceReference: '%_' }), reference);
  assert.deepEqual(await listLedger(pool, actor, { ...accountSelection, currency: 'USD' }), { entries: [], balances: [] });
  assert.deepEqual(await listLedger(pool, actor, { ...accountSelection, account: 'INVENT' }), { entries: [], balances: [] });
  assert.deepEqual(await listLedger(pool, { ...actor, branchId: 'mg' }, accountSelection), { entries: [], balances: [] });
  await assert.rejects(listLedger(pool, actor, { ...accountSelection, account: '\0' }), { code: 'INVALID_ACCOUNTING_LEDGER_ACCOUNT' });
  await assert.rejects(listLedger(pool, actor, { ...accountSelection, currency: 'BRL\n' }), { code: 'INVALID_ACCOUNTING_LEDGER_CURRENCY' });
  for (const filters of [
    { sourceReference: 'Received' }, { sourceReference: 'NF001' }, { module: 'sales', sourceReference: '%_' },
    { period: '2026-05', sourceReference: '%_' },
  ]) {
    assert.deepEqual(await listLedger(pool, actor, { period: '2026-04', ...filters }), { entries: [], balances: [] });
  }
  assert.deepEqual(await listLedger(pool, { ...actor, branchId: 'mg' },
    { period: '2026-04', module: 'sales', sourceReference: 'F00' }), branchSales);
  await assert.rejects(pool.query("UPDATE erp_ledger_entry SET source_type = 'other'"), /append-only/);
  const audit = await pool.query('SELECT action, reason FROM erp_accounting_period_action ORDER BY id');
  assert.deepEqual(audit.rows, [
    { action: 'close', reason: 'Conciliação do piloto' }, { action: 'reopen', reason: 'Ajuste documentado' },
  ]);

  await t.test('acumula saldos exatos e conta a abertura uma vez na competência correta', async () => {
    const opening = { ...post('cutover', 'BRL', 7, '2026-05-01T03:00:00.000Z'),
      sourceType: 'opening_balance', sourceId: 'CORTE-01' };
    const monthly = post('J-3', 'BRL', 5, '2026-05-05T12:00:00.000Z');
    const dollar = post('J-4', 'USD', 11, '2026-05-06T12:00:00.000Z');
    await withTransaction(pool, async client => {
      await client.query(await readFile(new URL('../accounting-opening/033-accounting-opening.sql', import.meta.url), 'utf8'));
      await postJournalDelta(client, actor, { module: 'opening_balance', documentId: randomUUID(), entries: [opening] });
      await postJournalDelta(client, actor, { module: 'purchase', documentId: doc, entries: [monthly, dollar] });
    });
    const { entries: openingEntries, balances: openingBalances } =
      await listLedger(pool, manager, { period: '2026-05', module: 'opening_balance' });
    assert.deepEqual(openingEntries.map(entry => [entry.module, entry.sourceReference]), [['opening_balance', 'CORTE-01']]);
    assert.deepEqual(openingBalances.map(({ currency, account, netMinor }) => [currency, account, netMinor]),
      [['BRL', 'INVENTORY', '7'], ['BRL', 'RECEIPT_CLEARING', '-7']]);
    const april = await listPeriodBalances(pool, actor, { period: '2026-04' });
    assert.equal(april.balances.length, 2);
    assert.equal(april.balances[0].openingMinor, '0');
    assert.equal(april.balances[0].debitMinor, '9007199254740993');
    const may = await listPeriodBalances(pool, actor, { period: '2026-05' });
    assert.equal(may.period, '2026-05');
    assert.deepEqual(may.balances[0], {
      currency: 'BRL', account: 'INVENTORY', previousMinor: '9007199254740993', openingAdjustmentMinor: '7',
      openingMinor: '9007199254741000', debitMinor: '5', creditMinor: '0', movementMinor: '5', closingMinor: '9007199254741005',
    });
    assert.equal(may.balances[1].closingMinor, '-9007199254741005');
    assert.equal(may.balances[2].currency, 'USD');
    assert.equal(may.balances[2].closingMinor, '11');
    const june = await listPeriodBalances(pool, manager, { period: '2026-06' });
    assert.equal(june.balances[0].previousMinor, '9007199254741005');
    assert.equal(june.balances[0].movementMinor, '0');
    assert.equal(june.balances[0].closingMinor, june.balances[0].openingMinor);
    const otherBranch = await listPeriodBalances(pool, { ...actor, branchId: 'mg' }, { period: '2026-06' });
    assert.equal(otherBranch.balances[0].currency, 'USD');
    assert.equal(otherBranch.balances[0].closingMinor, '20');
    const otherCompany = await listPeriodBalances(pool, { ...actor, companyId: 'other', branchId: 'pr' }, { period: '2026-06' });
    assert.deepEqual(otherCompany.balances, []);
    assert.deepEqual((await listPeriodBalances(pool, actor, { period: '2026-03' })).balances, []);

    const comparison = await comparePeriodBalances(pool, manager, { from: '2026-04', to: '2026-06' });
    assert.deepEqual(comparison, { from: '2026-04', to: '2026-06', balances: [
      { currency: 'BRL', account: 'INVENTORY', fromClosingMinor: '9007199254740993', toClosingMinor: '9007199254741005', changeMinor: '12' },
      { currency: 'BRL', account: 'RECEIPT_CLEARING', fromClosingMinor: '-9007199254740993', toClosingMinor: '-9007199254741005', changeMinor: '-12' },
      { currency: 'USD', account: 'INVENTORY', fromClosingMinor: '0', toClosingMinor: '11', changeMinor: '11' },
      { currency: 'USD', account: 'RECEIPT_CLEARING', fromClosingMinor: '0', toClosingMinor: '-11', changeMinor: '-11' },
    ] });
    const firstBalance = await comparePeriodBalances(pool, actor, { from: '2026-03', to: '2026-04' });
    assert.deepEqual(firstBalance.balances.map(row => row.changeMinor), ['9007199254740993', '-9007199254740993']);
    const download = await exportPeriodBalanceComparison(pool, actor, { from: '2026-03', to: '2026-04' });
    assert.deepEqual(JSON.parse(JSON.stringify(download)), { schemaVersion: 1, ...firstBalance });
    const samePeriod = await comparePeriodBalances(pool, actor, { from: '2026-06', to: '2026-06' });
    assert.ok(samePeriod.balances.every(row => row.fromClosingMinor === row.toClosingMinor && row.changeMinor === '0'));
    const branchComparison = await comparePeriodBalances(pool, { ...actor, branchId: 'mg' }, { from: '2026-03', to: '2026-06' });
    assert.deepEqual(branchComparison.balances.map(row => [row.currency, row.changeMinor]), [['USD', '20'], ['USD', '-20']]);
    assert.deepEqual(await exportPeriodBalanceComparison(pool, { ...actor, branchId: 'mg' }, { from: '2026-03', to: '2026-06' }),
      { schemaVersion: 1, ...branchComparison });
    const companyComparison = await comparePeriodBalances(pool, { ...actor, companyId: 'other', branchId: 'pr' }, { from: '2026-03', to: '2026-06' });
    assert.deepEqual(companyComparison.balances, []);
  });

  await t.test('resume tipos do plano por moeda e preserva contas históricas sem cadastro', async () => {
    const legacy = post('LEGACY', 'BRL', 6, '2026-05-07T00:00:00.000Z');
    legacy.lines[1].account = 'LEGACY_OFFSET';
    const bank = post('BANK', 'BRL', 8, '2026-05-07T12:00:00.000Z');
    bank.lines[0].account = 'BANK';
    await withTransaction(pool, async client => {
      await postJournalDelta(client, actor, { module: 'purchase', documentId: randomUUID(), entries: [legacy, bank] });
      await client.query(await readFile(new URL('./009-chart-of-accounts.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
        VALUES ('other', 'LEGACY_OFFSET', 'Outra empresa', 'LIABILITY', true)`);
    });

    const selection = { period: '2026-05', asOf: '2026-05-06' };
    const historical = await listPeriodBalances(pool, manager, selection);
    assert.equal(historical.asOf, selection.asOf);
    assert.deepEqual(historical.balances.map(row => [row.currency, row.account, row.closingMinor]), [
      ['BRL', 'INVENTORY', '9007199254741005'], ['BRL', 'RECEIPT_CLEARING', '-9007199254741005'],
      ['USD', 'INVENTORY', '11'], ['USD', 'RECEIPT_CLEARING', '-11'],
    ]);
    assert.deepEqual(await exportPeriodBalances(pool, manager, selection), { schemaVersion: 1, ...historical });
    const beforeUtcOccurrence = await listPeriodBalances(pool, manager, { ...selection, asOf: '2026-04-30' });
    assert.deepEqual(beforeUtcOccurrence.balances, []);
    const openingDay = await listPeriodBalances(pool, manager, { ...selection, asOf: '2026-05-01' });
    assert.equal(openingDay.balances[0].previousMinor, '9007199254740993');
    assert.equal(openingDay.balances[0].openingAdjustmentMinor, '7');
    assert.equal(openingDay.balances[0].closingMinor, '9007199254741000');
    const anotherBranch = await listPeriodBalances(pool, { ...manager, branchId: 'mg' }, selection);
    assert.deepEqual(anotherBranch.balances.map(row => [row.currency, row.closingMinor]), [['USD', '20'], ['USD', '-20']]);

    const comparisonSelection = { from: '2026-04', to: '2026-05', asOf: selection.asOf };
    const historicalComparison = await comparePeriodBalances(pool, manager, comparisonSelection);
    assert.equal(historicalComparison.asOf, selection.asOf);
    assert.deepEqual(historicalComparison.balances.map(row => row.changeMinor), ['12', '-12', '11', '-11']);
    assert.deepEqual(await exportPeriodBalanceComparison(pool, manager, comparisonSelection),
      { schemaVersion: 1, ...historicalComparison });

    const historicalByType = await summarizePeriodBalancesByType(pool, manager, selection);
    assert.equal(historicalByType.asOf, selection.asOf);
    assert.equal(historicalByType.accountBasis, 'CURRENT_CHART');
    assert.deepEqual(historicalByType.unclassifiedAccounts, []);
    assert.deepEqual(await exportPeriodBalancesByType(pool, manager, selection), { schemaVersion: 1, ...historicalByType });

    const summary = await summarizePeriodBalancesByType(pool, manager, { period: '2026-05' });
    assert.equal(summary.period, '2026-05');
    assert.deepEqual(summary.groups.map(row => [row.currency, row.type, row.accountCount, row.closingMinor]), [
      ['BRL', 'ASSET', 2, '9007199254741019'],
      ['BRL', 'LIABILITY', 1, '-9007199254741013'],
      ['BRL', 'UNCLASSIFIED', 1, '-6'],
      ['USD', 'ASSET', 1, '11'],
      ['USD', 'LIABILITY', 1, '-11'],
    ]);
    assert.deepEqual(summary.groups[0], {
      currency: 'BRL', type: 'ASSET', accountCount: 2, previousMinor: '9007199254740993', openingAdjustmentMinor: '7',
      openingMinor: '9007199254741000', debitMinor: '19', creditMinor: '0', movementMinor: '19', closingMinor: '9007199254741019',
    });
    assert.deepEqual(summary.unclassifiedAccounts, [{ account: 'LEGACY_OFFSET', currency: 'BRL' }]);
    const movementFilters = { period: '2026-05', accounts: 'inventory, bank', currency: 'BRL' };
    const movements = await readAssetAccountMovements(pool, manager, movementFilters);
    assert.deepEqual(movements.accounts, ['INVENTORY', 'BANK']);
    assert.deepEqual(movements.currencies[0].totals, {
      previousMinor: '9007199254740993', openingAdjustmentMinor: '7', openingMinor: '9007199254741000',
      debitMinor: '19', creditMinor: '0', netMinor: '19', closingMinor: '9007199254741019',
    });
    assert.deepEqual(movements.currencies[0].accounts.map(row => [row.account, row.openingAdjustmentMinor, row.netMinor]),
      [['BANK', '0', '8'], ['INVENTORY', '7', '11']]);
    const inventorySeries = await readFinancialPositionSeries(pool, manager,
      { from: '2026-05', to: '2026-06', account: 'INVENTORY' });
    assert.deepEqual(inventorySeries.months[0].accountBalances, [
      { currency: 'BRL', openingMinor: '9007199254741000', movementMinor: '11', closingMinor: '9007199254741011' },
      { currency: 'USD', openingMinor: '0', movementMinor: '11', closingMinor: '11' },
    ]);
    assert.deepEqual(inventorySeries.months[1].accountBalances, [
      { currency: 'BRL', openingMinor: '9007199254741011', movementMinor: '0', closingMinor: '9007199254741011' },
      { currency: 'USD', openingMinor: '11', movementMinor: '0', closingMinor: '11' },
    ]);
    const withOrigins = await readFinancialPositionSeries(pool, manager,
      { from: '2026-05', to: '2026-06', account: 'INVENTORY', originBreakdown: '1' });
    assert.deepEqual(withOrigins.months.map(({ accountBalances }) => accountBalances.map(row => row.origins)), [
      [[{ module: 'purchase', debitMinor: '11', creditMinor: '0', netMinor: '11' }],
        [{ module: 'purchase', debitMinor: '11', creditMinor: '0', netMinor: '11' }]],
      [[], []],
    ]);
    const branchOrigins = await readFinancialPositionSeries(pool, { ...manager, branchId: 'mg' },
      { from: '2026-04', to: '2026-05', account: 'INVENTORY', originBreakdown: '1' });
    assert.deepEqual(branchOrigins.months.map(({ accountBalances }) => accountBalances), [
      [{ currency: 'USD', openingMinor: '0', movementMinor: '20', closingMinor: '20',
        origins: [{ module: 'sales', debitMinor: '20', creditMinor: '0', netMinor: '20' }] }],
      [{ currency: 'USD', openingMinor: '20', movementMinor: '0', closingMinor: '20', origins: [] }],
    ]);
    assert.deepEqual(movements.currencies[0].origins, [{ module: 'purchase', debitMinor: '19', creditMinor: '0', netMinor: '19' }]);
    assert.deepEqual((await readAssetAccountMovements(pool, { ...actor, branchId: 'mg' }, movementFilters)).currencies, []);
    await assert.rejects(readAssetAccountMovements(pool, actor, { ...movementFilters, accounts: 'RECEIPT_CLEARING' }),
      { code: 'INVALID_ASSET_MOVEMENT_ACCOUNTS' });
    await assert.rejects(readAssetAccountMovements(null, actor, { ...movementFilters, accounts: 'BANK,bank' }),
      { code: 'INVALID_ASSET_MOVEMENT_ACCOUNTS' });
    const liabilities = await readLiabilityAccountMovements(pool, manager, { ...movementFilters, accounts: 'RECEIPT_CLEARING' });
    const [liability] = liabilities.currencies;
    assert.equal(liability.totals.closingMinor, '9007199254741013');
    assert.equal(liability.totals.netMinor, '13');
    assert.deepEqual(liability.origins, [{ module: 'purchase', debitMinor: '0', creditMinor: '13', netMinor: '13' }]);
    const asOf = '2026-05-06';
    const assetAtCutoff = await readAssetAccountMovements(pool, manager, { ...movementFilters, asOf });
    assert.equal(assetAtCutoff.asOf, asOf);
    assert.deepEqual(assetAtCutoff.currencies[0].totals, {
      previousMinor: '9007199254740993', openingAdjustmentMinor: '7', openingMinor: '9007199254741000',
      debitMinor: '5', creditMinor: '0', netMinor: '5', closingMinor: '9007199254741005',
    });
    assert.deepEqual(assetAtCutoff.currencies[0].origins, [{ module: 'purchase', debitMinor: '5', creditMinor: '0', netMinor: '5' }]);
    const liabilityAtCutoff = await readLiabilityAccountMovements(pool, manager, { ...movementFilters, accounts: 'RECEIPT_CLEARING', asOf });
    assert.equal(liabilityAtCutoff.currencies[0].totals.netMinor, '5');
    assert.deepEqual(await readAssetAccountMovements(pool, manager, { ...movementFilters, asOf: '2026-05-07' }),
      { ...movements, asOf: '2026-05-07' });
    await assert.rejects(readLiabilityAccountMovements(null, manager, { ...movementFilters, asOf: '2026-02-30' }),
      { code: 'INVALID_BALANCE_ACCOUNT_MOVEMENT_CUTOFF' });
    assert.deepEqual((await readLiabilityAccountMovements(pool, { ...actor, branchId: 'mg' }, { ...movementFilters, accounts: 'RECEIPT_CLEARING' })).currencies, []);
    await assert.rejects(readLiabilityAccountMovements(pool, actor, { ...movementFilters, accounts: 'BANK' }),
      { code: 'INVALID_LIABILITY_MOVEMENT_ACCOUNTS' });
    const report = await exportPeriodBalancesByType(pool, manager, { period: '2026-05' });
    assert.deepEqual(JSON.parse(JSON.stringify(report)), { schemaVersion: 1, ...summary });
    const branch = await summarizePeriodBalancesByType(pool, { ...actor, branchId: 'mg' }, { period: '2026-05' });
    assert.deepEqual(branch.groups.map(row => [row.currency, row.closingMinor]), [['USD', '20'], ['USD', '-20']]);
    assert.deepEqual(branch.unclassifiedAccounts, []);
    assert.deepEqual(await exportPeriodBalancesByType(pool, { ...actor, branchId: 'mg' }, { period: '2026-05' }),
      { schemaVersion: 1, ...branch });
    assert.deepEqual(await summarizePeriodBalancesByType(pool, actor, { period: '2026-03' }),
      { period: '2026-03', groups: [], unclassifiedAccounts: [] });
  });

  await t.test('propõe zerar receitas e despesas por moeda sem alterar o razão', async () => {
    const sale = (id, amount, occurredAt) => {
      const entry = post(id, 'BRL', amount, occurredAt);
      entry.lines[1].account = 'TEST_REVENUE';
      return entry;
    };
    const expense = (currency, amount) => {
      const entry = post(`EXPENSE-${currency}`, currency, amount, '2026-06-02T12:00:00.000Z');
      entry.lines[0].account = 'TEST_EXPENSE';
      return entry;
    };
    await withTransaction(pool, async client => {
      await client.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable, active) VALUES
        ('main', 'TEST_REVENUE', 'Receita', 'REVENUE', true, true), ('main', 'TEST_EXPENSE', 'Despesa', 'EXPENSE', true, true),
        ('main', 'TEST_EQUITY', 'Resultados', 'EQUITY', true, true), ('main', 'TEST_INACTIVE', 'Inativa', 'EQUITY', true, false),
        ('other', 'OTHER_EQUITY', 'Outra empresa', 'EQUITY', true, true)`);
      await postJournalDelta(client, actor, { module: 'sales', documentId: randomUUID(), entries: [
        sale('REVENUE-1', Number.MAX_SAFE_INTEGER, '2026-05-01T12:00:00.000Z'),
        sale('REVENUE-2', 21, '2026-06-02T12:00:00.000Z'),
      ] });
      await postJournalDelta(client, actor, { module: 'purchase', documentId: randomUUID(), entries: [
        expense('BRL', 12), expense('USD', 5),
      ] });
    });
    const period = '2026-06';
    const before = await listPeriodBalances(pool, actor, { period });
    const preview = await previewResultClosing(pool, actor, { period, equityAccount: 'TEST_EQUITY' });
    assert.equal(preview.equityAccount, 'TEST_EQUITY');
    assert.deepEqual(preview.currencies, [
      { currency: 'BRL', resultMinor: '9007199254741000', lines: [
        { account: 'TEST_EXPENSE', type: 'EXPENSE', closingMinor: '12', debitMinor: '0', creditMinor: '12' },
        { account: 'TEST_REVENUE', type: 'REVENUE', closingMinor: '-9007199254741012', debitMinor: '9007199254741012', creditMinor: '0' },
      ], counterpart: { account: 'TEST_EQUITY', debitMinor: '0', creditMinor: '9007199254741000' } },
      { currency: 'USD', resultMinor: '-5', lines: [
        { account: 'TEST_EXPENSE', type: 'EXPENSE', closingMinor: '5', debitMinor: '0', creditMinor: '5' },
      ], counterpart: { account: 'TEST_EQUITY', debitMinor: '5', creditMinor: '0' } },
    ]);
    assert.deepEqual(preview.unclassifiedAccounts, [{ account: 'LEGACY_OFFSET', currency: 'BRL', closingMinor: '-6' }]);
    assert.ok((await previewResultClosing(pool, actor, { period })).currencies.every(row => row.counterpart === null));
    assert.deepEqual((await previewResultClosing(pool, { ...actor, branchId: 'mg' }, { period })).currencies, []);
    for (const equityAccount of ['INVENTORY', '3', 'TEST_INACTIVE', 'OTHER_EQUITY']) {
      await assert.rejects(previewResultClosing(pool, actor, { period, equityAccount }), { code: 'INVALID_RESULT_CLOSING_ACCOUNT' });
    }
    assert.deepEqual(await listPeriodBalances(pool, actor, { period }), before);

    const income = await readMonthlyIncomeStatement(pool, actor, { period });
    assert.deepEqual(income.currencies.map(row => [row.currency, row.revenueMinor, row.expenseMinor, row.resultMinor]),
      [['BRL', '21', '12', '9'], ['USD', '0', '5', '-5']]);
    const earlyIncome = await readMonthlyIncomeStatement(pool, actor, { period, asOf: '2026-06-01' });
    assert.deepEqual(earlyIncome, { ...income, asOf: '2026-06-01', currencies: [] });
    assert.deepEqual(await readMonthlyIncomeStatement(pool, actor, { period, asOf: '2026-06-02' }),
      { ...income, asOf: '2026-06-02' });
    const incomeCutoff = { from: '2026-05', to: period, asOf: '2026-06-01', currency: 'BRL', originBreakdown: '1' };
    const accumulatedAtCutoff = await readAccumulatedIncomeStatement(pool, actor, incomeCutoff);
    assert.equal(accumulatedAtCutoff.asOf, incomeCutoff.asOf);
    assert.deepEqual(accumulatedAtCutoff.months.at(-1), { period, currencies: [] });
    assert.equal(accumulatedAtCutoff.currencies[0].resultMinor, '9007199254740991');
    const comparisonAtCutoff = await compareMonthlyIncomeStatements(pool, actor, incomeCutoff);
    assert.equal(comparisonAtCutoff.asOf, incomeCutoff.asOf);
    assert.equal(comparisonAtCutoff.currencies[0].to.status, 'NO_MOVEMENTS');
    assert.equal(comparisonAtCutoff.currencies[0].resultChangeMinor, '-9007199254740991');
    await assert.rejects(readMonthlyIncomeStatement(null, actor, { period, asOf: '2026-02-30' }),
      { code: 'INVALID_INCOME_STATEMENT_CUTOFF' });
    assert.deepEqual(await readMonthlyIncomeStatement(pool, actor, { period, currency: 'USD' }),
      { schemaVersion: 1, period, currency: 'USD', currencies: [income.currencies[1]] });
    assert.deepEqual((await readMonthlyIncomeStatement(pool, { ...actor, branchId: 'mg' }, { period })).currencies, []);
    const may = await readMonthlyIncomeStatement(pool, actor, { period: '2026-05', currency: 'BRL' });
    assert.equal(may.currencies[0].status, 'INCOMPLETE');
    assert.deepEqual(may.currencies[0].unclassifiedAccounts, [{ account: 'LEGACY_OFFSET', debitMinor: '0', creditMinor: '6' }]);
    const withOrigins = await readMonthlyIncomeStatement(pool, actor, { period, originBreakdown: '1' });
    assert.equal(withOrigins.originBreakdown, '1');
    assert.deepEqual(withOrigins.currencies.map(({ origins, ...totals }) => totals), income.currencies);
    const origins = group => group.origins.map(row => [row.module, row.revenueMinor, row.expenseMinor, row.resultMinor]);
    assert.deepEqual(origins(withOrigins.currencies[0]), [['purchase', '0', '12', '-12'], ['sales', '21', '0', '21']]);
    assert.deepEqual(origins(withOrigins.currencies[1]), [['purchase', '0', '5', '-5']]);
    const legacyOrigins = await readMonthlyIncomeStatement(pool, actor,
      { period: '2026-05', currency: 'BRL', account: 'LEGACY_OFFSET', originBreakdown: '1' });
    assert.equal(legacyOrigins.currencies[0].origins[0].status, 'INCOMPLETE');
    assert.deepEqual(legacyOrigins.currencies[0].origins[0].unclassifiedAccounts, may.currencies[0].unclassifiedAccounts);
    await assert.rejects(readMonthlyIncomeStatement(null, actor, { period, originBreakdown: '0' }),
      { code: 'INVALID_INCOME_STATEMENT_ORIGIN_BREAKDOWN' });
    const accumulatedFilters = { from: '2026-05', to: period };
    const accumulated = await readAccumulatedIncomeStatement(pool, actor, accumulatedFilters);
    assert.deepEqual(accumulated.months, [
      { period: '2026-05', currencies: (await readMonthlyIncomeStatement(pool, actor, { period: '2026-05' })).currencies },
      { period, currencies: income.currencies },
    ]);
    assert.deepEqual(accumulated.currencies.map(row => [row.currency, row.status, row.revenueMinor, row.expenseMinor, row.resultMinor]), [
      ['BRL', 'INCOMPLETE', '9007199254741012', '12', '9007199254741000'],
      ['USD', 'CLASSIFIED', '0', '5', '-5'],
    ]);
    const accumulatedOrigins = await readAccumulatedIncomeStatement(pool, actor, { ...accumulatedFilters, originBreakdown: '1' });
    assert.equal(accumulatedOrigins.originBreakdown, '1');
    assert.deepEqual(accumulatedOrigins.months, accumulated.months);
    assert.deepEqual(accumulatedOrigins.currencies.map(({ origins: detail, ...totals }) => totals), accumulated.currencies);
    assert.deepEqual(origins(accumulatedOrigins.currencies[0]), [
      ['purchase', '0', '12', '-12'], ['sales', '9007199254741012', '0', '9007199254741012'],
    ]);
    assert.deepEqual(origins(accumulatedOrigins.currencies[1]), [['purchase', '0', '5', '-5']]);
    assert.equal(accumulatedOrigins.currencies[0].origins[0].status, 'INCOMPLETE');
    assert.deepEqual(accumulatedOrigins.currencies[0].origins[0].unclassifiedAccounts, may.currencies[0].unclassifiedAccounts);
    assert.deepEqual((await readAccumulatedIncomeStatement(pool, { ...actor, branchId: 'mg' },
      { ...accumulatedFilters, account: 'TEST_REVENUE', originBreakdown: '1' })).currencies, []);
    await assert.rejects(readAccumulatedIncomeStatement(null, actor, { ...accumulatedFilters, originBreakdown: '0' }),
      { code: 'INVALID_INCOME_STATEMENT_ORIGIN_BREAKDOWN' });
    const selectedAccumulated = await readAccumulatedIncomeStatement(pool, actor,
      { ...accumulatedFilters, from: '2026-04', currency: 'BRL', account: ' test_revenue ' });
    assert.equal(selectedAccumulated.account, 'TEST_REVENUE');
    assert.deepEqual(selectedAccumulated.months[0], { period: '2026-04', currencies: [] });
    assert.deepEqual(selectedAccumulated.currencies[0].accounts, [{ account: 'TEST_REVENUE', type: 'REVENUE',
      debitMinor: '0', creditMinor: '9007199254741012', amountMinor: '9007199254741012' }]);
    assert.equal(selectedAccumulated.currencies[0].status, 'CLASSIFIED');
    assert.deepEqual((await readAccumulatedIncomeStatement(pool, { ...actor, branchId: 'mg' },
      { ...accumulatedFilters, account: 'TEST_REVENUE' })).currencies, []);
    await assert.rejects(readAccumulatedIncomeStatement(null, actor, { from: period, to: '2026-05' }),
      { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
    await assert.rejects(readAccumulatedIncomeStatement(null, actor, { from: '2016-06', to: period }),
      { code: 'INVALID_INCOME_STATEMENT_RANGE' });
    await assert.rejects(readAccumulatedIncomeStatement(null, { ...actor, role: 'warehouse' }, accumulatedFilters),
      { code: 'ACCOUNTING_ACCESS_DENIED' });
    const revenueOnly = await readMonthlyIncomeStatement(pool, actor, { period, currency: 'BRL', account: ' test_revenue ' });
    assert.deepEqual(revenueOnly, { schemaVersion: 1, period, currency: 'BRL', account: 'TEST_REVENUE', currencies: [{
      currency: 'BRL', status: 'CLASSIFIED', revenueMinor: '21', expenseMinor: '0', resultMinor: '21', unclassifiedAccounts: [],
      accounts: [{ account: 'TEST_REVENUE', type: 'REVENUE', debitMinor: '0', creditMinor: '21', amountMinor: '21' }],
    }] });
    assert.deepEqual((await readMonthlyIncomeStatement(pool, actor, { period, account: 'TEST' })).currencies, []);
    assert.deepEqual((await readMonthlyIncomeStatement(pool, actor, { period, account: 'TEST_REVENUE', currency: 'USD' })).currencies, []);
    await assert.rejects(readMonthlyIncomeStatement(null, actor, { period, account: 'TEST%' }),
      { code: 'INVALID_INCOME_STATEMENT_ACCOUNT' });
    const comparison = await compareMonthlyIncomeStatements(pool, actor, { from: '2026-05', to: period, currency: 'BRL' });
    assert.deepEqual(comparison.currencies, [{
      currency: 'BRL',
      from: { status: 'INCOMPLETE', revenueMinor: '9007199254740991', expenseMinor: '0', resultMinor: '9007199254740991',
        unclassifiedAccounts: may.currencies[0].unclassifiedAccounts },
      to: { status: 'CLASSIFIED', revenueMinor: '21', expenseMinor: '12', resultMinor: '9', unclassifiedAccounts: [] },
      revenueChangeMinor: '-9007199254740970', expenseChangeMinor: '12', resultChangeMinor: '-9007199254740982',
      accounts: [
        { account: 'TEST_EXPENSE', type: 'EXPENSE', fromMinor: '0', toMinor: '12', changeMinor: '12' },
        { account: 'TEST_REVENUE', type: 'REVENUE', fromMinor: '9007199254740991', toMinor: '21', changeMinor: '-9007199254740970' },
      ],
    }]);
    const detailedComparison = await compareMonthlyIncomeStatements(pool, actor,
      { from: '2026-05', to: period, currency: 'BRL', originBreakdown: '1' });
    const { originBreakdown: comparisonDetail, currencies: [detailedCurrency] } = detailedComparison;
    const { origins: originChanges, ...currencyTotals } = detailedCurrency;
    assert.equal(comparisonDetail, '1');
    assert.deepEqual(currencyTotals, comparison.currencies[0]);
    assert.deepEqual(originChanges.map(row => [row.module, row.from.status, row.to.status, row.resultChangeMinor]), [
      ['purchase', 'INCOMPLETE', 'CLASSIFIED', '-12'],
      ['sales', 'CLASSIFIED', 'CLASSIFIED', '-9007199254740970'],
    ]);
    assert.deepEqual(originChanges[0].from.unclassifiedAccounts, may.currencies[0].unclassifiedAccounts);
    assert.equal(originChanges.reduce((sum, row) => sum + BigInt(row.resultChangeMinor), 0n).toString(), currencyTotals.resultChangeMinor);
    const unchangedOrigins = await compareMonthlyIncomeStatements(pool, actor,
      { from: period, to: period, currency: 'BRL', account: 'TEST_REVENUE', originBreakdown: '1' });
    assert.deepEqual(unchangedOrigins.currencies[0].origins.map(row => [row.module, row.from.resultMinor, row.resultChangeMinor]),
      [['sales', '21', '0']]);
    const originGap = await compareMonthlyIncomeStatements(pool, actor,
      { from: '2026-03', to: period, currency: 'USD', originBreakdown: '1' });
    assert.deepEqual(originGap.currencies[0].origins.map(row => [row.module, row.from.status, row.to.status, row.resultChangeMinor]),
      [['purchase', 'NO_MOVEMENTS', 'CLASSIFIED', '-5']]);
    assert.deepEqual((await compareMonthlyIncomeStatements(pool, { ...actor, branchId: 'mg' },
      { from: '2026-05', to: period, originBreakdown: '1' })).currencies, []);
    await assert.rejects(compareMonthlyIncomeStatements(null, actor, { from: '2026-05', to: period, originBreakdown: '0' }),
      { code: 'INVALID_INCOME_STATEMENT_ORIGIN_BREAKDOWN' });
    const gap = await compareMonthlyIncomeStatements(pool, actor, { from: '2026-03', to: period, currency: 'USD' });
    assert.equal(gap.currencies[0].from.status, 'NO_MOVEMENTS');
    assert.equal(gap.currencies[0].resultChangeMinor, '-5');
    const revenueChange = await compareMonthlyIncomeStatements(pool, actor, { from: '2026-05', to: period, account: 'test_revenue' });
    assert.equal(revenueChange.account, 'TEST_REVENUE');
    assert.equal(revenueChange.currencies[0].from.status, 'CLASSIFIED');
    assert.equal(revenueChange.currencies[0].resultChangeMinor, '-9007199254740970');
    assert.deepEqual(revenueChange.currencies[0].accounts, [comparison.currencies[0].accounts[1]]);
    const historicalAccount = await compareMonthlyIncomeStatements(pool, actor, { from: '2026-05', to: period, account: 'LEGACY_OFFSET' });
    assert.equal(historicalAccount.currencies[0].from.status, 'INCOMPLETE');
    assert.deepEqual(historicalAccount.currencies[0].from.unclassifiedAccounts, may.currencies[0].unclassifiedAccounts);
    assert.equal(historicalAccount.currencies[0].to.status, 'NO_MOVEMENTS');
    const unchanged = await compareMonthlyIncomeStatements(pool, actor, { from: period, to: period, currency: 'BRL' });
    assert.equal(unchanged.currencies[0].resultChangeMinor, '0');
    await assert.rejects(compareMonthlyIncomeStatements(null, actor, { from: period, to: '2026-05' }),
      { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
    assert.deepEqual((await compareMonthlyIncomeStatements(pool, { ...actor, branchId: 'mg' }, { from: '2026-05', to: period, currency: 'BRL' })).currencies, []);
    const position = await readPeriodFinancialPosition(pool, actor, { period });
    const [realPosition, dollarPosition] = position.currencies;
    assert.equal(realPosition.status, 'INCOMPLETE');
    assert.equal(realPosition.differenceMinor, '6');
    assert.deepEqual(realPosition.unclassifiedAccounts, [{ account: 'LEGACY_OFFSET', closingMinor: '-6' }]);
    assert.equal(realPosition.equityMinor, '0');
    assert.equal(realPosition.unclosedResultMinor, '9007199254741000');
    assert.equal(dollarPosition.status, 'BALANCED');
    assert.equal(dollarPosition.unclosedResultMinor, '-5');
    const positionComparison = await compareFinancialPositions(pool, actor, { from: '2026-03', to: period });
    assert.deepEqual(positionComparison.currencies.map(row => [row.currency, row.from.status, row.to.status, row.variation.unclosedResultMinor]),
      [['BRL', 'NO_BALANCE', 'INCOMPLETE', '9007199254741000'], ['USD', 'NO_BALANCE', 'BALANCED', '-5']]);
    assert.deepEqual(positionComparison.currencies[0].to.unclassifiedAccounts, realPosition.unclassifiedAccounts);
    assert.equal(positionComparison.currencies[0].unclassifiedAccountChanges, undefined);
    const detailedPosition = await compareFinancialPositions(pool, actor, { from: '2026-03', to: period, currency: 'BRL', detail: '1' });
    const [detailedReal] = detailedPosition.currencies;
    assert.deepEqual(detailedReal.accounts.find(row => row.account === 'TEST_REVENUE'), {
      account: 'TEST_REVENUE', type: 'REVENUE', active: true, fromMinor: '0', toMinor: '9007199254741012', changeMinor: '9007199254741012',
    });
    assert.ok(!detailedReal.accounts.some(row => row.account === 'LEGACY_OFFSET'));
    assert.equal(detailedReal.to.unclassifiedAccounts[0].account, 'LEGACY_OFFSET');
    assert.deepEqual(detailedReal.unclassifiedAccountChanges, [
      { account: 'LEGACY_OFFSET', fromMinor: '0', toMinor: '-6', changeMinor: '-6' },
    ]);
    const samePosition = await compareFinancialPositions(pool, actor, { from: period, to: period, detail: '1' });
    assert.deepEqual(samePosition.currencies.map(group => group.unclassifiedAccountChanges), [
      [{ account: 'LEGACY_OFFSET', fromMinor: '-6', toMinor: '-6', changeMinor: '0' }], [],
    ]);
    const legacyOnly = await compareFinancialPositions(pool, actor, {
      from: '2026-03', to: period, currency: 'BRL', detail: '1', account: ' legacy_offset ', changesOnly: '1',
    });
    assert.deepEqual(legacyOnly, { ...detailedPosition, account: 'LEGACY_OFFSET', changesOnly: '1',
      currencies: [{ ...detailedReal, accounts: [] }] });
    const sameChanges = await compareFinancialPositions(pool, actor, { from: period, to: period, detail: '1', changesOnly: '1' });
    assert.deepEqual(sameChanges, { ...samePosition, changesOnly: '1',
      currencies: samePosition.currencies.map(group => ({ ...group, accounts: [], unclassifiedAccountChanges: [] })) });
    await assert.rejects(compareFinancialPositions(null, actor, { from: period, to: period, account: 'LEGACY_OFFSET' }),
      { code: 'INVALID_FINANCIAL_POSITION_COMPARISON_ACCOUNT' });
    await assert.rejects(compareFinancialPositions(null, actor, { from: period, to: period, detail: '1', changesOnly: '0' }),
      { code: 'INVALID_FINANCIAL_POSITION_COMPARISON_CHANGES' });
    await assert.rejects(compareFinancialPositions(null, actor, { from: period, to: period, detail: 'other' }),
      { code: 'INVALID_FINANCIAL_POSITION_DETAIL' });
    assert.ok(Object.values((await compareFinancialPositions(pool, actor, { from: period, to: period, currency: 'BRL' }))
      .currencies[0].variation).every(value => value === '0'));
    await assert.rejects(compareFinancialPositions(null, actor, { from: period, to: '2026-05' }), { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
    assert.deepEqual(await readPeriodFinancialPosition(pool, actor, { period, currency: 'USD' }),
      { schemaVersion: 1, period, currency: 'USD', currencies: [dollarPosition] });
    assert.deepEqual((await readPeriodFinancialPosition(pool, { ...actor, branchId: 'mg' }, { period, currency: 'BRL' })).currencies, []);
    const series = await readFinancialPositionSeries(pool, actor, { from: '2026-03', to: '2026-07' });
    assert.deepEqual(series.months.map(row => row.period), ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07']);
    assert.deepEqual(series.months[0].currencies, []);
    assert.deepEqual(series.months[3].currencies, position.currencies.map(({ accounts, ...totals }) => totals));
    assert.deepEqual(series.months[4].currencies, series.months[3].currencies);
    const balancesFromEarlierMonths = await readFinancialPositionSeries(pool, actor, { from: '2026-07', to: '2026-07', currency: 'BRL' });
    assert.deepEqual(balancesFromEarlierMonths.months[0].currencies, [series.months[3].currencies[0]]);
    const accountSeriesFilters = { from: '2026-06', to: '2026-07', account: ' test_revenue ' };
    const accountSeries = await readFinancialPositionSeries(pool, actor, accountSeriesFilters);
    assert.equal(accountSeries.account, 'TEST_REVENUE');
    const positionCutoff = { currency: 'BRL', asOf: '2026-06-01' };
    const truncatedPosition = await readPeriodFinancialPosition(pool, actor, { period, ...positionCutoff });
    assert.equal(truncatedPosition.asOf, positionCutoff.asOf);
    assert.equal(truncatedPosition.currencies[0].unclosedResultMinor, '9007199254740991');
    const truncatedSeries = await readFinancialPositionSeries(pool, actor, {
      ...accountSeriesFilters, ...positionCutoff, originBreakdown: '1', openingBreakdown: '1',
    });
    assert.equal(truncatedSeries.asOf, positionCutoff.asOf);
    assert.deepEqual(truncatedSeries.months[0].currencies, truncatedPosition.currencies.map(({ accounts, ...group }) => group));
    assert.deepEqual(truncatedSeries.months.map(row => row.accountBalances[0].origins), [[], []]);
    assert.deepEqual(truncatedSeries.months.map(row => row.accountBalances[0].closingMinor), ['-9007199254740991', '-9007199254740991']);
    const truncatedComparison = await compareFinancialPositions(pool, actor, {
      from: '2026-05', to: period, ...positionCutoff, detail: '1', changesOnly: '1',
    });
    assert.equal(truncatedComparison.asOf, positionCutoff.asOf);
    assert.equal(truncatedComparison.currencies[0].variation.unclosedResultMinor, '0');
    assert.deepEqual(truncatedComparison.currencies[0].accounts, []);
    await assert.rejects(readPeriodFinancialPosition(null, actor, { period, asOf: '2026-02-30' }),
      { code: 'INVALID_FINANCIAL_POSITION_CUTOFF' });
    assert.equal(accountSeries.accountType, 'REVENUE');
    assert.equal(accountSeries.accountActive, true);
    assert.deepEqual(accountSeries.months.map(({ currencies }) => currencies), series.months.slice(-2).map(({ currencies }) => currencies));
    assert.deepEqual(accountSeries.months.map(({ accountBalances }) => accountBalances), [
      [{ currency: 'BRL', openingMinor: '-9007199254740991', movementMinor: '-21', closingMinor: '-9007199254741012' }],
      [{ currency: 'BRL', openingMinor: '-9007199254741012', movementMinor: '0', closingMinor: '-9007199254741012' }],
    ]);
    const historicalAccountSeries = await readFinancialPositionSeries(pool, actor,
      { ...accountSeriesFilters, account: 'LEGACY_OFFSET' });
    assert.equal(historicalAccountSeries.accountType, null);
    assert.deepEqual(historicalAccountSeries.months[0].accountBalances,
      [{ currency: 'BRL', openingMinor: '-6', movementMinor: '0', closingMinor: '-6' }]);
    const otherBranchAccountSeries = await readFinancialPositionSeries(pool, { ...actor, branchId: 'mg' }, accountSeriesFilters);
    assert.ok(otherBranchAccountSeries.months.every(row => row.accountBalances.length === 0));
    const otherCurrencyAccountSeries = await readFinancialPositionSeries(pool, actor, { ...accountSeriesFilters, currency: 'USD' });
    assert.ok(otherCurrencyAccountSeries.months.every(row => row.accountBalances.length === 0));
    await assert.rejects(readFinancialPositionSeries(null, actor, { ...accountSeriesFilters, account: 'TEST%' }),
      { code: 'INVALID_FINANCIAL_POSITION_ACCOUNT' });
    const otherBranchSeries = await readFinancialPositionSeries(pool, { ...actor, branchId: 'mg' }, { from: '2026-06', to: '2026-07', currency: 'BRL' });
    assert.ok(otherBranchSeries.months.every(row => row.currencies.length === 0));
    await assert.rejects(readFinancialPositionSeries(null, actor, { from: '2016-06', to: '2026-06' }),
      { code: 'INVALID_FINANCIAL_POSITION_SERIES_RANGE' });
    const closeEntry = { ...post('CLOSE-TEST', 'BRL', 21, '2026-06-30T12:00:00Z'), sourceType: 'result_closing',
      lines: [{ account: 'TEST_REVENUE', debitMinor: 21, creditMinor: 0 },
        { account: 'TEST_EQUITY', debitMinor: 0, creditMinor: 21 }] };
    const closingDocumentId = randomUUID();
    await withTransaction(pool, async client => {
      for (const migration of ['./135-result-closing-proposals.sql', './136-result-closing-postings.sql']) {
        await client.query(await readFile(new URL(migration, import.meta.url), 'utf8'));
      }
      await postJournalDelta(client, actor, { module: 'result_closing', documentId: closingDocumentId, entries: [closeEntry] });
    });
    assert.deepEqual(await readMonthlyIncomeStatement(pool, actor, { period }), income);
    assert.deepEqual(await readAccumulatedIncomeStatement(pool, actor, accumulatedFilters), accumulated);
    assert.deepEqual(await readAccumulatedIncomeStatement(pool, actor, { ...accumulatedFilters, originBreakdown: '1' }), accumulatedOrigins);
    assert.deepEqual(await compareMonthlyIncomeStatements(pool, actor, { from: '2026-05', to: period, currency: 'BRL' }), comparison);
    const [afterClosing] = (await readPeriodFinancialPosition(pool, actor, { period })).currencies;
    assert.equal(afterClosing.equityMinor, '21');
    assert.equal(afterClosing.unclosedResultMinor, String(BigInt(realPosition.unclosedResultMinor) - 21n));
    assert.equal(afterClosing.equityWithResultMinor, realPosition.equityWithResultMinor);
    assert.equal(afterClosing.differenceMinor, realPosition.differenceMinor);
    const equity = (id, currency, amount, occurredAt, account = 'TEST_EQUITY') => {
      const entry = post(id, currency, amount, occurredAt);
      entry.lines[1].account = account;
      return entry;
    };
    await withTransaction(pool, async client => {
      await postJournalDelta(client, actor, { module: 'opening_balance', documentId: randomUUID(), entries: [
        equity('OPEN-EQUITY', 'BRL', 7, '2026-06-01T12:00:00Z'),
      ] });
      await postJournalDelta(client, actor, { module: 'correction', documentId: randomUUID(), entries: [
        equity('EQUITY-PREVIOUS', 'BRL', Number.MAX_SAFE_INTEGER, '2026-05-01T12:00:00Z'),
        equity('EQUITY-CURRENT', 'BRL', 10, '2026-06-03T12:00:00Z', 'TEST_INACTIVE'),
        equity('EQUITY-USD', 'USD', 18, '2026-06-03T12:00:00Z'),
        equity('EQUITY-FUTURE', 'BRL', 99, '2026-07-03T12:00:00Z'),
      ] });
      await postJournalDelta(client, actor, { module: 'result_closing', documentId: closingDocumentId, entries: [{
        ...closeEntry, id: 'CLOSE-TEST-REV', reversalOf: closeEntry.id, sourceType: 'result_closing_reversal',
        lines: closeEntry.lines.map(line => ({ ...line, debitMinor: line.creditMinor, creditMinor: line.debitMinor })),
      }] });
    });
    const movements = await readEquityMovements(pool, actor, { period });
    const closingOrigins = await readFinancialPositionSeries(pool, actor, { ...accountSeriesFilters, originBreakdown: '1' });
    assert.deepEqual(closingOrigins.months[0].accountBalances, [
      { ...accountSeries.months[0].accountBalances[0], origins: [
        { module: 'result_closing', debitMinor: '21', creditMinor: '21', netMinor: '0' },
        { module: 'sales', debitMinor: '0', creditMinor: '21', netMinor: '-21' },
      ] },
    ]);
    const [brl, usd] = movements.currencies;
    const equitySeries = await readFinancialPositionSeries(pool, actor, {
      ...accountSeriesFilters, account: 'TEST_EQUITY', currency: 'BRL', openingBreakdown: '1',
    });
    assert.equal(equitySeries.openingBreakdown, '1');
    assert.deepEqual(equitySeries.months.map(({ accountBalances: [{ previousMinor, openingAdjustmentMinor,
      openingMinor, movementMinor, closingMinor }] }) => [
      previousMinor, openingAdjustmentMinor, openingMinor, movementMinor, closingMinor,
    ]), [
      ['-9007199254740991', '-7', '-9007199254740998', '0', '-9007199254740998'],
      ['-9007199254740998', '0', '-9007199254740998', '-99', '-9007199254741097'],
    ]);
    assert.deepEqual(brl.totals, { previousMinor: '9007199254740991', openingAdjustmentMinor: '7',
      resultTransferMinor: '21', resultReversalMinor: '-21', otherMovementsMinor: '10', closingMinor: '9007199254741008' });
    assert.deepEqual(brl.accounts.map(row => [row.account, row.active, row.closingMinor]),
      [['TEST_EQUITY', true, '9007199254740998'], ['TEST_INACTIVE', false, '10']]);
    assert.equal(usd.totals.closingMinor, '18');
    const equityAsOf = await readEquityMovements(pool, actor, { period, asOf: '2026-06-01' });
    assert.equal(equityAsOf.asOf, '2026-06-01');
    assert.deepEqual(equityAsOf.currencies.map(group => [group.currency, group.totals]), [[
      'BRL', { previousMinor: '9007199254740991', openingAdjustmentMinor: '7', resultTransferMinor: '0',
        resultReversalMinor: '0', otherMovementsMinor: '0', closingMinor: '9007199254740998' },
    ]]);
    const equityAfterClosing = await readEquityMovements(pool, actor, { period, asOf: '2026-06-30' });
    assert.deepEqual(equityAfterClosing.currencies, movements.currencies);
    await assert.rejects(readEquityMovements(null, actor, { period, asOf: '2026-02-30' }), { code: 'INVALID_EQUITY_MOVEMENT_CUTOFF' });
    assert.deepEqual((await readEquityMovements(pool, actor, { period, currency: 'USD' })).currencies, [usd]);
    const selectedEquity = await readEquityMovements(pool, actor, { period, currency: 'BRL', account: ' test_inactive ' });
    const [selectedCurrency] = selectedEquity.currencies;
    const { account: inactiveCode, active, ...inactiveAmounts } = brl.accounts[1];
    assert.equal(selectedEquity.account, inactiveCode);
    assert.equal(active, false);
    assert.deepEqual(selectedCurrency, { currency: 'BRL', totals: inactiveAmounts, accounts: [brl.accounts[1]] });
    assert.deepEqual((await readEquityMovements(pool, actor, { period, currency: 'USD', account: 'TEST_INACTIVE' })).currencies, []);
    assert.deepEqual((await readEquityMovements(pool, actor, { period, account: 'NO-EQUITY' })).currencies, []);
    await assert.rejects(readEquityMovements(null, actor, { period, account: 'TEST_%' }), { code: 'INVALID_EQUITY_MOVEMENT_ACCOUNT' });
    assert.deepEqual((await readEquityMovements(pool, { ...actor, branchId: 'mg' }, { period })).currencies, []);
    const [currentPosition] = (await readPeriodFinancialPosition(pool, actor, { period })).currencies;
    assert.equal(brl.totals.closingMinor, currentPosition.equityMinor);
    await assert.rejects(readEquityMovements(null, actor, { period, currency: 'brl' }), { code: 'INVALID_EQUITY_MOVEMENT_CURRENCY' });
    const withEquityOrigins = await readEquityMovements(pool, actor, { period, originBreakdown: '1' });
    assert.equal(withEquityOrigins.originBreakdown, '1');
    assert.deepEqual(withEquityOrigins.currencies, [
      { ...brl, origins: [{ module: 'correction', debitMinor: '0', creditMinor: '10', netMinor: '10' }] },
      { ...usd, origins: [{ module: 'correction', debitMinor: '0', creditMinor: '18', netMinor: '18' }] },
    ]);
    const historicalEquityOrigins = await readEquityMovements(pool, actor, { period, asOf: '2026-06-02', originBreakdown: '1' });
    assert.deepEqual(historicalEquityOrigins.currencies.map(group => [group.currency, group.origins]), [['BRL', []]]);
    const selectedEquityOrigins = await readEquityMovements(pool, actor, { period, currency: 'BRL', account: 'TEST_EQUITY', originBreakdown: '1' });
    assert.deepEqual(selectedEquityOrigins.currencies.map(group => group.origins), [[]]);
    await assert.rejects(readEquityMovements(null, actor, { period, originBreakdown: '0' }),
      { code: 'INVALID_EQUITY_MOVEMENT_ORIGIN_BREAKDOWN' });
    await assert.rejects(readMonthlyIncomeStatement(null, actor, { period, currency: 'brl' }), { code: 'INVALID_INCOME_STATEMENT_CURRENCY' });
  });
  await t.test('filtra originais e estornos por documento sem antecipar competências futuras', async () => {
    const documentId = randomUUID();
    const original = post('OUT', 'BRL', 10, '2026-08-02T12:00:00Z');
    const cancelled = post('CANCEL', 'BRL', 15, '2026-08-02T12:00:00Z');
    const reverse = (entry, id, at) => ({ ...entry, id, occurredAt: at, reversalOf: entry.id,
      lines: entry.lines.map(line => ({ ...line, debitMinor: line.creditMinor, creditMinor: line.debitMinor })) });
    await withTransaction(pool, client => postJournalDelta(client, actor, { module: 'purchase', documentId, entries: [
      original, cancelled, reverse(cancelled, 'CANCEL-REV', '2026-08-25T12:00:00Z'), reverse(original, 'OUT-REV', '2026-09-01T12:00:00Z'),
    ] }));
    const filters = { period: '2026-08', documentId, limit: 1 };
    const ids = async entryKind => (await listLedger(pool, actor, { ...filters, entryKind })).entries.map(entry => entry.sourceEntryId);
    assert.deepEqual(await ids('UNREVERSED'), ['OUT']);
    assert.deepEqual(await ids('REVERSED'), ['CANCEL']);
    assert.deepEqual(await ids('REVERSAL'), ['CANCEL-REV']);
    const cutoff = { ...filters, asOf: '2026-08-24', entryKind: 'UNREVERSED' };
    const firstAtCutoff = await listLedger(pool, actor, cutoff);
    assert.equal(firstAtCutoff.asOf, cutoff.asOf);
    assert.equal(firstAtCutoff.total, '2');
    assert.deepEqual(firstAtCutoff.entries.map(row => row.sourceEntryId), ['OUT']);
    const nextAtCutoff = { ...cutoff, cursor: firstAtCutoff.nextCursor };
    const historicalPage = await listLedger(pool, actor, nextAtCutoff);
    assert.deepEqual(historicalPage.entries.map(row => row.sourceEntryId), ['CANCEL']);
    assert.deepEqual(historicalPage.balances, firstAtCutoff.balances);
    assert.deepEqual(await exportLedger(pool, actor, nextAtCutoff), {
      schemaVersion: 1, ...historicalPage, filters: { module: null, sourceReference: null, ...nextAtCutoff },
    });
    assert.equal((await listLedger(pool, actor, { ...cutoff, entryKind: 'REVERSAL' })).total, '0');
    const onReversal = await listLedger(pool, actor, { ...cutoff, asOf: '2026-08-25', entryKind: 'REVERSED' });
    assert.deepEqual(onReversal.entries.map(row => row.sourceEntryId), ['CANCEL']);
    const [reversalAtCutoff] = (await listLedger(pool, actor, { ...cutoff, asOf: '2026-08-25', entryKind: 'REVERSAL' })).entries;
    await assert.rejects(listLedger(pool, actor, { ...cutoff, cursor: reversalAtCutoff.id }), { code: 'INVALID_ACCOUNTING_LEDGER_CURSOR' });
    await assert.rejects(listLedger(null, actor, { ...cutoff, asOf: '2026-02-30' }), { code: 'INVALID_ACCOUNTING_LEDGER_CUTOFF' });
    const datedSource = { ...filters, sourceEntryId: ' CANCEL ', occurredFrom: '2026-08-02', occurredTo: '2026-08-02' };
    const datedPage = await listLedger(pool, actor, datedSource);
    assert.deepEqual(datedPage.entries.map(row => row.sourceEntryId), ['CANCEL']);
    assert.equal(datedPage.total, '1');
    assert.equal(datedPage.entries[0].lines.length, cancelled.lines.length);
    assert.deepEqual(await exportLedger(pool, actor, datedSource), { schemaVersion: 1, ...datedPage,
      filters: { ...datedSource, sourceEntryId: 'CANCEL', module: null, sourceReference: null },
    });
    assert.deepEqual((await listLedger(pool, actor, { ...datedSource, sourceEntryId: 'cancel' })).entries, []);
    assert.deepEqual((await listLedger(pool, actor, { ...datedSource, occurredTo: '2026-08-01', occurredFrom: undefined })).entries, []);
    await assert.rejects(listLedger(null, actor, { ...datedSource, occurredTo: '2026-08-01' }),
      { code: 'INVALID_ACCOUNTING_LEDGER_OCCURRENCE_RANGE' });
    const nextMonth = await listLedger(pool, actor, { ...filters, period: '2026-09', entryKind: 'REVERSAL' });
    assert.deepEqual(nextMonth.entries.map(entry => entry.sourceEntryId), ['OUT-REV']);
    const scope = { ...filters, documentId: documentId.toUpperCase(), entryKind: 'REVERSED' };
    assert.deepEqual(await exportLedger(pool, actor, scope), { schemaVersion: 1, ...await listLedger(pool, actor, scope),
      filters: { ...scope, documentId, module: null, sourceReference: null } });
    assert.deepEqual((await listLedger(pool, { ...actor, branchId: 'mg' }, scope)).entries, []);
    await assert.rejects(listLedger(null, actor, { ...scope, documentId: 'invalido' }), { code: 'INVALID_ACCOUNTING_LEDGER_DOCUMENT' });
    await assert.rejects(listLedger(null, actor, { ...scope, entryKind: 'invalido' }), { code: 'INVALID_ACCOUNTING_LEDGER_ENTRY_KIND' });
    const amounts = { ...filters, currency: 'BRL', account: 'INVENTORY', minPostingMinor: '15', maxPostingMinor: '15' };
    const firstPage = await listLedger(pool, actor, amounts);
    assert.deepEqual(firstPage.entries.map(row => row.sourceEntryId), ['CANCEL']);
    assert.equal(firstPage.total, '2');
    assert.equal(firstPage.entries[0].lines.length, 2);
    const nextAmounts = { ...amounts, cursor: firstPage.nextCursor };
    const lastPage = await listLedger(pool, actor, nextAmounts);
    assert.deepEqual(lastPage.entries.map(row => row.sourceEntryId), ['CANCEL-REV']);
    assert.equal(lastPage.total, '2');
    assert.deepEqual(lastPage.balances, firstPage.balances);
    assert.deepEqual(await exportLedger(pool, actor, nextAmounts), { schemaVersion: 1, ...lastPage,
      filters: { ...nextAmounts, module: null, sourceReference: null } });
    const largePosting = { ...original, id: 'SPLIT-POSTING', lines: [
      ...post('SPLIT-A', 'BRL', Number.MAX_SAFE_INTEGER).lines,
      { account: 'OTHER', debitMinor: 2, creditMinor: 0 }, { account: 'OTHER_CLEARING', debitMinor: 0, creditMinor: 2 },
    ] };
    await withTransaction(pool, client => postJournalDelta(client, actor, { module: 'purchase', documentId, entries: [largePosting] }));
    const largeRange = { ...amounts, minPostingMinor: '9007199254740993', maxPostingMinor: '9007199254740993' };
    const largeResult = await listLedger(pool, actor, largeRange);
    assert.deepEqual(largeResult.entries.map(row => row.sourceEntryId), [largePosting.id]);
    assert.equal(largeResult.entries[0].lines.length, 4);
    assert.deepEqual((await listLedger(pool, actor, { ...largeRange, minPostingMinor: '9007199254740992', maxPostingMinor: '9007199254740992' })).entries, []);
    for (const invalid of [{ currency: undefined }, { minPostingMinor: ' 15' }, { minPostingMinor: '16' }]) {
      await assert.rejects(listLedger(null, actor, { ...amounts, ...invalid }), { code: 'INVALID_ACCOUNTING_LEDGER_POSTING_RANGE' });
    }
  });

  await t.test('separa fluxos de caixa, abertura e transferências internas com valores exatos', async () => {
    const cashEntry = (id, amount, date, debit = 'BANK', credit = 'RECEIPT_CLEARING') => ({
      ...post(id, 'JPY', amount, date),
      lines: [{ account: debit, debitMinor: amount, creditMinor: 0 },
        { account: credit, debitMinor: 0, creditMinor: amount }],
    });
    await withTransaction(pool, async client => {
      await client.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable, active)
        VALUES ('main', 'BANK_OLD', 'Conta bancária histórica', 'ASSET', true, false)`);
      await postJournalDelta(client, actor, { module: 'purchase', documentId: randomUUID(), entries: [
        cashEntry('prior', Number.MAX_SAFE_INTEGER, '2026-09-02T12:00:00Z'),
        cashEntry('prior-small', 2, '2026-09-03T12:00:00Z'),
        cashEntry('in', 11, '2026-10-02T12:00:00Z'),
        cashEntry('out', 5, '2026-10-02T12:00:00Z', 'RECEIPT_CLEARING', 'BANK'),
        cashEntry('transfer', 20, '2026-10-02T12:00:00Z', 'BANK_OLD', 'BANK'),
        cashEntry('future', 30, '2026-11-02T12:00:00Z'),
      ] });
      await postJournalDelta(client, actor, { module: 'opening_balance', documentId: randomUUID(),
        entries: [{ ...cashEntry('opening', 7, '2026-10-01T12:00:00Z'), sourceType: 'opening_balance' }] });
    });
    const filters = { period: '2026-10', accounts: 'bank, bank_old', currency: 'JPY' };
    assert.deepEqual(await readCashMovements(pool, actor, filters), {
      schemaVersion: 1, period: '2026-10', accounts: ['BANK', 'BANK_OLD'], currency: 'JPY', currencies: [{
        currency: 'JPY', totals: { previousMinor: '9007199254740993', openingAdjustmentMinor: '7',
          openingMinor: '9007199254741000', inflowMinor: '11', outflowMinor: '5', netMinor: '6',
          closingMinor: '9007199254741006', zeroNetEntryCount: '1' },
        origins: [{ module: 'purchase', inflowMinor: '11', outflowMinor: '5', netMinor: '6', zeroNetEntryCount: '1' }],
      }],
    });
    const bankOnly = await readCashMovements(pool, actor, { ...filters, accounts: 'BANK' });
    assert.equal(bankOnly.currencies[0].totals.outflowMinor, '25');
    assert.equal(bankOnly.currencies[0].totals.zeroNetEntryCount, '0');
    const cashDetail = await readCashMovements(pool, actor, { ...filters, accountBreakdown: '1' });
    assert.equal(cashDetail.accountBreakdown, '1');
    const { accountBalances, totals: cashTotals } = cashDetail.currencies[0];
    assert.deepEqual(accountBalances, [
      { account: 'BANK', previousMinor: '9007199254740993', openingAdjustmentMinor: '7', openingMinor: '9007199254741000',
        netMinor: '-14', closingMinor: '9007199254740986' },
      { account: 'BANK_OLD', previousMinor: '0', openingAdjustmentMinor: '0', openingMinor: '0', netMinor: '20', closingMinor: '20' },
    ]);
    for (const key of ['previousMinor', 'openingAdjustmentMinor', 'openingMinor', 'netMinor', 'closingMinor']) {
      assert.equal(String(accountBalances.reduce((total, balance) => total + BigInt(balance[key]), 0n)), cashTotals[key]);
    }
    const asOf = '2026-10-01';
    const beforeCashMovements = await readCashMovements(pool, actor, { ...filters, accountBreakdown: '1', asOf });
    assert.equal(beforeCashMovements.asOf, asOf);
    assert.equal(beforeCashMovements.currencies[0].totals.closingMinor, '9007199254741000');
    assert.equal(beforeCashMovements.currencies[0].accountBalances[0].closingMinor, '9007199254741000');
    assert.deepEqual(beforeCashMovements.currencies[0].origins, []);
    const beforeCashEntries = await listCashMovementEntries(pool, actor, { ...filters, asOf });
    assert.equal(beforeCashEntries.total, '1');
    assert.deepEqual(beforeCashEntries.entries.map(row => row.effect), ['OPENING']);
    const cashRangeCut = { accounts: filters.accounts, currency: filters.currency, from: '2026-09', to: '2026-10', accountBreakdown: '1', asOf };
    const seriesCut = await readCashMovementSeries(pool, actor, cashRangeCut);
    assert.equal(seriesCut.asOf, asOf);
    assert.equal(seriesCut.currencies[0].periods.at(-1).closingMinor, '9007199254741000');
    assert.equal(seriesCut.currencies[0].periods.at(-1).accountBalances[0].closingMinor, '9007199254741000');
    const comparedCut = await compareCashMovements(pool, actor, cashRangeCut);
    assert.equal(comparedCut.asOf, asOf);
    assert.equal(comparedCut.currencies[0].totals.to.closingMinor, '9007199254741000');
    await assert.rejects(readCashMovements(null, actor, { ...filters, asOf: '2026-02-30' }), { code: 'INVALID_CASH_MOVEMENT_CUTOFF' });
    assert.equal(cashTotals.zeroNetEntryCount, '1');
    assert.deepEqual((await readCashMovements(pool, { ...actor, branchId: 'mg' }, { ...filters, accountBreakdown: '1' })).currencies, []);
    await assert.rejects(readCashMovements(null, actor, { ...filters, accountBreakdown: '0' }), { code: 'INVALID_CASH_ACCOUNT_BREAKDOWN' });
    const first = await listCashMovementEntries(pool, actor, { ...filters, limit: '2' });
    assert.deepEqual(first.entries.map(({ sourceEntryId, effect, netMinor }) => [sourceEntryId, effect, netMinor]),
      [['opening', 'OPENING', '7'], ['in', 'INFLOW', '11']]);
    const second = await listCashMovementEntries(pool, actor, { ...filters, limit: '2', cursor: first.nextCursor });
    assert.equal(first.total, '4');
    assert.equal(second.total, first.total);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(second.entries.map(({ sourceEntryId, effect, debitMinor, creditMinor, netMinor }) =>
      [sourceEntryId, effect, debitMinor, creditMinor, netMinor]),
    [['out', 'OUTFLOW', '0', '5', '-5'], ['transfer', 'ZERO_NET', '20', '20', '0']]);
    const daySelection = { ...filters, occurredFrom: '2026-10-02', occurredTo: '2026-10-02', limit: 1 };
    const dayPage = await listCashMovementEntries(pool, actor, daySelection);
    assert.deepEqual(dayPage.entries, [first.entries[1]]);
    assert.equal(dayPage.total, '3');
    assert.equal(dayPage.occurredFrom, daySelection.occurredFrom);
    assert.equal(dayPage.occurredTo, daySelection.occurredTo);
    assert.deepEqual(dayPage.currencyTotals, [{ currency: 'JPY', count: '3', debitMinor: '31', creditMinor: '25', netMinor: '6' }]);
    const nextDayPage = await listCashMovementEntries(pool, actor, { ...daySelection, cursor: dayPage.nextCursor });
    assert.deepEqual(nextDayPage.entries, [second.entries[0]]);
    assert.deepEqual(nextDayPage.currencyTotals, dayPage.currencyTotals);
    assert.deepEqual((await listCashMovementEntries(pool, actor, { ...daySelection, asOf })).entries, []);
    const dayBefore = await listCashMovementEntries(pool, actor, { ...filters, occurredTo: asOf });
    assert.deepEqual(dayBefore.entries, beforeCashEntries.entries);
    const dayAfter = await listCashMovementEntries(pool, actor, { ...filters, occurredFrom: daySelection.occurredFrom });
    assert.deepEqual(dayAfter.entries, [first.entries[1], ...second.entries]);
    await assert.rejects(listCashMovementEntries(null, actor, { ...daySelection, occurredTo: '2026-10-01' }),
      { code: 'INVALID_CASH_MOVEMENT_OCCURRENCE_RANGE' });
    const amountFilters = { ...filters, minAbsoluteNetMinor: '5', maxAbsoluteNetMinor: '7', limit: '1' };
    const amountFirst = await listCashMovementEntries(pool, actor, amountFilters);
    const amountNext = await listCashMovementEntries(pool, actor, { ...amountFilters, cursor: amountFirst.nextCursor });
    assert.deepEqual(amountFirst.entries, [first.entries[0]]);
    assert.deepEqual(amountNext.entries, [second.entries[0]]);
    assert.deepEqual(amountFirst.currencyTotals, [{ currency: filters.currency, count: '2', debitMinor: '7', creditMinor: '5', netMinor: '2' }]);
    assert.deepEqual(amountNext.currencyTotals, amountFirst.currencyTotals);
    assert.equal(amountNext.total, '2');
    const transferOnly = await listCashMovementEntries(pool, actor, { ...filters, maxAbsoluteNetMinor: '0' });
    assert.deepEqual(transferOnly.entries, [second.entries[1]]);
    assert.deepEqual(transferOnly.currencyTotals, [{ currency: filters.currency, count: '1', debitMinor: '20', creditMinor: '20', netMinor: '0' }]);
    await assert.rejects(listCashMovementEntries(null, actor, { ...filters, minAbsoluteNetMinor: '9007199254740993',
      maxAbsoluteNetMinor: '9007199254740992' }), { code: 'INVALID_CASH_MOVEMENT_AMOUNT_RANGE' });
    await assert.rejects(listCashMovementEntries(null, actor, { ...filters, maxAbsoluteNetMinor: '1\n' }),
      { code: 'INVALID_CASH_MOVEMENT_AMOUNT_RANGE' });
    const zero = await listCashMovementEntries(pool, actor, { ...filters, effect: 'ZERO_NET', module: 'purchase' });
    assert.deepEqual(zero.entries, [second.entries[1]]);
    const breakdown = await listCashMovementEntries(pool, actor, { ...filters, accountBreakdown: '1', limit: '2', cursor: first.nextCursor });
    assert.equal(breakdown.total, second.total);
    assert.equal(breakdown.accountBreakdown, '1');
    assert.deepEqual(breakdown.entries, [
      { ...second.entries[0], accountMovements: [{ account: 'BANK', debitMinor: '0', creditMinor: '5', netMinor: '-5' }] },
      { ...second.entries[1], accountMovements: [
        { account: 'BANK', debitMinor: '0', creditMinor: '20', netMinor: '-20' },
        { account: 'BANK_OLD', debitMinor: '20', creditMinor: '0', netMinor: '20' },
      ] },
    ]);
    await assert.rejects(listCashMovementEntries(null, actor, { ...filters, accountBreakdown: '0' }),
      { code: 'INVALID_CASH_ACCOUNT_BREAKDOWN' });
    assert.deepEqual((await listCashMovementEntries(pool, { ...actor, branchId: 'mg' }, filters)).entries, []);
    await assert.rejects(listCashMovementEntries(pool, { ...actor, branchId: 'mg' }, { ...filters, cursor: first.nextCursor }),
      { code: 'INVALID_CASH_MOVEMENT_CURSOR' });
    await assert.rejects(listCashMovementEntries(null, actor, { ...filters, effect: 'ABR' }), { code: 'INVALID_CASH_MOVEMENT_EFFECT' });
    assert.deepEqual((await readCashMovements(pool, { ...actor, branchId: 'mg' }, filters)).currencies, []);
    await assert.rejects(readCashMovements(pool, actor, { ...filters, accounts: 'RECEIPT_CLEARING' }),
      { code: 'INVALID_ASSET_MOVEMENT_ACCOUNTS' });
    await assert.rejects(readCashMovements(null, { ...actor, role: 'warehouse' }, filters), { code: 'ACCOUNTING_ACCESS_DENIED' });
    const selection = { from: '2026-09', to: '2026-10', accounts: filters.accounts, currency: filters.currency };
    const comparison = await compareCashMovements(pool, actor, selection);
    assert.deepEqual(comparison.accounts, ['BANK', 'BANK_OLD']);
    const [cash] = comparison.currencies;
    assert.equal(cash.totals.from.closingMinor, cash.totals.to.previousMinor);
    assert.equal(cash.totals.variation.closingMinor, '13');
    assert.equal(cash.totals.variation.inflowMinor, '-9007199254740982');
    assert.deepEqual(cash.origins[0], { module: 'purchase',
      from: { inflowMinor: '9007199254740993', outflowMinor: '0', netMinor: '9007199254740993', zeroNetEntryCount: '0' },
      to: { inflowMinor: '11', outflowMinor: '5', netMinor: '6', zeroNetEntryCount: '1' },
      variation: { inflowMinor: '-9007199254740982', outflowMinor: '5', netMinor: '-9007199254740987', zeroNetEntryCount: '1' },
    });
    const comparedAccounts = await compareCashMovements(pool, actor, { ...selection, accountBreakdown: '1' });
    assert.equal(comparedAccounts.accountBreakdown, '1');
    const [{ accountBalances: balanceChanges, ...combined }] = comparedAccounts.currencies;
    assert.deepEqual(combined, cash);
    assert.deepEqual(balanceChanges.map(row => [row.account, row.from.closingMinor, row.to.closingMinor, row.variation.closingMinor]), [
      ['BANK', '9007199254740993', '9007199254740986', '-7'], ['BANK_OLD', '0', '20', '20'],
    ]);
    for (const [period, totals] of Object.entries(cash.totals)) {
      for (const key of Object.keys(balanceChanges[0][period])) {
        assert.equal(String(balanceChanges.reduce((sum, row) => sum + BigInt(row[period][key]), 0n)), totals[key]);
      }
    }
    await assert.rejects(compareCashMovements(null, actor, { ...selection, accountBreakdown: '0' }),
      { code: 'INVALID_CASH_ACCOUNT_BREAKDOWN' });
    const gap = await compareCashMovements(pool, actor, { ...selection, from: '2026-08' });
    assert.equal(gap.currencies[0].totals.from.closingMinor, '0');
    assert.equal(gap.currencies[0].origins[0].from.inflowMinor, '0');
    const same = await compareCashMovements(pool, actor, { ...selection, from: selection.to });
    assert.ok(Object.values(same.currencies[0].totals.variation).every(value => value === '0'));
    assert.deepEqual((await compareCashMovements(pool, { ...actor, branchId: 'mg' }, selection)).currencies, []);
    await assert.rejects(compareCashMovements(null, actor, { ...selection, from: '2026-11' }),
      { code: 'INVALID_ACCOUNTING_PERIOD_RANGE' });
    const seriesSelection = { ...selection, from: '2026-10', to: '2027-01' };
    const series = await readCashMovementSeries(pool, actor, seriesSelection);
    assert.deepEqual(series, { schemaVersion: 1, ...seriesSelection, accounts: ['BANK', 'BANK_OLD'], currencies: [{
      currency: 'JPY', periods: [
        { period: '2026-10', ...cash.totals.to },
        { period: '2026-11', previousMinor: '9007199254741006', openingAdjustmentMinor: '0', openingMinor: '9007199254741006',
          inflowMinor: '30', outflowMinor: '0', netMinor: '30', closingMinor: '9007199254741036', zeroNetEntryCount: '0' },
        ...['2026-12', '2027-01'].map(period => ({ period, previousMinor: '9007199254741036',
          openingAdjustmentMinor: '0', openingMinor: '9007199254741036', inflowMinor: '0', outflowMinor: '0', netMinor: '0',
          closingMinor: '9007199254741036', zeroNetEntryCount: '0' })),
      ],
    }] });
    assert.deepEqual((await readCashMovementSeries(pool, { ...actor, branchId: 'mg' }, seriesSelection)).currencies, []);
    assert.deepEqual((await readCashMovementSeries(pool, actor, { ...seriesSelection, currency: 'CHF' })).currencies, []);
    const detailedSeries = await readCashMovementSeries(pool, actor, { ...seriesSelection, accountBreakdown: '1' });
    assert.equal(detailedSeries.accountBreakdown, '1');
    const [detail] = detailedSeries.currencies;
    assert.deepEqual(detail.periods.map(({ accountBalances, ...period }) => period), series.currencies[0].periods);
    assert.deepEqual(detail.periods[0].accountBalances, balanceChanges.map(row => ({ account: row.account, ...row.to })));
    for (const { accountBalances, ...period } of detail.periods) {
      for (const field of ['previousMinor', 'openingAdjustmentMinor', 'openingMinor', 'netMinor', 'closingMinor']) {
        assert.equal(String(accountBalances.reduce((sum, account) => sum + BigInt(account[field]), 0n)), period[field]);
      }
    }
    const [november, december, january] = detail.periods.slice(1);
    assert.deepEqual(january.accountBalances, december.accountBalances);
    assert.deepEqual(december.accountBalances.map(row => row.previousMinor), november.accountBalances.map(row => row.closingMinor));
    assert.ok(january.accountBalances.every(row => row.netMinor === '0' && row.openingAdjustmentMinor === '0'));
    assert.deepEqual((await readCashMovementSeries(pool, { ...actor, branchId: 'mg' }, {
      ...seriesSelection, accountBreakdown: '1',
    })).currencies, []);
    await assert.rejects(readCashMovementSeries(null, actor, { ...seriesSelection, accountBreakdown: '0' }),
      { code: 'INVALID_CASH_ACCOUNT_BREAKDOWN' });
    await assert.rejects(readCashMovementSeries(null, actor, { ...seriesSelection, from: '2017-01' }),
      { code: 'INVALID_CASH_MOVEMENT_SERIES_RANGE' });
  });
});
