import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { actOnOpeningBalance, createOpeningBalance } from '../accounting-opening/index.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { createAccountingCorrection, listAccountingCorrections, listCorrectionSources, reviewAccountingCorrection } from './corrections.mjs';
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
  assert.deepEqual((await listAccountingCorrections(db, foreign)).corrections, []);
  await assert.rejects(db.query('UPDATE erp_accounting_correction SET reason = $2 WHERE id = $1', [draft.id, 'alteração']), /immutable/);
});
