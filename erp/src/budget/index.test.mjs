import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applyPurchaseBudget, approveBudget, createBudget, createCostCenter, listBudgetRegistry } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('orçamento mantém a reserva e o compromisso por revisão e serializa concorrência pelo saldo', { skip: !url }, async t => {
  const schema = `erp_budget_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './020-purchase-budgets.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'budget_manager' };
  const approver = { ...manager, id: 'approver', role: 'budget_approver' };
  const requester = { ...manager, id: 'requester', role: 'requester' };
  const external = { ...approver, companyId: 'other' };
  const remote = { ...manager, branchId: 'other' };
  const costCenter = actor => transaction(db, client => createCostCenter(client, actor, { code: 'OP', name: 'Operação' }));
  const limit = (actor, fields) => transaction(db, client => createBudget(client, actor, fields));
  const approve = (actor, id) => transaction(db, client => approveBudget(client, actor, id, { reason: 'Planejamento aprovado' }));
  const guard = (purchase, action, previous = purchase) => transaction(db, client =>
    applyPurchaseBudget(client, requester, { previous, purchase, action }));
  const balance = async () => (await listBudgetRegistry(db, requester)).budgets[0];

  await assert.rejects(costCenter(requester), { code: 'BUDGET_ACCESS_DENIED' });
  const center = await costCenter(manager);
  await assert.rejects(costCenter(manager), { code: 'DUPLICATE_COST_CENTER' });
  const budgetRef = { costCenterId: center.id, period: '2026-12' };
  await assert.rejects(limit(remote, { ...budgetRef, amountMinor: 100 }), { code: 'COST_CENTER_NOT_FOUND' });
  const draft = await limit(manager, { ...budgetRef, amountMinor: 100 });
  assert.equal(draft.availableMinor, 0);
  await assert.rejects(limit(manager, { ...budgetRef, amountMinor: 100 }), { code: 'DUPLICATE_BUDGET' });
  await assert.rejects(approve({ ...approver, id: manager.id }, draft.id), { code: 'BUDGET_SEGREGATION' });
  await assert.rejects(approve(external, draft.id), { code: 'BUDGET_NOT_FOUND' });

  async function purchase(amount) {
    const record = { id: randomUUID(), revision: 1, currency: 'BRL', budget: budgetRef, totalMinor: amount };
    await guard(record, 'create', null);
    await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [record.id, requester.companyId, requester.branchId, record]);
    return record;
  }

  const first = await purchase(70);
  const second = await purchase(60);
  await assert.rejects(guard(first, 'submit'), { code: 'BUDGET_NOT_APPROVED' });
  await assert.rejects(guard(first, 'approve'), { code: 'PURCHASE_BUDGET_RESERVATION_REQUIRED' });
  await assert.rejects(guard({ ...first, currency: 'USD' }, 'create', null), { code: 'BUDGET_NOT_FOUND' });
  assert.equal((await approve(approver, draft.id)).availableMinor, 100);
  assert.deepEqual(await listBudgetRegistry(db, external), { centers: [], budgets: [] });
  const attempts = await Promise.allSettled([first, second].map(record => guard(record, 'submit')));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'BUDGET_LIMIT_EXCEEDED');
  const winningIndex = attempts.findIndex(result => result.status === 'fulfilled');
  const winner = [first, second][winningIndex];
  const other = [first, second][1 - winningIndex];
  assert.equal((await balance()).reservedMinor, winner.totalMinor);
  await guard(winner, 'approve');
  await guard(winner, 'receive');
  await guard(winner, 'invoice');
  const committed = await balance();
  assert.equal(committed.reservedMinor, 0);
  assert.equal(committed.committedMinor, winner.totalMinor);
  assert.equal(committed.availableMinor, 100 - winner.totalMinor);

  const amendment = { ...winner, revision: 2, totalMinor: 30 };
  await guard(amendment, 'amend', winner);
  await guard(amendment, 'submit');
  await guard(amendment, 'reject');
  await guard(other, 'submit');
  await guard(other, 'cancel');
  assert.equal((await balance()).availableMinor, 100);
  const { rows } = await db.query(
    'SELECT revision, status, committed_by, release_action FROM erp_purchase_budget_allocation WHERE purchase_id = $1 ORDER BY revision',
    [winner.id],
  );
  assert.deepEqual(rows, [
    { revision: 1, status: 'RELEASED', committed_by: requester.id, release_action: 'amend' },
    { revision: 2, status: 'RELEASED', committed_by: null, release_action: 'reject' },
  ]);
});
