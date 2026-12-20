import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.mjs';
import { migrate } from '../src/platform/store.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('compra corporativa persistida, da requisição à conciliação e ao estorno', { skip: !testUrl }, async t => {
  const schema = `erp_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}`, max: 8 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await Promise.all([migrate(pool), migrate(pool)]);
  const app = buildApp({ pool });
  t.after(() => app.close());

  async function login(personaId) {
    const reply = await app.inject({ method: 'POST', url: '/api/session', payload: { personaId } });
    assert.equal(reply.statusCode, 200, reply.payload);
    return reply.headers['set-cookie'].split(';')[0];
  }

  function post(cookie, url, payload = {}, key = randomUUID()) {
    return app.inject({ method: 'POST', url, payload, headers: { cookie, 'idempotency-key': key } });
  }

  async function expectPurchase(responsePromise, expected = 200) {
    const response = await responsePromise;
    assert.equal(response.statusCode, expected, response.payload);
    return response.json().purchase;
  }

  const anonymous = await app.inject('/api/purchases');
  assert.equal(anonymous.statusCode, 401);
  const [requester, approver, warehouse, accounts, treasury, controller, otherBranch, otherCompany] = await Promise.all(
    ['horizonte-sp-requester', 'horizonte-sp-approver', 'horizonte-sp-warehouse', 'horizonte-sp-accounts',
      'horizonte-sp-treasury', 'horizonte-sp-controller', 'horizonte-mg-requester', 'vertice-pr-requester'].map(login),
  );
  const input = { supplier: 'Fornecedor Sintético', items: [{ sku: 'CAIXA', quantity: 100, unitPriceMinor: 1200 }] };
  const creationKey = randomUUID();
  const repeatedCreates = await Promise.all(Array.from({ length: 4 }, () =>
    expectPurchase(post(requester, '/api/purchases', input, creationKey), 201)));
  const [{ id }] = repeatedCreates;
  assert.ok(repeatedCreates.every(record => record.id === id));
  const conflict = await post(requester, '/api/purchases', { ...input, supplier: 'Outro' }, creationKey);
  assert.equal(conflict.statusCode, 409, conflict.payload);
  const purchaseUrl = `/api/purchases/${id}`;
  for (const cookie of [otherBranch, otherCompany]) {
    assert.equal((await app.inject({ url: purchaseUrl, headers: { cookie } })).statusCode, 404);
    const scoped = await app.inject({ url: '/api/purchases', headers: { cookie } });
    assert.deepEqual(scoped.json().purchases, []);
  }

  const command = (cookie, action, payload) => post(cookie, `${purchaseUrl}/actions/${action}`, payload);
  await expectPurchase(command(requester, 'submit'));
  assert.equal((await command(requester, 'approve')).statusCode, 403);
  await expectPurchase(command(approver, 'approve'));
  await expectPurchase(command(warehouse, 'receive', { receiptId: 'R-80', items: [{ sku: 'CAIXA', quantity: 80 }] }));
  const invoice = { invoiceId: 'NF-SINTETICA', items: [{ sku: 'CAIXA', quantity: 100, unitPriceMinor: 1200 }] };
  const blocked = await expectPurchase(command(accounts, 'invoice', invoice));
  assert.equal(blocked.invoices[0].status, 'BLOCKED');
  const premature = await command(treasury, 'pay', { invoiceId: invoice.invoiceId, paymentId: 'P-1' });
  assert.equal(premature.statusCode, 409, premature.payload);
  const receiptAttempts = await Promise.all(['R-20', 'R-DUP'].map(receiptId =>
    command(warehouse, 'receive', { receiptId, items: [{ sku: 'CAIXA', quantity: 20 }] })));
  assert.deepEqual(receiptAttempts.map(reply => reply.statusCode).sort(), [200, 409]);
  const receiptId = receiptAttempts.find(reply => reply.statusCode === 200).json().purchase.receipts[1].id;

  await expectPurchase(command(controller, 'resolve', { invoiceId: invoice.invoiceId, reason: 'Último lote conferido' }));
  const paid = await expectPurchase(command(treasury, 'pay', { invoiceId: invoice.invoiceId, paymentId: 'P-1' }));
  assert.equal(paid.invoices[0].status, 'PAID');
  await expectPurchase(command(controller, 'reconcile', { paymentId: 'P-1', reference: 'EXTRATO-001' }));
  await expectPurchase(command(controller, 'reverse', { type: 'payment', id: 'P-1', reason: 'Crédito identificado', reference: 'EXTRATO-EST-001' }));
  await expectPurchase(command(controller, 'reverse', { type: 'invoice', id: invoice.invoiceId, reason: 'Nota cancelada em simulação' }));
  await expectPurchase(command(controller, 'reverse', { type: 'receipt', id: receiptId, reason: 'Devolução integral do recebimento' }));
  const final = await expectPurchase(command(controller, 'reverse', { type: 'receipt', id: 'R-80', reason: 'Devolução integral do recebimento' }));
  assert.equal(final.status, 'APPROVED');
  assert.equal(final.invoices[0].status, 'REVERSED');
  assert.equal(final.payments[0].status, 'REVERSED');
  const audit = await pool.query('SELECT action FROM erp_purchase_action WHERE purchase_id = $1 ORDER BY id', [id]);
  assert.deepEqual(audit.rows.map(row => row.action), [
    'create', 'submit', 'approve', 'receive', 'invoice', 'receive', 'resolve', 'pay', 'reconcile', 'reverse', 'reverse', 'reverse', 'reverse',
  ]);

  const { id: secondPurchase } = await expectPurchase(post(requester, '/api/purchases', input), 201);
  const secondCommand = (cookie, action, payload) => post(cookie, `/api/purchases/${secondPurchase}/actions/${action}`, payload);
  await expectPurchase(secondCommand(requester, 'submit'));
  await expectPurchase(secondCommand(approver, 'approve'));
  await expectPurchase(secondCommand(warehouse, 'receive', { receiptId: 'R-100', items: [{ sku: 'CAIXA', quantity: 100 }] }));
  const duplicate = await secondCommand(accounts, 'invoice', invoice);
  assert.equal(duplicate.statusCode, 409, duplicate.payload);
  assert.equal(duplicate.json().code, 'DUPLICATE_REFERENCE');

  const [seller, salesManager, billing] = await Promise.all(
    ['horizonte-sp-sales', 'horizonte-sp-sales_manager', 'horizonte-sp-billing'].map(login),
  );
  const stock = async () => (await app.inject({ url: '/api/stock', headers: { cookie: warehouse } })).json().positions[0];
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 100, reserved: 0 });
  const saleInput = { customer: 'Cliente Sintético', items: [{ sku: 'CAIXA', quantity: 60, unitPriceMinor: 2000 }] };
  async function createSale() {
    const response = await post(seller, '/api/sales', saleInput);
    assert.equal(response.statusCode, 201, response.payload);
    const saleId = response.json().order.id;
    const saleCommand = (cookie, action, payload) => post(cookie, `/api/sales/${saleId}/actions/${action}`, payload);
    assert.equal((await saleCommand(salesManager, 'confirm')).statusCode, 200);
    return saleCommand;
  }
  const salesCommands = await Promise.all([createSale(), createSale()]);
  const allocation = { allocationId: 'AL-1', items: [{ sku: 'CAIXA', positionId: 'principal', quantity: 60, availableQuantity: 9999 }] };
  const allocations = await Promise.all(salesCommands.map(send => send(warehouse, 'allocate', allocation)));
  assert.deepEqual(allocations.map(response => response.statusCode).sort(), [200, 409]);
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 100, reserved: 60 });
  const sale = salesCommands[allocations.findIndex(response => response.statusCode === 200)];
  async function saleAction(cookie, action, payload) {
    const response = await sale(cookie, action, payload);
    assert.equal(response.statusCode, 200, response.payload);
    return response.json().order;
  }
  const secondPurchaseReversal = await secondCommand(controller, 'reverse', { type: 'receipt', id: 'R-100', reason: 'Exercício de bloqueio de estoque' });
  assert.equal(secondPurchaseReversal.statusCode, 409, secondPurchaseReversal.payload);
  assert.equal(secondPurchaseReversal.json().code, 'STOCK_CONFLICT');
  await saleAction(warehouse, 'ship', { shipmentId: 'EXP-1', items: [{ allocationId: 'AL-1', sku: 'CAIXA', positionId: 'principal', quantity: 60 }] });
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 40, reserved: 0 });
  await saleAction(billing, 'invoice', { invoiceId: 'FAT-1', items: [{ shipmentId: 'EXP-1', sku: 'CAIXA', quantity: 60 }] });
  await saleAction(treasury, 'collect', { receiptId: 'RC-1', invoiceId: 'FAT-1' });
  await saleAction(warehouse, 'return', { returnId: 'DEV-1', invoiceId: 'FAT-1', reason: 'Devolução em homologação',
    items: [{ sku: 'CAIXA', shipmentId: 'EXP-1', positionId: 'principal', quantity: 60 }] });
  const refunded = await saleAction(treasury, 'refund', { refundId: 'REEMB-1', returnId: 'DEV-1' });
  assert.equal(refunded.refunds.length, 1);
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 100, reserved: 0 });
  const otherSale = salesCommands[allocations.findIndex(response => response.statusCode === 409)];
  assert.equal((await otherSale(warehouse, 'allocate', allocation)).statusCode, 200);
  const released = await otherSale(warehouse, 'release', { releaseId: 'LIB-1', reason: 'Redução da reserva',
    items: [{ allocationId: 'AL-1', sku: 'CAIXA', positionId: 'principal', quantity: 10 }] });
  assert.equal(released.statusCode, 200, released.payload);
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 100, reserved: 50 });
  const cancelled = await otherSale(salesManager, 'cancel', { reason: 'Cancelamento antes da expedição' });
  assert.equal(cancelled.statusCode, 200, cancelled.payload);
  assert.equal(cancelled.json().order.status, 'CANCELLED');
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 100, reserved: 0 });

  const staticPage = await app.inject('/');
  assert.equal(staticPage.statusCode, 200, staticPage.payload);
  assert.match(staticPage.headers['content-type'], /text\/html/);
  const cnpjValidation = await post(accounts, '/api/localization/cnpj/validate', { cnpj: '04.252.011/0001-10' });
  assert.deepEqual(cnpjValidation.json(), { valid: true });
  const simulation = await post(accounts, '/api/localization/simulations', { country: 'XY', baseMinor: 1000 });
  assert.equal(simulation.statusCode, 200, simulation.payload);
  assert.equal(simulation.json().output.taxMinor, 38);
  const unsupported = await post(accounts, '/api/localization/simulations', { country: 'BR', baseMinor: 1000 });
  assert.equal(unsupported.statusCode, 422, unsupported.payload);
});
