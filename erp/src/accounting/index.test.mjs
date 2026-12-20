import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger, listPeriods, postJournalDelta } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'operator', companyId: 'main', branchId: 'sp', role: 'controller' };
const manager = { ...actor, role: 'accounting_manager' };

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
  assert.equal((await listLedger(pool, actor, { period: '2026-04' })).entries[0].occurredAt, old.occurredAt);
  assert.equal((await listLedger(pool, { ...actor, branchId: 'mg' }, { period: '2026-04' })).entries[0].sourceReference, 'NF001');
  assert.deepEqual(await listLedger(pool, { ...actor, companyId: 'other', branchId: 'pr' }, { period: '2026-04' }),
    { entries: [], balances: [] });

  const added = post('J-2', 'BRL', 2);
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

  await withTransaction(pool, client => changePeriod(client, manager,
    { period: '2026-04', action: 'reopen', reason: 'Ajuste documentado' }));
  await withTransaction(pool, client => postJournalDelta(client, actor, changed));
  const report = await listLedger(pool, actor, { period: '2026-04' });
  assert.equal(report.entries.length, 2);
  assert.deepEqual(report.balances.find(line => line.account === 'INVENTORY'), {
    currency: 'BRL', account: 'INVENTORY', creditMinor: '0', debitMinor: '9007199254740993', netMinor: '9007199254740993',
  });
  await assert.rejects(pool.query("UPDATE erp_ledger_entry SET source_type = 'other'"), /append-only/);
  const audit = await pool.query('SELECT action, reason FROM erp_accounting_period_action ORDER BY id');
  assert.deepEqual(audit.rows, [
    { action: 'close', reason: 'Conciliação do piloto' }, { action: 'reopen', reason: 'Ajuste documentado' },
  ]);
});
