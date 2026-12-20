import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { importBankStatement, listBankStatementEntries, matchBankStatementEntry } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('extrato preserva repetições exatas, reverte lote divergente e concilia débitos válidos uma vez', { skip: !url }, async t => {
  const schema = `erp_bank_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './022-bank-statement.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const treasury = { companyId: 'co', branchId: 'main', id: 'treasury', role: 'treasury' };
  const controller = { ...treasury, id: 'controller', role: 'controller' };
  const remote = { ...controller, branchId: 'other' };
  const external = { ...controller, companyId: 'other' };
  const raw = { reference: 'A-203', postedOn: '2026-12-21', direction: 'DEBIT', amountMinor: Number.MAX_SAFE_INTEGER, currency: 'BRL' };
  const account = { accountCode: 'B01', accountLabel: 'Conta operacional de teste' };
  const upload = (actor, entries, opts = account) => transaction(db, client => importBankStatement(client, actor, { ...opts, entries }));
  const bind = (actor, statementEntryId, purchase) => transaction(db, client =>
    matchBankStatementEntry(client, actor, { statementEntryId, purchase, paymentId: 'P-1' }));

  await assert.rejects(upload(controller, [raw]), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(upload(treasury, [{ ...raw, amountMinor: -1 }]), { code: 'INVALID_BANK_STATEMENT_ENTRY' });
  await assert.rejects(upload(treasury, [{ ...raw, postedOn: '2026-02-30' }]), { code: 'INVALID_BANK_STATEMENT_ENTRY' });
  const batches = await Promise.all([upload(treasury, [raw]), upload(treasury, [raw])]);
  assert.deepEqual(batches.map(batch => batch.inserted).sort(), [0, 1]);
  const [debit] = batches[0].entries;
  assert.equal(debit.id, batches[1].entries[0].id);
  assert.equal(debit.amountMinor, Number.MAX_SAFE_INTEGER);
  assert.equal(debit.accountCode, account.accountCode);
  assert.deepEqual(await listBankStatementEntries(db, remote), []);
  assert.deepEqual(await listBankStatementEntries(db, external), []);
  await assert.rejects(upload(treasury, [{ ...raw, reference: 'ROLLBACK' }, { ...raw, amountMinor: 1 }]),
    { code: 'BANK_STATEMENT_ENTRY_CONFLICT' });
  assert.deepEqual((await listBankStatementEntries(db, controller)).map(entry => entry.reference), [raw.reference]);
  const { entries: [credit] } = await upload(treasury, [{ ...raw, direction: 'CREDIT' }],
    { ...account, accountCode: 'B02', accountLabel: 'Outra conta de teste' });
  assert.equal((await listBankStatementEntries(db, controller, { accountCode: 'B02' })).length, 1);

  async function purchase(actor) {
    const snapshot = {
      id: randomUUID(), companyId: actor.companyId, branchId: actor.branchId, currency: 'BRL',
      payments: [{ id: 'P-1', status: 'RECORDED', amountMinor: raw.amountMinor }],
    };
    await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
      [snapshot.id, actor.companyId, actor.branchId, snapshot]);
    return snapshot;
  }
  const first = await purchase(controller);
  const second = await purchase(controller);
  await assert.rejects(bind(remote, debit.id, await purchase(remote)), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  await assert.rejects(bind(treasury, debit.id, first), { code: 'BANK_STATEMENT_ACCESS_DENIED' });
  await assert.rejects(bind(controller, credit.id, first), { code: 'BANK_STATEMENT_PAYMENT_MISMATCH' });
  await assert.rejects(bind(controller, debit.id, { ...first, currency: 'EUR' }), { code: 'BANK_STATEMENT_PAYMENT_MISMATCH' });
  await assert.rejects(transaction(db, async client => {
    await matchBankStatementEntry(client, controller, { statementEntryId: debit.id, purchase: first, paymentId: 'P-1' });
    throw new Error('Falha posterior da compra');
  }), /Falha posterior da compra/);
  const attempts = await Promise.allSettled([bind(controller, debit.id, first), bind(controller, debit.id, second)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'BANK_STATEMENT_ALREADY_MATCHED');
  const matched = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(matched.matchedPaymentId, 'P-1');
  assert.ok([first.id, second.id].includes(matched.matchedPurchaseId));
  assert.equal((await upload(treasury, [raw])).entries[0].matchedPurchaseId, matched.matchedPurchaseId);
});
