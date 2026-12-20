import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createSalesStore } from '../platform/sales-store.mjs';
import { transaction } from '../platform/store.mjs';
import { importBankStatement, listBankStatementEntries, matchBankStatementEntry } from './index.mjs';
import { listBankReconciliationWorklist } from './worklist.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
async function bankFixture(t) {
  const schema = `erp_bank_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', './022-bank-statement.sql', './034-sale-bank-reconciliation.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const treasury = { companyId: 'co', branchId: 'main', id: 'treasury', role: 'treasury' };
  const controller = { ...treasury, id: 'controller', role: 'controller' };
  const remote = { ...controller, branchId: 'other' };
  const external = { ...controller, companyId: 'other' };
  return { db, treasury, controller, remote, external };
}

test('fila de conciliação valida autorização, data e filtros antes da consulta', async () => {
  const db = { query() { assert.fail('Parâmetros inválidos não consultam o banco'); } };
  const actor = { role: 'controller' };
  await assert.rejects(listBankReconciliationWorklist(db, { role: 'requester' }, { asOf: '2026-12-20' }),
    { code: 'BANK_WORKLIST_ACCESS_DENIED' });
  for (const filters of [{ asOf: '2026-02-29' }, { limit: '1000' }, { limit: 0 }, { currency: 'usd' }, { direction: 'BOTH' }]) {
    await assert.rejects(listBankReconciliationWorklist(db, actor, { asOf: '2026-12-20', ...filters }),
      { code: 'INVALID_BANK_WORKLIST_FILTER' });
  }
});

test('fila confronta fontes atuais por moeda e idade local com totais exatos e escopo de filial', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  const amountMinor = Number.MAX_SAFE_INTEGER;
  const postedOn = '2026-12-18';
  const upload = (actor, entries) => transaction(db, client => importBankStatement(client, actor,
    { accountCode: 'B01', accountLabel: 'Conta de teste', entries }));
  const base = { postedOn, currency: 'BRL', amountMinor, direction: 'DEBIT' };
  const { entries: [matched] } = await upload(treasury, [
    { ...base, reference: 'D-QUITADO' },
    { ...base, reference: 'D-01' },
    { ...base, reference: 'D-02' },
    { ...base, reference: 'C-01', direction: 'CREDIT', currency: 'USD', amountMinor: 500 },
    { ...base, reference: 'D-FUTURO', postedOn: '2026-12-22' },
  ]);
  await upload({ ...remote, role: 'treasury' }, [{ ...base, reference: 'OUTRA-FILIAL' }]);
  const purchase = {
    id: randomUUID(), companyId: treasury.companyId, branchId: treasury.branchId, currency: 'BRL', payments: [
      { id: 'P-01', status: 'RECORDED', amountMinor: 50, occurredAt: '2026-12-20T01:00:00Z' },
      { id: 'P-QUITADO', status: 'RECORDED', amountMinor, occurredAt: '2026-12-20T01:00:00Z' },
      { id: 'P-ESTORNADO', status: 'REVERSED', amountMinor: 100, occurredAt: '2026-12-18T17:00:00Z' },
    ],
  };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [purchase.id, purchase.companyId, purchase.branchId, purchase]);
  await transaction(db, client => matchBankStatementEntry(client, controller,
    { statementEntryId: matched.id, purchase, paymentId: 'P-QUITADO' }));
  purchase.payments[1].status = 'RECONCILED';
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [purchase.id, purchase]);
  const receipts = [
    { id: 'C-ERP', amountMinor: 500, occurredAt: '2026-12-19T02:30:00Z' },
    { id: 'C-CONCILIADO', amountMinor: 400, occurredAt: '2026-12-19T10:00:00Z', reconciliation: { statementEntryId: randomUUID() } },
    { id: 'C-FUTURO', amountMinor: 999, occurredAt: '2026-12-20T03:00:00Z' },
  ];
  await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4), ($5,$6,$3,$4)',
    [randomUUID(), controller.companyId, controller.branchId, { currency: 'USD', receipts }, randomUUID(), external.companyId]);
  const asOf = '2026-12-19';
  const { summary, lines, truncated } = await listBankReconciliationWorklist(db, treasury, { asOf, limit: '1' });
  assert.equal(truncated, true);
  assert.equal(lines.length, 1);
  assert.deepEqual(summary, [
    { currency: 'BRL', direction: 'DEBIT', source: 'STATEMENT', count: '2', amountMinor: '18014398509481982' },
    { currency: 'BRL', direction: 'DEBIT', source: 'SUPPLIER_PAYMENT', count: '1', amountMinor: '50' },
    { currency: 'USD', direction: 'CREDIT', source: 'CUSTOMER_RECEIPT', count: '1', amountMinor: '500' },
    { currency: 'USD', direction: 'CREDIT', source: 'STATEMENT', count: '1', amountMinor: '500' },
  ]);
  const credits = await listBankReconciliationWorklist(db, controller, { asOf, currency: 'USD', direction: 'CREDIT' });
  assert.equal(credits.truncated, false);
  assert.deepEqual(credits.lines.map(({ reference, recordedOn, ageDays }) => [reference, recordedOn, ageDays]),
    [['C-ERP', '2026-12-18', 1], ['C-01', '2026-12-18', 1]]);
  assert.deepEqual((await listBankReconciliationWorklist(db, remote, { asOf })).lines.map(line => line.reference), ['OUTRA-FILIAL']);
  assert.deepEqual((await listBankReconciliationWorklist(db, external, { asOf })).lines.map(line => line.reference), ['C-ERP']);
});

test('extrato preserva repetições exatas, reverte lote divergente e concilia débitos válidos uma vez', { skip: !url }, async t => {
  const { db, treasury, controller, remote, external } = await bankFixture(t);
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

test('conciliação de recebimento de venda verifica crédito, moeda, valor, escopo e exclusividade', { skip: !url }, async t => {
  const { db, treasury, controller, remote } = await bankFixture(t);
  const sales = createSalesStore(db);
  const receiptId = 'REC-1';
  const credit = { postedOn: '2026-12-21', direction: 'CREDIT', amountMinor: 1500, currency: 'BRL' };
  const upload = (actor, reference, detail = {}) => transaction(db, client => importBankStatement(client, actor, {
    accountCode: 'B01', accountLabel: 'Conta de recebimentos', entries: [{ ...credit, reference, ...detail }],
  })).then(result => result.entries[0]);
  async function sale(actor) {
    const snapshot = {
      id: randomUUID(), companyId: actor.companyId, branchId: actor.branchId, currency: 'BRL', status: 'CONFIRMED',
      receipts: [{ id: receiptId, invoiceId: 'FAT-1', amountMinor: 1500 }], journal: [], stockEffects: [], timeline: [],
    };
    await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
      [snapshot.id, actor.companyId, actor.branchId, snapshot]);
    return snapshot;
  }
  const bind = (actor, snapshot, statementEntryId, key = randomUUID()) => sales.mutate({
    actor, id: snapshot.id, action: 'reconcile', payload: { receiptId, statementEntryId, reason: 'Crédito conferido' }, key,
  });
  const first = await sale(controller);
  const second = await sale(controller);
  const elsewhere = await sale(remote);
  const correct = await upload(treasury, 'C-1');
  const alternate = await upload(treasury, 'C-2');
  await assert.rejects(bind(treasury, first, correct.id), { statusCode: 403 });
  await assert.rejects(bind(remote, elsewhere, correct.id), { code: 'BANK_STATEMENT_ENTRY_NOT_FOUND' });
  for (const [reference, detail] of [['DEBIT', { direction: 'DEBIT' }], ['EUR', { currency: 'EUR' }], ['AMOUNT', { amountMinor: 1501 }]]) {
    const wrong = await upload(treasury, reference, detail);
    await assert.rejects(bind(controller, first, wrong.id), { code: 'BANK_STATEMENT_RECEIPT_MISMATCH' });
  }

  const requests = [first, second].map(snapshot => ({ snapshot, key: randomUUID() }));
  const attempts = await Promise.allSettled(requests.map(request => bind(controller, request.snapshot, correct.id, request.key)));
  const winner = attempts.findIndex(result => result.status === 'fulfilled');
  assert.ok(winner >= 0);
  const loser = attempts[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert.equal(loser.reason.code, 'BANK_STATEMENT_ALREADY_MATCHED');
  const { snapshot, key } = requests[winner];
  const matched = attempts[winner].value;
  assert.deepEqual(await bind(controller, snapshot, correct.id, key), matched);
  await assert.rejects(bind(controller, snapshot, alternate.id), { statusCode: 409 });
  assert.equal((await sales.get(controller, requests[1 - winner].snapshot.id)).receipts[0].reconciliation, undefined);
  assert.deepEqual(matched.journal, snapshot.journal);
  assert.equal(matched.timeline.at(-1).action, 'reconcile');
  assert.equal(matched.receipts[0].reconciliation.statementEntryId, correct.id);
  const entries = await listBankStatementEntries(db, controller);
  const matchedEntry = entries.find(entry => entry.id === correct.id);
  assert.equal(matchedEntry.matchedSaleId, matched.id);
  assert.equal(matchedEntry.matchedReceiptId, receiptId);
  assert.equal(matchedEntry.matchedBy, controller.id);
  assert.equal(entries.find(entry => entry.id === alternate.id).matchedSaleId, null);

  const undo = (actor, version, key = randomUUID(), statementEntryId = correct.id) => sales.mutate({
    actor, id: snapshot.id, action: 'unreconcile',
    payload: { receiptId, statementEntryId, version, reason: 'Vínculo lançado no recebimento errado' }, key,
  });
  // Reproduz uma conciliação gravada antes da introdução das versões.
  const legacy = structuredClone(matched);
  delete legacy.receipts[0].reconciliation.version;
  await db.query('UPDATE erp_sales_order SET snapshot = $2 WHERE id = $1', [snapshot.id, legacy]);
  await assert.rejects(undo(treasury, 1), { statusCode: 403 });
  await assert.rejects(undo(remote, 1), { statusCode: 404 });
  await assert.rejects(undo(controller, 1, randomUUID(), alternate.id), { statusCode: 409 });

  const undoKeys = [randomUUID(), randomUUID()];
  const undos = await Promise.allSettled(undoKeys.map(undoKey => undo(controller, 1, undoKey)));
  const undoneIndex = undos.findIndex(result => result.status === 'fulfilled');
  assert.ok(undoneIndex >= 0);
  assert.equal(undos[1 - undoneIndex].status, 'rejected');
  assert.equal(undos[1 - undoneIndex].reason.statusCode, 409);
  const undone = undos[undoneIndex].value;
  assert.deepEqual(await undo(controller, 1, undoKeys[undoneIndex]), undone);
  assert.equal(undone.receipts[0].reconciliation, undefined);
  const [history] = undone.receipts[0].reconciliationHistory;
  assert.equal(history.statementEntryId, correct.id);
  assert.equal(history.matchedBy, controller.id);
  assert.equal(history.unmatchedBy, controller.id);
  assert.equal(history.unmatchReason, 'Vínculo lançado no recebimento errado');
  assert.equal(history.version, 1);
  assert.equal(undone.timeline.at(-1).action, 'unreconcile');
  assert.deepEqual(undone.journal, matched.journal);
  assert.equal((await listBankStatementEntries(db, controller)).find(entry => entry.id === correct.id).matchedSaleId, null);

  const rebound = await bind(controller, snapshot, correct.id);
  assert.equal(rebound.receipts[0].reconciliation.version, 2);
  await assert.rejects(undo(controller, 1), { statusCode: 409 });
  const undoneAgain = await undo(controller, 2);
  assert.equal(undoneAgain.receipts[0].reconciliationHistory.length, 2);
  const linkedElsewhere = await bind(controller, requests[1 - winner].snapshot, correct.id);
  assert.equal(linkedElsewhere.receipts[0].reconciliation.statementEntryId, correct.id);
  assert.equal((await listBankStatementEntries(db, controller)).find(entry => entry.id === correct.id).matchedSaleId, linkedElsewhere.id);
});
