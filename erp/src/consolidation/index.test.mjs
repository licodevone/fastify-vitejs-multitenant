import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createAccount } from '../accounting/chart.mjs';
import { changePeriod, postJournalDelta } from '../accounting/index.mjs';
import {
  exportConsolidatedTrialBalance, exportEliminationLines, getConsolidatedTrialBalance, listConsolidationGroups, listEliminationLines, previewElimination,
  readConsolidationBranchIssues, readConsolidationBranchReview, readConsolidationMappingGaps,
} from './index.mjs';
import {
  compareIntercompanyReconciliation, createIntercompanyReconciliation, exportIntercompanyReconciliation, exportIntercompanyReconciliationRegistry,
  listIntercompanyReconciliations, reviewIntercompanyReconciliation,
} from './reconciliation.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const controller = { id: 'horizonte-sp-group_controller', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'group_controller' };
const reviewer = { ...controller, id: 'horizonte-sp-group_reviewer', role: 'group_reviewer' };
const april = { groupId: 'grupo-piloto', period: '2026-04' };

test('exige papel de grupo e parâmetros válidos antes de consultar o razão', async () => {
  await assert.rejects(listConsolidationGroups(null, { ...controller, role: 'controller' }), { code: 'CONSOLIDATION_ACCESS_DENIED' });
  await assert.rejects(getConsolidatedTrialBalance(null, controller, { ...april, period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(getConsolidatedTrialBalance(null, controller, { ...april, balances: '0' }), { code: 'INVALID_CONSOLIDATION_BALANCE_FILTER' });
  for (const filters of [{ currency: 'BRL\n' }, { currency: 'brl' }, { amountMinor: '1.5' },
    { amountMinor: '0' }, { amountMinor: '9223372036854775808' }]) {
    await assert.rejects(listEliminationLines(null, controller, { ...april, ...filters }), { code: 'INVALID_ELIMINATION_FILTERS' });
  }
  for (const filters of [{ anchorEntryId: '1' }, { anchorLineNumber: '1' },
    { anchorEntryId: '9223372036854775808', anchorLineNumber: '1' },
    { anchorEntryId: '1', anchorLineNumber: '2147483648' }, { anchorEntryId: '1', anchorLineNumber: '0' }]) {
    await assert.rejects(listEliminationLines(null, controller, { ...april, ...filters }), { code: 'INVALID_ELIMINATION_ANCHOR' });
  }
  await assert.rejects(previewElimination(null, controller, { ...april, lines: [
    { entryId: '9223372036854775808', lineNumber: 1 }, { entryId: '1', lineNumber: 1 },
  ] }), { code: 'INVALID_ELIMINATION_SELECTION' });
  await assert.rejects(readConsolidationMappingGaps(null, controller, { ...april, companyId: 'vertice', currency: 'brl' }),
    { code: 'INVALID_CONSOLIDATION_MAPPING_FILTERS' });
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
    for (const path of [
      '../accounting/004-accounting.sql', '../accounting/009-chart-of-accounts.sql', './019-consolidation-groups.sql',
      '../accounting-opening/033-accounting-opening.sql', './066-intercompany-reconciliation.sql',
    ]) {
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
  assert.deepEqual(view.mappingCoverage, [
    { companyId: 'horizonte', currency: 'BRL', mappedRows: 2, unmappedRows: 1,
      unmappedDebitMinor: '3', unmappedCreditMinor: '0', unmappedNetMinor: '3' },
    { companyId: 'vertice', currency: 'BRL', mappedRows: 2, unmappedRows: 1,
      unmappedDebitMinor: '2', unmappedCreditMinor: '0', unmappedNetMinor: '2' },
    { companyId: 'vertice', currency: 'USD', mappedRows: 2, unmappedRows: 0,
      unmappedDebitMinor: '0', unmappedCreditMinor: '0', unmappedNetMinor: '0' },
  ]);
  assert.equal(view.position, undefined);
  const discardBalanceEntries = new Error('Descartar lançamentos sintéticos de saldo');
  await assert.rejects(transaction(db, async client => {
    for (const [module, currency, account, amount, occurredAt] of [
      ['purchase', 'BRL', 'INVENTORY', max, '2026-03-02T12:00:00Z'],
      ['purchase', 'USD', localAccount.code, 7, '2026-03-03T12:00:00Z'],
      ['opening_balance', 'BRL', 'INVENTORY', 45, '2026-04-02T12:00:00Z'],
    ]) {
      await postJournalDelta(client, controller, { module, documentId: randomUUID(), entries: [{
        id: 'J-1', sourceType: module === 'purchase' ? 'receipt' : 'opening_balance', sourceId: 'TESTE', currency, occurredAt,
        lines: [{ account, debitMinor: amount, creditMinor: 0 }, { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: amount }],
      }] });
    }
    const selection = { ...april, balances: '1' };
    const positioned = await getConsolidatedTrialBalance(client, reviewer, selection);
    assert.deepEqual(getBalance(positioned.position.totals, 'INVENTORY', 'BRL'), {
      account: 'INVENTORY', currency: 'BRL', previousMinor: '9007199254740991', openingAdjustmentMinor: '45',
      openingMinor: '9007199254741036', movementMinor: '27021597764222973', closingMinor: '36028797018964009',
    });
    assert.equal(getBalance(positioned.position.totals, 'INVENTORY', 'USD').closingMinor, '11');
    assert.deepEqual(getBalance(positioned.position.accounts, localAccount.code, 'USD'), {
      account: localAccount.code, companyId: 'horizonte', groupAccount: null, currency: 'USD', previousMinor: '7',
      openingAdjustmentMinor: '0', openingMinor: '7', movementMinor: '0', closingMinor: '7',
    });
    assert.deepEqual(positioned.position.unmapped.find(row => row.currency === 'USD'), {
      companyId: 'horizonte', currency: 'USD', previousMinor: '7', openingAdjustmentMinor: '0', openingMinor: '7', movementMinor: '0', closingMinor: '7',
    });
    const exportedPosition = await exportConsolidatedTrialBalance(client, reviewer, selection);
    assert.equal(exportedPosition.schemaVersion, 1);
    const historicalSelection = { ...selection, asOf: '2026-04-02' };
    const historical = await getConsolidatedTrialBalance(client, reviewer, historicalSelection);
    assert.deepEqual(historical.basis, { accountMapping: 'CURRENT', periodStatus: 'CURRENT' });
    assert.equal(historical.asOf, '2026-04-02');
    assert.equal(getBalance(historical.totals, 'INVENTORY', 'BRL').debitMinor, '45');
    assert.equal(historical.unmappedBalanceRows, 0);
    assert.deepEqual(getBalance(historical.position.totals, 'INVENTORY', 'BRL'), {
      account: 'INVENTORY', currency: 'BRL', previousMinor: '9007199254740991', openingAdjustmentMinor: '45',
      openingMinor: '9007199254741036', movementMinor: '0', closingMinor: '9007199254741036',
    });
    const beforeOpening = await getConsolidatedTrialBalance(client, reviewer, { ...selection, asOf: '2026-04-01' });
    assert.deepEqual(beforeOpening.totals, []);
    assert.equal(getBalance(beforeOpening.position.totals, 'INVENTORY', 'BRL').closingMinor, '9007199254740991');
    assert.deepEqual((await exportConsolidatedTrialBalance(client, reviewer, historicalSelection)).position, historical.position);
    await assert.rejects(getConsolidatedTrialBalance(null, reviewer, { ...selection, asOf: '2026-02-30' }),
      { code: 'INVALID_CONSOLIDATION_BALANCE_CUTOFF' });
    assert.deepEqual(exportedPosition.position, positioned.position);
    await assert.rejects(getConsolidatedTrialBalance(client, { ...reviewer, branchId: 'horizonte-mg' }, selection),
      { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
    throw discardBalanceEntries;
  }), error => error === discardBalanceEntries);
  const branchReview = await readConsolidationBranchReview(db, reviewer, april);
  assert.deepEqual(branchReview.companies, [
    { companyId: 'horizonte', name: 'Horizonte', periodStatus: 'OPEN', branches: [
      { branchId: 'horizonte-mg', name: 'Minas Gerais', entryCount: '1', lineCount: '2', entriesWithoutLines: '0', invalidEntries: '0', unmappedLines: '0' },
      { branchId: 'horizonte-sp', name: 'São Paulo', entryCount: '2', lineCount: '4', entriesWithoutLines: '0', invalidEntries: '0', unmappedLines: '1' },
    ] },
    { companyId: 'vertice', name: 'Vértice', periodStatus: 'CLOSED', branches: [
      { branchId: 'vertice-pr', name: 'Paraná', entryCount: '3', lineCount: '6', entriesWithoutLines: '0', invalidEntries: '0', unmappedLines: '1' },
    ] },
  ]);
  await assert.rejects(readConsolidationBranchReview(db, { ...controller, branchId: 'horizonte-mg' }, april),
    { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
  const branchSelection = { ...april, companyId: 'horizonte', branchId: 'horizonte-sp' };
  await assert.rejects(readConsolidationBranchIssues(db, { ...controller, branchId: 'horizonte-mg' }, branchSelection),
    { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
  await assert.rejects(readConsolidationBranchIssues(db, controller, { ...branchSelection, companyId: 'outside', branchId: 'outside-sp' }),
    { code: 'CONSOLIDATION_BRANCH_NOT_FOUND' });
  await assert.rejects(readConsolidationBranchIssues(db, controller, { ...branchSelection, afterEntry: '9223372036854775808' }),
    { code: 'INVALID_CONSOLIDATION_BRANCH_ISSUE_FILTERS' });
  const rollbackReview = new Error('Descartar lançamentos sintéticos da conferência');
  await assert.rejects(transaction(db, async client => {
    const { rows } = await client.query(`INSERT INTO erp_ledger_entry
      (company_id, branch_id, period, module, document_id, source_entry_id, source_type, source_reference, currency, occurred_at)
      SELECT 'horizonte', 'horizonte-sp', date '2026-04-01', 'purchase', gen_random_uuid(),
        source, 'receipt', 'sintetico', 'BRL', CASE WHEN source = 'SEM-PARTIDA'
          THEN timestamptz '2026-04-01T23:59:59.999999Z' ELSE timestamptz '2026-04-02T00:00:00Z' END
      FROM unnest(ARRAY['SEM-PARTIDA','INCONSISTENTE']) AS source RETURNING id, source_entry_id`);
    const inconsistent = rows.find(row => row.source_entry_id === 'INCONSISTENTE');
    await client.query("INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor) VALUES ($1,1,'INVENTORY',1,0)", [inconsistent.id]);
    const evidence = await readConsolidationBranchReview(client, controller, april);
    assert.deepEqual(evidence.companies[0].branches[1], {
      branchId: 'horizonte-sp', name: 'São Paulo', entryCount: '4', lineCount: '5', entriesWithoutLines: '1',
      invalidEntries: '1', unmappedLines: '1',
    });
    const issues = await readConsolidationBranchIssues(client, reviewer, branchSelection);
    assert.equal(issues.filteredCount, '3');
    assert.deepEqual(issues.entries.map(row => row.issues), [['UNMAPPED_LINES'], ['MISSING_LINES'], ['INVALID_LINES']]);
    const cutoffFilters = { ...april, asOf: '2026-04-01' };
    const beforeMidnight = await readConsolidationBranchReview(client, reviewer, cutoffFilters);
    assert.equal(beforeMidnight.asOf, cutoffFilters.asOf);
    assert.equal(beforeMidnight.companies[0].branches[1].entriesWithoutLines, '1');
    assert.equal(beforeMidnight.companies[0].branches[1].invalidEntries, '0');
    const afterMidnight = await readConsolidationBranchReview(client, reviewer, { ...april, asOf: '2026-04-02' });
    assert.equal(afterMidnight.companies[0].branches[1].invalidEntries, '1');
    const cutoffIssues = await readConsolidationBranchIssues(client, reviewer, { ...branchSelection, asOf: cutoffFilters.asOf });
    assert.equal(cutoffIssues.filters.asOf, cutoffFilters.asOf);
    assert.ok(cutoffIssues.entries.some(row => row.issues.includes('MISSING_LINES')));
    assert.ok(cutoffIssues.entries.every(row => row.entryId !== String(inconsistent.id)));
    await assert.rejects(readConsolidationBranchReview(client, reviewer, { ...april, asOf: '2026-02-30' }),
      { code: 'INVALID_CONSOLIDATION_BRANCH_CUTOFF' });
    const invalid = await readConsolidationBranchIssues(client, reviewer, { ...branchSelection, issue: 'INVALID_LINES' });
    assert.equal(invalid.entries[0].entryId, String(inconsistent.id));
    assert.equal(invalid.entries[0].debitMinor, '1');
    assert.equal(invalid.filteredCount, '1');
    const selection = { issue: 'INVALID_LINES', module: 'purchase', currency: 'BRL', account: 'INVENTORY' };
    const scoped = await readConsolidationBranchIssues(client, reviewer, { ...branchSelection, ...selection });
    assert.deepEqual(scoped.filters, { ...selection, afterEntry: null });
    assert.deepEqual(scoped.entries, invalid.entries);
    for (const mismatch of [{ module: 'sales' }, { currency: 'USD' }, { account: 'UNKNOWN' }]) {
      const empty = await readConsolidationBranchIssues(client, reviewer, { ...branchSelection, ...selection, ...mismatch });
      assert.equal(empty.filteredCount, '0');
      assert.deepEqual(empty.entries, []);
    }
    const after = await readConsolidationBranchIssues(client, reviewer, { ...branchSelection, ...selection, afterEntry: String(inconsistent.id) });
    assert.equal(after.filteredCount, '1');
    assert.deepEqual(after.entries, []);
    await client.query(`INSERT INTO erp_ledger_entry
      (company_id, branch_id, period, module, document_id, source_entry_id, source_type, source_reference, currency, occurred_at)
      SELECT 'horizonte', 'horizonte-sp', date '2026-04-01', 'purchase', gen_random_uuid(), position::text,
        'receipt', 'sintetico', 'BRL', '2026-04-02T12:00:00Z' FROM generate_series(1, 100) position`);
    const missingSelection = { ...branchSelection, issue: 'MISSING_LINES' };
    const head = await readConsolidationBranchIssues(client, reviewer, missingSelection);
    const tail = await readConsolidationBranchIssues(client, reviewer, { ...missingSelection, afterEntry: head.nextAfterEntry });
    assert.equal(head.filteredCount, '101');
    assert.equal(head.entries.length, 100);
    assert.equal(head.nextAfterEntry, head.entries.at(-1).entryId);
    assert.equal(tail.filteredCount, head.filteredCount);
    assert.equal(tail.entries.length, 1);
    assert.equal(tail.nextAfterEntry, null);
    assert.ok(BigInt(tail.entries[0].entryId) > BigInt(head.nextAfterEntry));
    throw rollbackReview;
  }), error => error === rollbackReview);
  const snapshot = await exportConsolidatedTrialBalance(db, controller, april);
  assert.equal(snapshot.updatedAt instanceof Date, true);
  assert.deepEqual({ ...snapshot, updatedAt: view.updatedAt }, { schemaVersion: 1, ...view });
  await assert.rejects(exportConsolidatedTrialBalance(db, { ...controller, id: 'outra-pessoa' }, april),
    { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
  await db.query("UPDATE erp_consolidation_member SET after_last_period = '2026-05-01' WHERE company_id = 'vertice'");
  const may = await getConsolidatedTrialBalance(db, controller, { ...april, period: '2026-05' });
  assert.deepEqual(may.entities.map(row => row.companyId), ['horizonte']);
  assert.equal(may.entities[0].periodStatus, 'UNREGISTERED');
  assert.deepEqual(may.totals, []);
  assert.deepEqual(may.mappingCoverage, []);
  const mayReview = await readConsolidationBranchReview(db, controller, { ...april, period: '2026-05' });
  assert.deepEqual(mayReview.companies.map(row => row.companyId), ['horizonte']);
  assert.equal(mayReview.companies[0].periodStatus, 'UNREGISTERED');
  assert.deepEqual(mayReview.companies[0].branches.map(row => row.entryCount), ['0', '0']);
  const marchPosting = { account: localAccount.code, occurredAt: '2026-03-20T10:00:00Z' };
  await book(controller, max, marchPosting);
  await book({ ...controller, branchId: 'horizonte-mg' }, max, marchPosting);
  const march = await getConsolidatedTrialBalance(db, controller, { ...april, period: '2026-03' });
  assert.deepEqual(march.mappingCoverage, [{ companyId: 'horizonte', currency: 'BRL', mappedRows: 1, unmappedRows: 1,
    unmappedDebitMinor: '18014398509481982', unmappedCreditMinor: '0', unmappedNetMinor: '18014398509481982' }]);
  await t.test('localiza contas sem equivalência com total exato e detalhe por filial', async () => {
    const selection = { ...april, period: '2026-03', companyId: 'horizonte', currency: 'BRL' };
    const details = await readConsolidationMappingGaps(db, controller, selection);
    assert.deepEqual(details, { schemaVersion: 1, group: { id: april.groupId, name: 'Grupo piloto' },
      company: { id: 'horizonte', name: 'Horizonte' }, period: selection.period, currency: 'BRL', afterAccount: null, nextAfterAccount: null,
      totals: { accountCount: '1', lineCount: '2', debitMinor: '18014398509481982', creditMinor: '0', netMinor: '18014398509481982' },
      accounts: [{ account: localAccount.code, name: localAccount.name, type: 'ASSET', active: true, postable: true, lineCount: '2',
        debitMinor: '18014398509481982', creditMinor: '0', netMinor: '18014398509481982',
        branches: [{ branchId: 'horizonte-mg', name: 'Minas Gerais', lineCount: '1', debitMinor: String(max), creditMinor: '0', netMinor: String(max) },
          { branchId: 'horizonte-sp', name: 'São Paulo', lineCount: '1', debitMinor: String(max), creditMinor: '0', netMinor: String(max) }],
      }],
    });
    const empty = await readConsolidationMappingGaps(db, controller, { ...selection, currency: 'USD' });
    assert.deepEqual(empty.totals, { accountCount: '0', lineCount: '0', debitMinor: '0', creditMinor: '0', netMinor: '0' });
    assert.deepEqual(empty.accounts, []);
    const branchSelection = { ...selection, branchId: 'horizonte-mg', account: localAccount.code.toLowerCase() };
    const branchDetails = await readConsolidationMappingGaps(db, controller, branchSelection);
    assert.deepEqual(branchDetails.filters, { branchId: branchSelection.branchId, account: branchSelection.account });
    assert.deepEqual(branchDetails.totals, { accountCount: '1', lineCount: '1', debitMinor: String(max), creditMinor: '0', netMinor: String(max) });
    assert.deepEqual(branchDetails.accounts[0].branches, [details.accounts[0].branches[0]]);
    const historical = await readConsolidationMappingGaps(db, controller, { ...branchSelection, asOf: '2026-03-20' });
    assert.deepEqual(historical, { ...branchDetails, filters: { ...branchDetails.filters, asOf: '2026-03-20' },
      accountBasis: 'CURRENT_CHART_AND_MAPPING' });
    const earlier = await readConsolidationMappingGaps(db, controller, { ...branchSelection, asOf: '2026-03-19' });
    assert.deepEqual(earlier.totals, empty.totals);
    assert.deepEqual(earlier.accounts, []);
    await assert.rejects(readConsolidationMappingGaps(null, controller, { ...branchSelection, asOf: '2026-02-30' }),
      { code: 'INVALID_CONSOLIDATION_MAPPING_CUTOFF' });
    for (const filters of [{ ...branchSelection, account: '%' }, { ...branchSelection, branchId: 'sem-filial' }]) {
      const missing = await readConsolidationMappingGaps(db, controller, filters);
      assert.deepEqual(missing.accounts, []);
      assert.deepEqual(missing.totals, empty.totals);
    }
    await assert.rejects(readConsolidationMappingGaps(null, controller, { ...selection, account: '\0' }),
      { code: 'INVALID_CONSOLIDATION_MAPPING_FILTERS' });
    await assert.rejects(readConsolidationMappingGaps(db, { ...controller, branchId: 'horizonte-mg' }, selection),
      { code: 'CONSOLIDATION_MEMBER_NOT_FOUND' });
    await assert.rejects(readConsolidationMappingGaps(db, controller, { ...selection, companyId: 'outside' }),
      { code: 'CONSOLIDATION_MEMBER_NOT_FOUND' });
    await assert.rejects(readConsolidationMappingGaps(db, controller, { ...selection, companyId: 'vertice', period: '2026-05' }),
      { code: 'CONSOLIDATION_MEMBER_NOT_FOUND' });
    await transaction(db, client => postJournalDelta(client, controller, { module: 'purchase', documentId: randomUUID(),
      entries: Array.from({ length: 51 }, (_, index) => ({ id: `J-${index}`, sourceType: 'receipt', sourceId: 'ref',
        occurredAt: '2026-07-15T12:00:00Z', currency: 'BRL', lines: [
          { account: `SEM-PLANO-${String(index + 1).padStart(2, '0')}`, debitMinor: 1, creditMinor: 0 },
          { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 1 },
        ],
      })),
    }));
    const july = { ...selection, period: '2026-07', branchId: 'horizonte-sp', account: 'sem-plano' };
    const first = await readConsolidationMappingGaps(db, controller, july);
    assert.equal(first.accounts.length, 50);
    assert.equal(first.nextAfterAccount, 'SEM-PLANO-50');
    const second = await readConsolidationMappingGaps(db, controller, { ...july, afterAccount: first.nextAfterAccount });
    assert.deepEqual(second.accounts.map(row => [row.account, row.type]), [['SEM-PLANO-51', null]]);
    assert.deepEqual(second.totals, first.totals);
    assert.deepEqual(second.filters, first.filters);
    assert.equal(second.totals.accountCount, '51');
    assert.equal(second.nextAfterAccount, null);
  });
  await t.test('prévia usa linhas mapeadas, escopo, valores exatos e lançamentos ainda vigentes', async previewTest => {
    const reversible = { id: 'original', sourceType: 'receipt', sourceId: 'estornado', currency: 'BRL', occurredAt: '2026-04-28T12:00:00.000Z',
      lines: [{ account: 'INVENTORY', debitMinor: 800, creditMinor: 0 }, { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 800 }] };
    await transaction(db, client => postJournalDelta(client, controller, { module: 'purchase', documentId: randomUUID(), entries: [reversible, {
      ...reversible, id: 'reversal', reversalOf: reversible.id,
      lines: reversible.lines.map(line => ({ account: line.account, debitMinor: line.creditMinor, creditMinor: line.debitMinor })),
    }] }));
    const before = await db.query('SELECT count(*) FROM erp_ledger_entry');
    const registry = await listEliminationLines(db, controller, april);
    const { lines } = registry;
    assert.deepEqual(await exportEliminationLines(db, controller, april), { schemaVersion: 1, ...registry });
    await assert.rejects(exportEliminationLines(db, { ...controller, branchId: 'horizonte-mg' }, april),
      { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
    assert.ok(lines.every(row => row.companyId !== 'outside' && row.account !== localAccount.code && row.sourceReference !== 'estornado'));
    const lhs = lines.find(row => row.companyId === 'horizonte' && row.debitMinor === String(max));
    const rhs = lines.find(row => row.companyId === 'vertice' && row.creditMinor === String(max));
    const key = ({ entryId, lineNumber }) => ({ entryId, lineNumber });
    await previewTest.test('busca contrapartidas elegíveis fora das primeiras cem linhas', async () => {
      const anchorFilters = { ...april, anchorEntryId: lhs.entryId, anchorLineNumber: String(lhs.lineNumber) };
      const rollback = new Error('Descartar os lançamentos sintéticos do teste');
      await assert.rejects(transaction(db, async client => {
        await postJournalDelta(client, controller, { module: 'purchase', documentId: randomUUID(),
          entries: Array.from({ length: 51 }, (_, index) => ({ ...reversible, id: `partida-${index}`, sourceId: 'mais recente',
            lines: reversible.lines.map(line => ({ ...line, debitMinor: line.debitMinor ? max : 0, creditMinor: line.creditMinor ? max : 0 })),
          })),
        });
        const first = await listEliminationLines(client, reviewer, { ...april, currency: 'BRL', amountMinor: String(max) });
        assert.equal(first.truncated, true);
        assert.ok(first.lines.every(line => line.companyId === 'horizonte'));
        const anchored = await listEliminationLines(client, reviewer, anchorFilters);
        assert.deepEqual(anchored.anchor, lhs);
        assert.deepEqual(anchored.lines, [rhs]);
        assert.equal(anchored.truncated, false);
        assert.deepEqual(anchored.filters, { anchorEntryId: lhs.entryId, anchorLineNumber: String(lhs.lineNumber) });
        assert.deepEqual(await exportEliminationLines(client, reviewer, anchorFilters), { schemaVersion: 1, ...anchored });
        assert.deepEqual((await listEliminationLines(client, reviewer, { ...anchorFilters, currency: 'USD' })).lines, []);
        assert.deepEqual((await listEliminationLines(client, reviewer, { ...anchorFilters, amountMinor: String(max) })).lines, [rhs]);
        const creditAnchor = await listEliminationLines(client, reviewer,
          { ...april, anchorEntryId: rhs.entryId, anchorLineNumber: String(rhs.lineNumber) });
        assert.ok(creditAnchor.lines.length > 2 && creditAnchor.lines.every(line => line.companyId === 'horizonte' && line.debitMinor === String(max)));
        await assert.rejects(listEliminationLines(client, reviewer, { ...anchorFilters, anchorLineNumber: '3' }),
          { code: 'ELIMINATION_ANCHOR_NOT_FOUND' });
        await assert.rejects(listEliminationLines(client, reviewer, { ...anchorFilters, period: '2026-05' }),
          { code: 'ELIMINATION_ANCHOR_NOT_FOUND' });
        await assert.rejects(exportEliminationLines(client, { ...reviewer, branchId: 'horizonte-mg' }, anchorFilters),
          { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
        throw rollback;
      }), error => error === rollback);
    });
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

    await previewTest.test('concilia evidências de cada empresa, exige decisão independente e preserva o razão', async () => {
      const input = {
        ...april,
        lines: [key(lhs), key(rhs)],
        evidence: [{ ...key(lhs), reference: 'Comprovante Horizonte' }, { ...key(rhs), reference: 'Comprovante Vértice' }],
        reason: 'Conferência bilateral do mês',
      };
      const create = (actor = controller, options = {}) => transaction(db, client =>
        createIntercompanyReconciliation(client, actor, { ...input, ...options }));
      const review = (id, decision, actor = reviewer) => transaction(db, client =>
        reviewIntercompanyReconciliation(client, actor, { groupId: april.groupId, id, decision, reason: 'Evidências verificadas' }));
      assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, april), { records: [], truncated: false });
      await assert.rejects(create(reviewer), { code: 'RECONCILIATION_CREATE_DENIED' });
      await assert.rejects(create(controller, { evidence: [input.evidence[0], input.evidence[0]] }),
        { code: 'INVALID_RECONCILIATION_EVIDENCE' });
      const attempts = await Promise.allSettled([create(), create()]);
      const [draft] = attempts.filter(result => result.status === 'fulfilled').map(result => result.value);
      assert.equal(draft.status, 'DRAFT');
      const dossier = (id, actor = reviewer) => exportIntercompanyReconciliation(db, actor, { groupId: april.groupId, id });
      assert.deepEqual(await dossier(draft.id), { schemaVersion: 1, record: draft });
      assert.deepEqual(draft.snapshot, preview);
      assert.deepEqual(draft.evidence.map(({ companyId, reference }) => [companyId, reference]),
        draft.snapshot.lines.map(line => [line.companyId, input.evidence.find(item =>
          item.entryId === line.entryId && item.lineNumber === line.lineNumber).reference]));
      assert.deepEqual(attempts.filter(result => result.status === 'rejected').map(result => result.reason.code),
        ['RECONCILIATION_LINE_CLAIMED']);
      await assert.rejects(review(draft.id, 'approve', controller), { code: 'RECONCILIATION_REVIEW_DENIED' });
      await assert.rejects(review(draft.id, 'approve', { ...controller, role: 'group_reviewer' }), { code: 'RECONCILIATION_SELF_REVIEW' });
      await assert.rejects(review(draft.id, 'approve', { ...reviewer, branchId: 'horizonte-mg' }), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });

      const mapping = [april.groupId, lhs.companyId, lhs.account];
      const compare = (id = draft.id, actor = reviewer, detail) => transaction(db, client =>
        compareIntercompanyReconciliation(client, actor, { groupId: april.groupId, id, detail }), { consistentSnapshot: true });
      assert.deepEqual(await compare(), { schemaVersion: 1, recordId: draft.id, recordStatus: 'DRAFT',
        comparisonStatus: 'MATCHED', recorded: preview, current: preview });
      const compareDetailed = (id, actor) => compare(id, actor, '1');
      assert.deepEqual(await compareDetailed(), { ...await compare(), differences: [], unavailableReason: null });
      await assert.rejects(compare(draft.id, reviewer, '0'), { code: 'INVALID_RECONCILIATION_COMPARISON_DETAIL' });
      await assert.rejects(compare(draft.id, { ...reviewer, branchId: 'horizonte-mg' }), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
      await assert.rejects(compare(randomUUID()), { code: 'RECONCILIATION_NOT_FOUND' });
      await db.query(`
        UPDATE erp_consolidation_account_map SET group_account = 'BANK'
        WHERE group_id = $1 AND company_id = $2 AND local_account = $3
      `, mapping);
      const changed = await compare();
      assert.equal(changed.comparisonStatus, 'CHANGED');
      assert.equal(changed.current.amountMinor, String(max));
      assert.equal(changed.current.lines.find(line => line.companyId === lhs.companyId).groupAccount, 'BANK');
      assert.deepEqual(changed.recorded, preview);
      assert.deepEqual(await compareDetailed(), { ...changed, unavailableReason: null, differences: [{
        scope: 'LINE', entryId: lhs.entryId, lineNumber: lhs.lineNumber, field: 'groupAccount',
        recorded: lhs.groupAccount, current: 'BANK',
      }] });
      await assert.rejects(review(draft.id, 'approve'), { code: 'RECONCILIATION_SNAPSHOT_STALE' });
      const rejected = await review(draft.id, 'reject');
      assert.equal(rejected.status, 'REJECTED');
      assert.deepEqual(rejected.snapshot, draft.snapshot);
      assert.equal(rejected.decision.actorId, reviewer.id);

      const replacement = await create();
      assert.notEqual(replacement.id, draft.id);
      assert.equal(replacement.snapshot.lines.find(line => line.companyId === lhs.companyId).groupAccount, 'BANK');
      const decisions = await Promise.allSettled([review(replacement.id, 'approve'), review(replacement.id, 'approve')]);
      const [approved] = decisions.filter(result => result.status === 'fulfilled').map(result => result.value);
      assert.deepEqual(decisions.filter(result => result.status === 'rejected').map(result => result.reason.code),
        ['RECONCILIATION_ALREADY_REVIEWED']);
      assert.equal(approved.status, 'APPROVED');
      assert.equal(approved.createdBy, controller.id);
      assert.deepEqual(approved.snapshot, replacement.snapshot);
      await assert.rejects(create(), { code: 'RECONCILIATION_LINE_CLAIMED' });
      await assert.rejects(db.query("UPDATE erp_intercompany_reconciliation SET reason = 'mudou' WHERE id = $1", [approved.id]),
        { code: 'P0001' });
      await assert.rejects(db.query('DELETE FROM erp_intercompany_reconciliation_decision WHERE reconciliation_id = $1', [approved.id]),
        { code: 'P0001' });
      const history = await listIntercompanyReconciliations(db, controller, april);
      assert.deepEqual(history, { records: [approved, rejected], truncated: false });
      const paginatedSelection = { ...april, limit: '1', currency: 'BRL' };
      const firstPage = await listIntercompanyReconciliations(db, reviewer, paginatedSelection);
      const summary = [
        { status: 'APPROVED', currency: 'BRL', count: '1', totalAmountMinor: String(max), unavailableValueCount: '0' },
        { status: 'REJECTED', currency: 'BRL', count: '1', totalAmountMinor: String(max), unavailableValueCount: '0' },
      ];
      assert.deepEqual(firstPage, { records: [approved], truncated: true, nextCursor: approved.id, summary });
      const secondSelection = { ...paginatedSelection, cursor: firstPage.nextCursor.toUpperCase() };
      const secondPage = await listIntercompanyReconciliations(db, reviewer, secondSelection);
      assert.deepEqual(secondPage, { records: [rejected], truncated: false, nextCursor: null, summary });
      const amountSelection = { ...paginatedSelection, minAmountMinor: String(max), maxAmountMinor: String(max) };
      assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, amountSelection), firstPage);
      assert.deepEqual(await exportIntercompanyReconciliationRegistry(db, reviewer, { ...amountSelection, cursor: approved.id }), {
        schemaVersion: 1, filters: { period: april.period, status: null, currency: 'BRL', limit: 1, cursor: approved.id,
          minAmountMinor: String(max), maxAmountMinor: String(max) }, ...secondPage,
      });
      assert.deepEqual((await listIntercompanyReconciliations(db, reviewer,
        { ...paginatedSelection, minAmountMinor: String(BigInt(max) + 1n) })).summary, []);
      for (const invalid of [{ minAmountMinor: '1' }, { currency: 'BRL', minAmountMinor: '1\n' },
        { currency: 'BRL', minAmountMinor: '2', maxAmountMinor: '1' }]) {
        await assert.rejects(listIntercompanyReconciliations(null, reviewer, { ...april, ...invalid }),
          { code: 'INVALID_INTERCOMPANY_RECONCILIATION_AMOUNT_RANGE' });
      }
      assert.deepEqual(await exportIntercompanyReconciliationRegistry(db, reviewer, secondSelection), {
        schemaVersion: 1, filters: { period: april.period, status: null, currency: 'BRL', limit: 1, cursor: approved.id }, ...secondPage,
      });
      const rejectedPage = await listIntercompanyReconciliations(db, reviewer, { ...secondSelection, status: 'REJECTED' });
      assert.deepEqual(rejectedPage, { ...secondPage, summary: [summary[1]] });
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...secondSelection, period: '2026-05' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_CURSOR' });
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...secondSelection, cursor: 'bad' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_CURSOR' });
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...paginatedSelection, limit: '101' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_LIMIT' });
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...paginatedSelection, currency: 'brl' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_CURRENCY' });
      const evidenceFilters = { ...april, status: 'APPROVED', evidenceReference: ' horizonte ', recordId: approved.id.toUpperCase() };
      const evidenceScope = { records: [approved], truncated: false };
      assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, evidenceFilters), evidenceScope);
      assert.deepEqual(await exportIntercompanyReconciliationRegistry(db, reviewer, evidenceFilters), {
        schemaVersion: 1, filters: { period: april.period, status: 'APPROVED', evidenceReference: 'horizonte', recordId: approved.id }, ...evidenceScope,
      });
      assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, { ...evidenceFilters, evidenceReference: '%' }),
        { records: [], truncated: false });
      assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, { ...evidenceFilters, recordId: rejected.id }),
        { records: [], truncated: false });
      await assert.rejects(exportIntercompanyReconciliationRegistry(db, { ...reviewer, branchId: 'horizonte-mg' }, evidenceFilters),
        { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
      for (const [status, records] of [['APPROVED', [approved]], ['REJECTED', [rejected]], ['DRAFT', []]]) {
        assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, { ...april, status }),
          { records, truncated: false });
      }
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...april, status: 'PENDING' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_STATUS' });
      const exportedApproval = await dossier(approved.id.toUpperCase());
      const document = JSON.parse(JSON.stringify(exportedApproval));
      assert.deepEqual(document, JSON.parse(JSON.stringify({ schemaVersion: 1, record: approved })));
      assert.equal(document.record.snapshot.amountMinor, String(max));
      assert.equal(document.record.decision.actorId, reviewer.id);
      await db.query("UPDATE erp_consolidation_member SET after_last_period = '2026-04-01' WHERE company_id = 'vertice'");
      try {
        assert.deepEqual(await compare(approved.id), { schemaVersion: 1, recordId: approved.id, recordStatus: 'APPROVED',
          comparisonStatus: 'UNAVAILABLE', recorded: approved.snapshot, current: null });
        assert.deepEqual(await compareDetailed(approved.id), { ...await compare(approved.id),
          differences: null, unavailableReason: 'ELIMINATION_LINES_INCOMPATIBLE' });
      } finally {
        await db.query("UPDATE erp_consolidation_member SET after_last_period = '2026-05-01' WHERE company_id = 'vertice'");
      }
      assert.deepEqual(await dossier(rejected.id, controller), { schemaVersion: 1, record: rejected });
      await assert.rejects(dossier('invalido'), { code: 'INVALID_RECONCILIATION_ID' });
      await assert.rejects(dossier(randomUUID()), { code: 'RECONCILIATION_NOT_FOUND' });
      await assert.rejects(dossier(approved.id, { ...reviewer, role: 'controller' }), { code: 'CONSOLIDATION_ACCESS_DENIED' });
      await assert.rejects(dossier(approved.id, { ...reviewer, branchId: 'horizonte-mg' }), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
      assert.deepEqual(await listIntercompanyReconciliations(db, reviewer, { ...april, period: '2026-05' }),
        { records: [], truncated: false });
      await assert.rejects(listIntercompanyReconciliations(db, { ...reviewer, branchId: 'horizonte-mg' }, { ...april, status: 'APPROVED' }),
        { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
      await db.query(`INSERT INTO erp_intercompany_reconciliation (id, group_id, period, snapshot, evidence, reason, created_by)
        SELECT gen_random_uuid(), $1, $2, snapshot, $3, 'Registros de teste', $4
        FROM (VALUES ($5::jsonb), ($5::jsonb), ('{"currency":"USD"}'::jsonb)) AS inputs(snapshot)`,
      [april.groupId, `${april.period}-01`, JSON.stringify(input.evidence), controller.id,
        JSON.stringify({ currency: 'USD', amountMinor: String(max) })]);
      const usd = await listIntercompanyReconciliations(db, reviewer, { ...april, limit: 1, currency: 'USD' });
      assert.equal(usd.records.length, 1);
      assert.deepEqual(usd.summary, [
        { status: 'DRAFT', currency: 'USD', count: '3', totalAmountMinor: String(BigInt(max) * 2n), unavailableValueCount: '1' },
      ]);
      const [beforeCutoff, onCutoff, afterCutoff] = Array.from({ length: 3 }, () => randomUUID());
      await db.query(`INSERT INTO erp_intercompany_reconciliation (id, group_id, period, snapshot, evidence, reason, created_by, created_at)
        SELECT source.id, $1, $2, $3, $4, 'Ensaio de corte', $5, source.created_at
        FROM (VALUES ($6::uuid, '2000-01-01T00:00:00Z'::timestamptz),
          ($7::uuid, '2000-01-01T23:59:59.999999Z'::timestamptz),
          ($8::uuid, '2000-01-02T00:00:00Z'::timestamptz)) AS source(id, created_at)`,
      [april.groupId, `${april.period}-01`, JSON.stringify({ currency: 'USD', amountMinor: String(max) }),
        JSON.stringify(input.evidence), controller.id, beforeCutoff, onCutoff, afterCutoff]);
      await db.query(`INSERT INTO erp_intercompany_reconciliation_decision
        (reconciliation_id, created_by, actor_id, status, reason, decided_at)
        VALUES ($1, $3, $4, 'APPROVED', 'Decisão anterior', '2000-01-01T00:00:00Z'),
          ($2, $3, $4, 'REJECTED', 'Parecer posterior ao corte', '2000-01-02T00:00:00Z')`,
      [beforeCutoff, onCutoff, controller.id, reviewer.id]);
      const historicalSelection = { ...april, asOf: '2000-01-01', currency: 'USD', limit: 1 };
      const historical = await listIntercompanyReconciliations(db, reviewer, historicalSelection);
      assert.equal(historical.asOf, historicalSelection.asOf);
      assert.equal(historical.nextCursor, onCutoff);
      assert.deepEqual(historical.records.map(({ id, status, decision }) => [id, status, decision]), [[onCutoff, 'DRAFT', null]]);
      assert.deepEqual(historical.summary.map(({ status, count, totalAmountMinor }) => [status, count, totalAmountMinor]),
        [['APPROVED', '1', String(max)], ['DRAFT', '1', String(max)]]);
      const nextHistorical = await exportIntercompanyReconciliationRegistry(db, reviewer, { ...historicalSelection, cursor: onCutoff });
      assert.equal(nextHistorical.filters.asOf, historicalSelection.asOf);
      assert.deepEqual(nextHistorical.records.map(({ id, status }) => [id, status]), [[beforeCutoff, 'APPROVED']]);
      assert.deepEqual(nextHistorical.summary, historical.summary);
      const decisionDay = { ...historicalSelection, decidedFrom: '2000-01-01', decidedTo: '2000-01-01' };
      const decided = await listIntercompanyReconciliations(db, reviewer, decisionDay);
      assert.deepEqual(decided.records.map(row => row.id), [beforeCutoff]);
      assert.deepEqual(decided.summary, [historical.summary[0]]);
      assert.deepEqual(await exportIntercompanyReconciliationRegistry(db, reviewer, decisionDay), {
        schemaVersion: 1, filters: { period: april.period, status: null, asOf: decisionDay.asOf, currency: 'USD',
          decidedFrom: decisionDay.decidedFrom, decidedTo: decisionDay.decidedTo, limit: 1 }, ...decided,
      });
      assert.deepEqual((await listIntercompanyReconciliations(db, reviewer, { ...historicalSelection, decidedFrom: '2000-01-02' })).records, []);
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...decisionDay, cursor: onCutoff }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_CURSOR' });
      await assert.rejects(listIntercompanyReconciliations(null, reviewer, { ...decisionDay, decidedTo: '1999-12-31' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_DECISION_RANGE' });
      const historicalDossier = await exportIntercompanyReconciliation(db, reviewer, { ...april, asOf: '2000-01-01', id: onCutoff });
      assert.deepEqual(historicalDossier, { schemaVersion: 1, asOf: '2000-01-01', record: historical.records[0] });
      assert.equal((await dossier(onCutoff)).record.decision.reason, 'Parecer posterior ao corte');
      const waiting = randomUUID();
      await db.query(`INSERT INTO erp_intercompany_reconciliation (id, group_id, period, snapshot, evidence, reason, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, 'Ensaio de espera', $6, '2000-01-01T22:59:59.999999Z')`,
      [waiting, april.groupId, `${april.period}-01`, JSON.stringify({ currency: 'USD', amountMinor: String(max) }),
        JSON.stringify(input.evidence), controller.id]);
      const pendingSelection = { ...historicalSelection, minPendingHours: '1' };
      const pending = await listIntercompanyReconciliations(db, reviewer, pendingSelection);
      assert.deepEqual(pending.records.map(row => row.id), [waiting]);
      assert.equal(pending.nextCursor, null);
      assert.deepEqual(pending.summary, [historical.summary[1]]);
      assert.deepEqual(await exportIntercompanyReconciliationRegistry(db, reviewer, pendingSelection), {
        schemaVersion: 1, filters: { period: april.period, status: null, asOf: historicalSelection.asOf, currency: 'USD',
          minPendingHours: 1, limit: 1 }, ...pending,
      });
      assert.deepEqual((await listIntercompanyReconciliations(db, reviewer, { ...pendingSelection, minPendingHours: '2' })).records, []);
      await assert.rejects(listIntercompanyReconciliations(null, reviewer, { ...april, minPendingHours: '-1' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_PENDING_HOURS' });
      await assert.rejects(listIntercompanyReconciliations(db, reviewer, { ...historicalSelection, cursor: afterCutoff }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_CURSOR' });
      await assert.rejects(exportIntercompanyReconciliation(db, reviewer, { ...april, asOf: '2000-01-01', id: afterCutoff }),
        { code: 'RECONCILIATION_NOT_FOUND' });
      await assert.rejects(listIntercompanyReconciliations(null, reviewer, { ...april, asOf: '2000-02-30' }),
        { code: 'INVALID_INTERCOMPANY_RECONCILIATION_CUTOFF' });
      await db.query('UPDATE erp_consolidation_grant SET revoked_at = now() WHERE actor_id = $1', [reviewer.id]);
      await assert.rejects(dossier(approved.id), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
      assert.deepEqual(await dossier(approved.id, controller), exportedApproval);
    });

    assert.deepEqual((await db.query('SELECT count(*) FROM erp_ledger_entry')).rows, before.rows);
  });
  await t.test('filtra moeda e valor exato antes do limite de linhas', async () => {
    for (let index = 0; index < 51; index += 1) await book(controller, 500);
    const registry = await listEliminationLines(db, controller, april);
    assert.equal(registry.truncated, true);
    assert.equal(registry.lines.length, 100);
    assert.ok(registry.lines.every(line => line.debitMinor === '500' || line.creditMinor === '500'));

    const filters = { currency: 'USD', amountMinor: '11' };
    const filtered = await listEliminationLines(db, controller, { ...april, ...filters });
    assert.equal(filtered.truncated, false);
    assert.deepEqual(filtered.filters, filters);
    assert.deepEqual(filtered.lines.map(({ currency, debitMinor, creditMinor }) => [currency, debitMinor, creditMinor]),
      [['USD', '11', '0'], ['USD', '0', '11']]);
    assert.deepEqual(await exportEliminationLines(db, controller, { ...april, ...filters }), { schemaVersion: 1, ...filtered });
    assert.deepEqual((await listEliminationLines(db, controller, { ...april, currency: 'BRL', amountMinor: '11' })).lines, []);
    assert.ok((await listEliminationLines(db, controller, { ...april, amountMinor: String(max) })).lines.length > 0);
  });
  await db.query("UPDATE erp_consolidation_grant SET revoked_at = now() WHERE actor_id = 'horizonte-sp-group_controller'");
  await assert.rejects(getConsolidatedTrialBalance(db, controller, april), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
  await assert.rejects(listEliminationLines(db, controller, april), { code: 'CONSOLIDATION_GROUP_NOT_FOUND' });
});
