import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.mjs';
import { migrate } from '../src/platform/store.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('a conferência bancária da nota cruza os pagamentos com o extrato atual da filial', { skip: !testUrl }, async t => {
  const schema = `erp_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  const app = buildApp({ pool });
  t.after(async () => {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await migrate(pool);

  async function login(personaId) {
    const response = await app.inject({ method: 'POST', url: '/api/session', payload: { personaId } });
    assert.equal(response.statusCode, 200, response.payload);
    return response.headers['set-cookie'].split(';')[0];
  }

  async function post(cookie, url, payload, statusCode = 200) {
    const response = await app.inject({ method: 'POST', url, payload, headers: { cookie, 'idempotency-key': randomUUID() } });
    assert.equal(response.statusCode, statusCode, response.payload);
    return response.json();
  }

  const [requester, approver, warehouse, accounts, treasury, controller, otherBranch, otherCompany] = await Promise.all(
    ['horizonte-sp-requester', 'horizonte-sp-approver', 'horizonte-sp-warehouse', 'horizonte-sp-accounts',
      'horizonte-sp-treasury', 'horizonte-sp-controller', 'horizonte-mg-controller', 'vertice-pr-controller'].map(login),
  );
  const items = [{ sku: 'CAIXA', quantity: 3, unitPriceMinor: 1000 }];
  const { purchase } = await post(requester, '/api/purchases', { supplier: 'Fornecedor de teste', items }, 201);
  const purchasePath = `/api/purchases/${purchase.id}`;
  const invoiceId = 'NF-EXTRATO';
  const path = `${purchasePath}/invoices/bank-coverage?invoiceId=${invoiceId}`;
  const action = (actor, name, payload = {}) => post(actor, `${purchasePath}/actions/${name}`, payload);
  const get = (cookie, url = path) => app.inject({ url, headers: { cookie } });
  async function report(cookie = controller) {
    const response = await get(cookie);
    assert.equal(response.statusCode, 200, response.payload);
    return response.json();
  }

  assert.equal((await app.inject(path)).statusCode, 401);
  assert.equal((await get(requester)).statusCode, 403);
  for (const cookie of [otherBranch, otherCompany]) assert.equal((await get(cookie)).statusCode, 404);
  assert.equal((await get(controller)).statusCode, 404);
  await action(requester, 'submit');
  await action(approver, 'approve');
  await action(warehouse, 'receive', { receiptId: 'RC-EXTRATO', items: [{ sku: 'CAIXA', quantity: 3 }] });
  await action(accounts, 'invoice', { invoiceId, items });
  assert.deepEqual((await report()).records, []);
  const paymentDates = new Map();
  for (const paymentId of ['P-INTERNO', 'P-REFERENCIA', 'P-PENDENTE']) {
    const { purchase: paid } = await action(treasury, 'pay', { paymentId, invoiceId, amountMinor: 1000 });
    paymentDates.set(paymentId, new Date(paid.payments.find(row => row.id === paymentId).occurredAt).toISOString().slice(0, 10));
  }
  await action(controller, 'reconcile', { paymentId: 'P-REFERENCIA', reference: 'REFERENCIA-EXTERNA' });
  const { imported } = await post(treasury, '/api/bank/statements', { accountCode: 'TES-01', accountLabel: 'Conta de teste',
    entries: [{ reference: 'P-INTERNO', currency: 'BRL', amountMinor: 1000, direction: 'DEBIT', postedOn: '2026-12-20' }] }, 201);
  const [{ id: statementEntryId }] = imported.entries;
  await action(controller, 'reconcile', { paymentId: 'P-INTERNO', statementEntryId });

  const verified = await report(treasury);
  assert.deepEqual(verified.summary, ['MATCHED', 'REFERENCE_ONLY', 'UNMATCHED'].map(status =>
    ({ status, count: 1, amountMinor: '1000' })));
  assert.deepEqual(verified.records[0], { paymentId: 'P-INTERNO', paymentStatus: 'RECONCILED', amountMinor: '1000',
    paymentOn: paymentDates.get('P-INTERNO'), status: 'MATCHED', issues: [], statementEntryId, linkedStatementId: statementEntryId,
    statement: { id: statementEntryId, amountMinor: '1000', currency: 'BRL', direction: 'DEBIT', postedOn: '2026-12-20' } });
  const download = await get(controller, `${path}&download=1`);
  assert.equal(download.headers['cache-control'], 'private, no-store');
  assert.equal(download.headers['content-disposition'], 'attachment; filename="conferencia-bancaria-nota-compra.json"');
  assert.deepEqual(download.json(), verified);
  const pendingResponse = await get(controller, `${path}&status=UNMATCHED`);
  assert.equal(pendingResponse.statusCode, 200, pendingResponse.payload);
  const pending = pendingResponse.json();
  assert.deepEqual(pending.summary, verified.summary);
  assert.deepEqual(pending.filters, { status: 'UNMATCHED' });
  assert.deepEqual(pending.selection, { count: 1, amountMinor: '1000' });
  assert.deepEqual(pending.records.map(row => row.paymentId), ['P-PENDENTE']);
  const pendingOn = paymentDates.get('P-PENDENTE');
  const pendingDate = await get(controller, `${path}&status=UNMATCHED&paymentFrom=${pendingOn}&paymentTo=${pendingOn}`);
  assert.equal(pendingDate.statusCode, 200, pendingDate.payload);
  assert.deepEqual(pendingDate.json().records, pending.records);
  assert.equal((await get(controller, `${path}&status=OTHER`)).json().code, 'INVALID_PURCHASE_INVOICE_BANK_STATUS');
  assert.equal((await get(controller, `${path}&issue=OTHER`)).json().code, 'INVALID_PURCHASE_INVOICE_BANK_ISSUE');

  const paymentResponse = await get(controller, `${path}&paymentId=%20P-REFERENCIA%20`);
  assert.equal(paymentResponse.statusCode, 200, paymentResponse.payload);
  assert.deepEqual(paymentResponse.json(), { ...verified, filters: { paymentId: 'P-REFERENCIA' },
    selection: { count: 1, amountMinor: '1000' }, records: [verified.records[1]] });
  const dateFilters = { postedFrom: '2026-12-20', postedTo: '2026-12-20' };
  const datedPath = `${path}&${new URLSearchParams(dateFilters)}`;
  const dated = await get(controller, datedPath);
  assert.equal(dated.statusCode, 200, dated.payload);
  assert.deepEqual(dated.json(), { ...verified, filters: dateFilters,
    selection: { count: 1, amountMinor: '1000' }, records: [verified.records[0]] });
  assert.deepEqual((await get(controller, `${datedPath}&download=1`)).json(), dated.json());
  const amountPath = `${path}&minAmountMinor=1000&maxAmountMinor=1000&limit=2`;
  const amountResponse = await get(controller, amountPath);
  assert.equal(amountResponse.statusCode, 200, amountResponse.payload);
  const amountFirst = amountResponse.json();
  assert.deepEqual(amountFirst.filters, { minAmountMinor: '1000', maxAmountMinor: '1000', limit: 2 });
  assert.deepEqual(amountFirst.selection, { count: 3, amountMinor: '3000' });
  assert.deepEqual(amountFirst.records, verified.records.slice(0, 2));
  assert.ok(amountFirst.nextCursor);
  const amountNextPath = `${amountPath}&cursor=${encodeURIComponent(amountFirst.nextCursor)}`;
  const amountNext = (await get(controller, amountNextPath)).json();
  assert.deepEqual(amountNext.records, verified.records.slice(2));
  assert.deepEqual(amountNext.selection, amountFirst.selection);
  assert.deepEqual(amountNext.summary, verified.summary);
  assert.equal(amountNext.nextCursor, null);
  assert.deepEqual((await get(controller, `${amountNextPath}&download=1`)).json(), amountNext);
  const invalidCursor = Buffer.from(JSON.stringify([purchase.id, 'OUTRA-NOTA', 'P-REFERENCIA'])).toString('base64url');
  for (const [suffix, code] of [['minAmountMinor=2000&maxAmountMinor=999', 'AMOUNT_RANGE'], ['minAmountMinor=1%0A', 'AMOUNT_RANGE'],
    ['limit=101', 'LIMIT'], [`cursor=${invalidCursor}`, 'CURSOR']]) {
    const invalid = await get(controller, `${path}&${suffix}`);
    assert.equal(invalid.statusCode, 400, invalid.payload);
    assert.equal(invalid.json().code, `INVALID_PURCHASE_INVOICE_BANK_${code}`);
  }
  for (const suffix of ['paymentId=P', 'postedFrom=2026-12-21', 'postedTo=2026-12-19', 'postedFrom=2026-12-20&status=REFERENCE_ONLY']) {
    const excluded = await get(controller, `${path}&${suffix}`);
    assert.equal(excluded.statusCode, 200, excluded.payload);
    assert.deepEqual(excluded.json().selection, { count: 0, amountMinor: '0' });
  }
  for (const suffix of ['postedFrom=2026-02-29', 'postedFrom=2026-12-21&postedTo=2026-12-20']) {
    assert.equal((await get(controller, `${path}&${suffix}`)).json().code, 'INVALID_PURCHASE_INVOICE_BANK_POSTED_RANGE');
  }
  for (const suffix of ['paymentId=%20', 'paymentId=P-INTERNO&paymentId=P-REFERENCIA', `paymentId=${'X'.repeat(121)}`]) {
    assert.equal((await get(controller, `${path}&${suffix}`)).json().code, 'INVALID_PURCHASE_INVOICE_BANK_PAYMENT_ID');
  }

  await pool.query('UPDATE erp_bank_statement_entry SET amount_minor = 999 WHERE id = $1', [statementEntryId]);
  const divergent = (await report()).records[0];
  assert.equal(divergent.status, 'DIVERGENT');
  assert.deepEqual(divergent.issues, ['AMOUNT_MISMATCH']);
  const divergentPath = `${path}&status=DIVERGENT&issue=AMOUNT_MISMATCH`;
  const selected = await get(controller, divergentPath);
  assert.equal(selected.statusCode, 200, selected.payload);
  assert.deepEqual(selected.json(), { ...await report(), filters: { status: 'DIVERGENT', issue: 'AMOUNT_MISMATCH' },
    selection: { count: 1, amountMinor: '1000' }, records: [divergent] });
  assert.deepEqual((await get(controller, `${divergentPath}&download=1`)).json(), selected.json());
  const datedDivergent = await get(controller, `${divergentPath}&postedFrom=2026-12-20&paymentId=P-INTERNO`);
  assert.equal(datedDivergent.statusCode, 200, datedDivergent.payload);
  assert.deepEqual(datedDivergent.json().records, [divergent]);
  assert.deepEqual((await get(controller, `${divergentPath}&minAmountMinor=1000&maxAmountMinor=1000`)).json().records, [divergent]);
  assert.deepEqual((await get(controller, `${divergentPath}&maxAmountMinor=999`)).json().records, []);
  assert.deepEqual((await get(controller, `${path}&minAmountMinor=9007199254740993`)).json().records, []);
  const empty = (await get(controller, `${path}&issue=LINK_MISMATCH`)).json();
  assert.deepEqual(empty.selection, { count: 0, amountMinor: '0' });
  assert.deepEqual(empty.records, []);
  await pool.query('UPDATE erp_bank_statement_entry SET amount_minor = 1000 WHERE id = $1', [statementEntryId]);
  const setReference = id => pool.query(`UPDATE erp_purchase
    SET snapshot = jsonb_set(snapshot, '{payments,0,reconciliation,bankStatement,id}', to_jsonb($2::text)) WHERE id = $1`,
  [purchase.id, id]);
  for (const wrongId of [randomUUID(), `${statementEntryId}\n`]) {
    await setReference(wrongId);
    assert.deepEqual((await report()).records[0].issues, ['STATEMENT_MISSING', 'LINK_MISMATCH']);
  }
  const issueBreakdownPath = `${path}&issueBreakdown=1&issue=STATEMENT_MISSING&limit=1`;
  const issueBreakdown = await get(controller, issueBreakdownPath);
  assert.equal(issueBreakdown.statusCode, 200, issueBreakdown.payload);
  assert.deepEqual(issueBreakdown.json().records.map(row => row.paymentId), ['P-INTERNO']);
  assert.deepEqual(issueBreakdown.json().issueSummary, [
    { issue: 'STATEMENT_MISSING', count: 1, amountMinor: '1000' },
    { issue: 'LINK_MISMATCH', count: 1, amountMinor: '1000' },
  ]);
  assert.deepEqual((await get(controller, `${issueBreakdownPath}&download=1`)).json(), issueBreakdown.json());
  assert.deepEqual((await get(controller, `${issueBreakdownPath}&maxAmountMinor=999`)).json().issueSummary, []);
  await setReference(statementEntryId);

  await action(controller, 'unreconcile', { paymentId: 'P-INTERNO', statementEntryId, version: 1, reason: 'Revisão documental' });
  const reopened = (await report()).records[0];
  assert.equal(reopened.status, 'UNMATCHED');
  assert.equal(reopened.statement, null);
  await action(controller, 'reconcile', { paymentId: 'P-INTERNO', statementEntryId });
  await action(controller, 'reverse', { type: 'payment', id: 'P-INTERNO', reason: 'Pagamento estornado', reference: 'CONTRALANCAMENTO-EXTERNO' });
  const reversed = (await report()).records[0];
  assert.equal(reversed.status, 'REVERSED');
  assert.equal(reversed.statement.id, statementEntryId);
  assert.deepEqual(reversed.issues, []);
});
