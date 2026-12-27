import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { actOnOpeningBalance, createOpeningBalance, listCorrectedOpeningSources } from '../accounting-opening/index.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { createAccountingCorrection, exportAccountingCorrectionDossier, exportAccountingCorrections, listAccountingCorrections, listCorrectionSources,
  reviewAccountingCorrection } from './corrections.mjs';
import { changePeriod, listLedger, listPeriodBalances } from './index.mjs';
import { reconcileLedger } from './reconcile.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const controller = { id: 'controller', role: 'controller', companyId: 'horizonte', branchId: 'horizonte-sp' };
const manager = { ...controller, id: 'manager', role: 'accounting_manager' };

test('retificação de abertura preserva o lançamento, exige revisão separada e reconcilia centavos exatos', { skip: !testUrl }, async t => {
  const schema = `erp_correction_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const tx = fn => transaction(db, fn);
  const original = await tx(client => createOpeningBalance(client, controller, { reference: 'ABERTURA-01', period: '2026-01', currency: 'BRL',
    lines: [
      { account: 'BANK', debitMinor: 9007199254740991, creditMinor: 0 },
      { account: 'INVENTORY', debitMinor: 2, creditMinor: 0 },
      { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 9007199254740990 },
      { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: 3 },
    ],
  }));
  assert.deepEqual((await listCorrectionSources(db, controller)).sources, []);
  await tx(client => actOnOpeningBalance(client, manager, original.id, 'apply', { reason: 'Conferência da abertura' }));
  const [entry] = (await listCorrectionSources(db, controller)).sources;
  const { entryId } = entry;
  assert.equal(entry.lines[0].debitMinor, '9007199254740991');
  const foreign = { ...controller, branchId: 'horizonte-mg' };
  assert.deepEqual((await listCorrectionSources(db, foreign)).sources, []);
  const sourceFilters = { entryId, period: '2026-01', reference: ' abertura-01 ' };
  assert.deepEqual(await listCorrectionSources(db, manager, sourceFilters), { sources: [entry], truncated: false });
  assert.deepEqual((await listCorrectionSources(db, foreign, sourceFilters)).sources, []);
  assert.deepEqual((await listCorrectionSources(db, controller, { ...sourceFilters, reference: 'ABERTURA' })).sources, []);
  assert.deepEqual((await listCorrectionSources(db, controller, { ...sourceFilters, period: '2026-02' })).sources, []);
  await assert.rejects(listCorrectionSources(null, controller, { entryId: '9223372036854775808' }), {
    code: 'INVALID_ACCOUNTING_CORRECTION_SOURCE_FILTER',
  });
  const create = (actor = controller, period = '2026-02') => tx(client => createAccountingCorrection(client, actor,
    { entryId, period, reason: 'Reverter abertura incorreta' }));
  const review = (id, actor = manager, decision = 'approve') => tx(client => reviewAccountingCorrection(client, actor,
    id, { decision, reason: 'Evidência conferida' }));
  await assert.rejects(create(foreign), { code: 'ACCOUNTING_CORRECTION_SOURCE_NOT_FOUND' });
  await assert.rejects(create(manager), { code: 'ACCOUNTING_CORRECTION_ACCESS_DENIED' });
  await assert.rejects(create(controller, '2025-12'), { code: 'ACCOUNTING_CORRECTION_PERIOD_BEFORE_SOURCE' });
  const dismissed = await create();
  assert.equal((await review(dismissed.id, manager, 'reject')).status, 'REJECTED');
  const competing = await Promise.allSettled([create(), create()]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  const draft = competing.find(result => result.status === 'fulfilled').value;
  const replacementInput = { correctionId: draft.id, reference: 'ABERTURA-01-CORRIGIDA', period: '2026-03', currency: 'BRL',
    lines: [{ account: 'BANK', debitMinor: 9007199254740991, creditMinor: 0 },
      { account: 'INVENTORY', debitMinor: 7, creditMinor: 0 },
      { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 9007199254740991 },
      { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: 7 }],
  };
  const replace = (input = {}, actor = controller) => tx(client => createOpeningBalance(client, actor, { ...replacementInput, ...input }));
  await assert.rejects(replace(), { code: 'ACCOUNTING_OPENING_CORRECTION_INELIGIBLE' });
  assert.equal(draft.lines[0].creditMinor, '9007199254740991');
  await assert.rejects(review(draft.id, { ...manager, id: controller.id }), { code: 'ACCOUNTING_CORRECTION_SEGREGATION' });
  await assert.rejects(review(draft.id, { ...manager, branchId: foreign.branchId }), { code: 'ACCOUNTING_CORRECTION_NOT_FOUND' });

  const change = action => tx(client => changePeriod(client, manager, { period: '2026-02', action, reason: 'Controle da competência' }));
  await change('close');
  await assert.rejects(review(draft.id), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  assert.deepEqual((await listLedger(db, manager, { period: '2026-02' })).entries, []);
  await change('reopen');
  const decisions = await Promise.allSettled([review(draft.id), review(draft.id)]);
  assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
  const posted = decisions.find(result => result.status === 'fulfilled').value;
  const postedEntry = (await listLedger(db, manager, { period: '2026-02' })).entries[0];
  assert.equal(posted.postedEntryId, postedEntry.id);
  assert.equal(postedEntry.module, 'correction');
  assert.deepEqual(postedEntry.lines, draft.lines);
  assert.equal((await listLedger(db, manager, { period: '2026-01' })).entries[0].id, entryId);
  assert.equal((await reconcileLedger(db, manager, { period: '2026-02' })).balanced, true);
  const balances = await listPeriodBalances(db, manager, { period: '2026-02' });
  assert.ok(balances.balances.every(line => line.closingMinor === '0' && line.openingAdjustmentMinor === '0'));
  assert.deepEqual((await listCorrectionSources(db, controller)).sources, []);
  assert.deepEqual((await listCorrectionSources(db, controller, sourceFilters)).sources, []);
  assert.deepEqual((await listAccountingCorrections(db, foreign)).corrections, []);
  const report = await exportAccountingCorrections(db, manager);
  assert.deepEqual(report, { schemaVersion: 1, ...await listAccountingCorrections(db, controller) });
  const approvedCorrection = report.corrections.find(row => row.id === draft.id);
  assert.equal(approvedCorrection.status, 'APPROVED');
  assert.equal(approvedCorrection.createdBy, controller.id);
  assert.equal(approvedCorrection.reviewedBy, manager.id);
  assert.equal(approvedCorrection.entryId, entryId);
  assert.equal(approvedCorrection.postedEntryId, postedEntry.id);
  assert.equal(approvedCorrection.lines[0].creditMinor, '9007199254740991');
  assert.equal(report.corrections.find(row => row.id === dismissed.id).status, 'REJECTED');
  const firstPage = await listAccountingCorrections(db, manager, { limit: '1' });
  assert.deepEqual(firstPage, { corrections: [report.corrections[0]], truncated: true, total: '2', nextCursor: report.corrections[0].id });
  const afterFirst = { limit: '1', cursor: firstPage.nextCursor };
  assert.deepEqual(await exportAccountingCorrections(db, manager, afterFirst), {
    schemaVersion: 1, filters: { ...afterFirst, limit: 1 }, corrections: [report.corrections[1]], truncated: false, total: '2', nextCursor: null,
  });
  await assert.rejects(listAccountingCorrections(db, foreign, afterFirst), { code: 'INVALID_ACCOUNTING_CORRECTION_CURSOR' });
  await assert.rejects(listAccountingCorrections(db, manager, { ...afterFirst, status: report.corrections[1].status }),
    { code: 'INVALID_ACCOUNTING_CORRECTION_CURSOR' });
  assert.deepEqual(await listAccountingCorrections(db, manager, { status: 'APPROVED' }),
    { corrections: [approvedCorrection], truncated: false });
  assert.deepEqual(await exportAccountingCorrections(db, manager, { status: 'REJECTED' }), {
    schemaVersion: 1, filters: { status: 'REJECTED' }, corrections: [report.corrections.find(row => row.id === dismissed.id)], truncated: false,
  });
  assert.deepEqual(await listAccountingCorrections(db, foreign, { status: 'APPROVED' }), { corrections: [], truncated: false });
  await assert.rejects(listAccountingCorrections(db, manager, { status: 'INVALID' }), { code: 'INVALID_ACCOUNTING_CORRECTION_STATUS' });
  assert.deepEqual(await exportAccountingCorrections(db, foreign), { schemaVersion: 1, corrections: [], truncated: false });
  await assert.rejects(exportAccountingCorrections(db, { ...controller, role: 'requester' }), { code: 'ACCOUNTING_CORRECTION_ACCESS_DENIED' });
  await assert.rejects(db.query('UPDATE erp_accounting_correction SET reason = $2 WHERE id = $1', [draft.id, 'alteração']), /immutable/);

  assert.deepEqual((await listCorrectedOpeningSources(db, foreign)).sources, []);
  assert.deepEqual((await listCorrectedOpeningSources(db, controller)).sources,
    [{ id: draft.id, sourceReference: original.reference, period: '2026-02', currency: 'BRL' }]);
  await assert.rejects(replace({}, foreign), { code: 'ACCOUNTING_OPENING_CORRECTION_INELIGIBLE' });
  await assert.rejects(replace({ period: '2026-01' }), { code: 'ACCOUNTING_OPENING_CORRECTION_INELIGIBLE' });
  await assert.rejects(replace({ currency: 'USD' }), { code: 'ACCOUNTING_OPENING_CORRECTION_INELIGIBLE' });
  const replacements = await Promise.allSettled([replace(), replace({ reference: 'CORRIGIDA-OUTRA' })]);
  assert.equal(replacements.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(replacements.find(result => result.status === 'rejected').reason.code, 'ACCOUNTING_OPENING_REPLACEMENT_EXISTS');
  assert.deepEqual((await listCorrectedOpeningSources(db, manager)).sources, []);
  const decide = (batch, action, actor = manager) => tx(client => actOnOpeningBalance(client, actor, batch.id, action,
    { reason: 'Conferência independente da reaplicação' }));
  const firstReplacement = replacements.find(result => result.status === 'fulfilled').value;
  assert.equal((await decide(firstReplacement, 'reject')).status, 'REJECTED');
  const replacement = await replace({ reference: 'CORRIGIDA-FINAL' });
  assert.equal(replacement.correctionId, draft.id);
  await assert.rejects(decide(replacement, 'apply', { ...manager, id: controller.id }), { code: 'ACCOUNTING_OPENING_SEGREGATION' });
  await assert.rejects(db.query(`UPDATE erp_accounting_opening SET status = 'REJECTED', decided_by = $2,
    decided_at = clock_timestamp(), reason = 'Teste de integridade', correction_id = NULL WHERE id = $1`,
  [replacement.id, manager.id]), /immutable/);
  assert.equal((await decide(replacement, 'apply')).status, 'APPLIED');
  const selection = { status: 'APPROVED', period: approvedCorrection.period, entryId };
  assert.deepEqual(await exportAccountingCorrections(db, manager, selection), {
    schemaVersion: 1, filters: selection, corrections: [approvedCorrection], truncated: false,
  });
  assert.deepEqual(await listAccountingCorrections(db, manager, { ...selection, period: '2026-01' }), { corrections: [], truncated: false });
  await assert.rejects(listAccountingCorrections(null, manager, { entryId: '9223372036854775808' }), { code: 'INVALID_ACCOUNTING_CORRECTION_FILTER' });
  assert.deepEqual(await exportAccountingCorrectionDossier(db, manager, draft.id), {
    schemaVersion: 1, correction: approvedCorrection, replacements: [
      { id: replacement.id, reference: replacement.reference, period: replacement.period, status: 'APPLIED' },
      { id: firstReplacement.id, reference: firstReplacement.reference, period: firstReplacement.period, status: 'REJECTED' },
    ], replacementsTruncated: false,
  });
  await assert.rejects(exportAccountingCorrectionDossier(db, foreign, draft.id), { code: 'ACCOUNTING_CORRECTION_NOT_FOUND' });
  await assert.rejects(replace({ reference: 'CORRIGIDA-DUPLICADA' }), { code: 'ACCOUNTING_OPENING_REPLACEMENT_EXISTS' });
  const newLedger = await listLedger(db, manager, { period: replacement.period });
  assert.equal(newLedger.entries.find(entry => entry.module === 'opening_balance').lines[0].debitMinor, '9007199254740991');
  assert.equal((await reconcileLedger(db, manager, { period: replacement.period })).balanced, true);
  const correctedBalances = await listPeriodBalances(db, manager, { period: replacement.period });
  const inventory = correctedBalances.balances.find(line => line.account === 'INVENTORY');
  assert.equal(inventory.previousMinor, '0');
  assert.equal(inventory.openingAdjustmentMinor, '7');
  assert.equal(inventory.closingMinor, '7');
});
