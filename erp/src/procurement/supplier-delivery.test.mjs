import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../platform/store.mjs';
import { applyPurchaseAction } from './index.mjs';
import { exportSupplierDeliveryPerformance, exportSupplierDeliveryWorklist, getSupplierDeliveryPerformance,
  listSupplierDeliveryWorklist } from './supplier-delivery.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'controller', role: 'controller', companyId: 'horizonte', branchId: 'horizonte-sp' };
const window = { from: '2025-12-31', to: '2026-01-03' };

test('prazo de entrega é opcional e altera o pedido com preservação da revisão anterior', () => {
  const requester = { ...actor, id: 'requester', role: 'requester' };
  const items = [{ sku: 'CX', quantity: 3, unitPriceMinor: 100 }];
  const order = { id: randomUUID(), supplier: 'Fornecedor', items };
  assert.throws(() => applyPurchaseAction(null, 'create', { ...order, deliveryDueDate: '2026-02-30' }, requester), { statusCode: 400 });
  const created = applyPurchaseAction(null, 'create', { ...order, deliveryDueDate: '2026-02-28' }, requester);
  const retained = applyPurchaseAction(created, 'amend', { reason: 'Revisar itens', items }, requester);
  assert.equal(retained.deliveryDueDate, '2026-02-28');
  const cleared = applyPurchaseAction(retained, 'amend', { reason: 'Prazo a confirmar', items, deliveryDueDate: null }, requester);
  assert.equal(cleared.deliveryDueDate, undefined);
  assert.equal(cleared.timeline.at(-1).previous.deliveryDueDate, '2026-02-28');
});

test('relatório de entrega exige escopo e limita o intervalo antes de acessar o banco', async () => {
  await assert.rejects(getSupplierDeliveryPerformance(null, { ...actor, role: 'warehouse' }, window), { code: 'SUPPLIER_DELIVERY_ACCESS_DENIED' });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { from: '2025-01-01', to: '2026-01-03' }), { code: 'INVALID_SUPPLIER_DELIVERY_RANGE' });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, supplierId: 'inválido' }), { code: 'INVALID_SUPPLIER_DELIVERY_SUPPLIER' });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, dueFrom: '2026-02-30' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_DUE_RANGE' });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, dueFrom: '2026-01-02', dueTo: '2026-01-01' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_DUE_RANGE' });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, targetStatus: 'NO_TARGET', dueTo: '2026-01-01' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_DUE_RANGE' });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, targetStatus: 'RECEIVED' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_TARGET_STATUS' });
  await assert.rejects(exportSupplierDeliveryPerformance(null, { ...actor, role: 'warehouse' }, window), { code: 'SUPPLIER_DELIVERY_ACCESS_DENIED' });
  await assert.rejects(exportSupplierDeliveryPerformance(null, actor, { ...window, to: '2025-12-30' }), { code: 'INVALID_SUPPLIER_DELIVERY_RANGE' });
  await assert.rejects(exportSupplierDeliveryPerformance(null, actor, { ...window, supplierId: 'inválido' }), { code: 'INVALID_SUPPLIER_DELIVERY_SUPPLIER' });
  await assert.rejects(listSupplierDeliveryWorklist(null, { ...actor, role: 'warehouse' }), { code: 'SUPPLIER_DELIVERY_ACCESS_DENIED' });
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { status: 'OPEN' }), { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_FILTER' });
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { receiptProgress: ['PARTIALLY_RECEIVED'] }),
    { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_RECEIPT_PROGRESS' });
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { limit: '101' }), { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_FILTER' });
  for (const filters of [{ minPendingQuantity: '1' }, { sku: 'A', minPendingQuantity: '2', maxPendingQuantity: '1' },
    { sku: 'A', maxPendingQuantity: '1.5' }, { sku: 'A', minPendingQuantity: '1'.repeat(31) }]) {
    await assert.rejects(listSupplierDeliveryWorklist(null, actor, filters), { code: 'INVALID_SUPPLIER_DELIVERY_PENDING_QUANTITY_RANGE' });
  }
  await assert.rejects(exportSupplierDeliveryWorklist(null, { ...actor, role: 'warehouse' }), { code: 'SUPPLIER_DELIVERY_ACCESS_DENIED' });
  await assert.rejects(exportSupplierDeliveryWorklist(null, actor, { limit: '101' }), { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_FILTER' });
});

test('coorte local por filial calcula tempos, atendimento por SKU e data pactuada a partir dos recebimentos ativos', { skip: !testUrl }, async t => {
  const schema = `erp_supplier_delivery_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await migrate(db);

  const supplierId = randomUUID();
  const item = (sku, quantity) => ({ sku, quantity });
  const receipt = (occurredAt, items, status = 'RECORDED') => ({ occurredAt, items, status });
  async function insert(overrides = {}, companyId = actor.companyId, branchId = actor.branchId) {
    const id = randomUUID();
    const snapshot = { id, supplier: 'Fornecedor cadastrado', supplierPartner: { id: supplierId }, status: 'RECEIVED',
      timeline: [{ action: 'approve', occurredAt: '2026-01-01T02:00:00.000Z' }],
      items: [item('A', 3), item('B', 1)],
      receipts: [receipt('2026-01-01T02:30:00.000Z', [item('B', 1)], 'REVERSED'),
        receipt('2026-01-01T03:00:00.000Z', [item('A', 3)]), receipt('2026-01-02T03:00:00.000Z', [item('B', 1)]),
        receipt('2026-01-03T03:00:00.000Z', [item('B', 1)], 'REVERSED')],
      deliveryDueDate: '2026-01-01', ...overrides };
    await db.query('INSERT INTO erp_purchase (id,company_id,branch_id,snapshot) VALUES ($1,$2,$3,$4)', [id, companyId, branchId, snapshot]);
    return id;
  }
  const late = await insert();
  const onTime = await insert({ deliveryDueDate: '2026-01-02' });
  const incomplete = await insert({ status: 'PARTIALLY_RECEIVED', receipts: [receipt('2026-01-01T03:00:00.000Z', [item('A', 2)])] });
  const undated = await insert({ deliveryDueDate: null, status: 'APPROVED', receipts: [], supplierPartner: undefined, supplier: 'Fornecedor avulso' });
  await insert({ status: 'CANCELLED' });
  await insert({ timeline: [{ action: 'approve', occurredAt: '2025-12-31T02:30:00.000Z' }] });
  await insert({}, 'horizonte', 'horizonte-mg');
  await insert({}, 'vertice', 'vertice-pr');
  const result = await getSupplierDeliveryPerformance(db, actor, window);
  assert.equal(result.timeZone, 'America/Sao_Paulo');
  assert.equal(result.orders.length, 4);
  const orders = new Map(result.orders.map(order => [order.id, order]));
  assert.deepEqual(orders.get(late), { id: late, supplierId, supplierName: 'Fornecedor cadastrado', approvedOn: '2025-12-31',
    deliveryDueDate: '2026-01-01', firstReceiptMinutes: '60', completeReceiptMinutes: '1500', deliveryStatus: 'LATE',
    items: [{ sku: 'A', orderedQuantity: '3', receivedQuantity: '3' }, { sku: 'B', orderedQuantity: '1', receivedQuantity: '1' }] });
  assert.equal(orders.get(onTime).deliveryStatus, 'ON_TIME');
  assert.equal(orders.get(incomplete).deliveryStatus, 'OVERDUE');
  assert.equal(orders.get(incomplete).completeReceiptMinutes, null);
  assert.equal(orders.get(incomplete).items[1].receivedQuantity, '0');
  assert.equal(orders.get(undated).deliveryStatus, 'NO_TARGET');
  assert.equal(orders.get(undated).firstReceiptMinutes, null);
  const bySupplier = await getSupplierDeliveryPerformance(db, actor, { ...window, supplierId });
  assert.equal(bySupplier.orders.length, 3);
  const exported = await exportSupplierDeliveryPerformance(db, actor, { ...window, supplierId: supplierId.toUpperCase() });
  assert.deepEqual(JSON.parse(JSON.stringify(exported)), {
    schemaVersion: 1, ...bySupplier, filters: { ...window, supplierId, limit: 100 },
  });
  assert.deepEqual((await exportSupplierDeliveryPerformance(db, actor, window)).filters, { ...window, supplierId: null, limit: 100 });
  const dueWindow = { ...window, supplierId, dueFrom: '2026-01-01', dueTo: '2026-01-01', targetStatus: 'WITH_TARGET', limit: 1 };
  const dueFirstPage = await getSupplierDeliveryPerformance(db, actor, dueWindow);
  assert.equal(dueFirstPage.total, '2');
  const dueNextPage = await getSupplierDeliveryPerformance(db, actor, { ...dueWindow, cursor: dueFirstPage.nextCursor });
  assert.equal(dueNextPage.total, dueFirstPage.total);
  assert.deepEqual([...dueFirstPage.orders, ...dueNextPage.orders].map(order => order.id).sort(), [late, incomplete].sort());
  assert.deepEqual(await exportSupplierDeliveryPerformance(db, actor, dueWindow), {
    schemaVersion: 1, ...dueFirstPage, filters: dueWindow,
  });
  await assert.rejects(getSupplierDeliveryPerformance(db, actor, { ...dueWindow, cursor: onTime }),
    { code: 'INVALID_SUPPLIER_DELIVERY_CURSOR' });
  const receiptWindow = { ...window, supplierId, lastReceiptFrom: '2026-01-02', lastReceiptTo: '2026-01-02', limit: 1 };
  const receiptFirstPage = await getSupplierDeliveryPerformance(db, actor, receiptWindow);
  const receiptNextPage = await getSupplierDeliveryPerformance(db, actor, { ...receiptWindow, cursor: receiptFirstPage.nextCursor });
  assert.equal(receiptFirstPage.total, '2');
  assert.equal(receiptNextPage.total, '2');
  assert.deepEqual([...receiptFirstPage.orders, ...receiptNextPage.orders].map(order => [order.id, order.lastReceiptOn]).sort(),
    [[late, '2026-01-02'], [onTime, '2026-01-02']].sort());
  assert.deepEqual(await exportSupplierDeliveryPerformance(db, actor, receiptWindow), {
    schemaVersion: 1, ...receiptFirstPage, filters: receiptWindow,
  });
  const reversalWindow = { ...receiptWindow, receiptReversal: 'WITH_REVERSAL' };
  const firstReversed = await getSupplierDeliveryPerformance(db, actor, reversalWindow);
  const nextReversed = await getSupplierDeliveryPerformance(db, actor, { ...reversalWindow, cursor: firstReversed.nextCursor });
  assert.equal(firstReversed.total, '2');
  assert.equal(nextReversed.total, '2');
  assert.deepEqual([...firstReversed.orders, ...nextReversed.orders].map(order => [order.id, order.reversedReceiptCount]).sort(),
    [[late, '2'], [onTime, '2']].sort());
  assert.deepEqual(await exportSupplierDeliveryPerformance(db, actor, reversalWindow), {
    schemaVersion: 1, ...firstReversed, filters: reversalWindow,
  });
  await assert.rejects(getSupplierDeliveryPerformance(db, actor, { ...reversalWindow, cursor: incomplete }),
    { code: 'INVALID_SUPPLIER_DELIVERY_CURSOR' });
  const noReversed = await getSupplierDeliveryPerformance(db, actor, { ...window, supplierId, receiptReversal: 'WITHOUT_REVERSAL' });
  assert.equal(noReversed.total, '1');
  assert.deepEqual(noReversed.orders.map(order => [order.id, order.reversedReceiptCount]), [[incomplete, '0']]);
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, receiptReversal: 'REVERSED' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_RECEIPT_REVERSAL' });
  const earlyReceipt = await getSupplierDeliveryPerformance(db, actor, { ...window, lastReceiptTo: '2026-01-01' });
  assert.deepEqual(earlyReceipt.orders.map(order => [order.id, order.lastReceiptOn]), [[incomplete, '2026-01-01']]);
  await assert.rejects(getSupplierDeliveryPerformance(db, actor, { ...receiptWindow, lastReceiptTo: '2026-01-01' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_LAST_RECEIPT_RANGE' });
  const noTarget = await getSupplierDeliveryPerformance(db, actor, { ...window, targetStatus: 'NO_TARGET' });
  assert.equal(noTarget.total, '1');
  assert.deepEqual(noTarget.orders.map(order => order.id), [undated]);
  const otherBranch = await exportSupplierDeliveryPerformance(db, { ...actor, branchId: 'horizonte-mg' }, window);
  assert.equal(otherBranch.orders.length, 1);
  assert.ok(otherBranch.orders.every(order => !orders.has(order.id)));

  const { rows: [clock] } = await db.query(`SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date::text AS today,
    ((now() AT TIME ZONE 'America/Sao_Paulo')::date + 1)::text AS tomorrow`);
  const today = await insert({ status: 'APPROVED', deliveryDueDate: clock.today,
    receipts: [receipt('2026-01-01T03:00:00.000Z', [item('A', 1)], 'REVERSED')] });
  const tomorrow = await insert({ status: 'PARTIALLY_RECEIVED', deliveryDueDate: clock.tomorrow,
    receipts: [receipt('2026-01-01T02:30:00.000Z', [item('A', 2), item('B', 1)]),
      receipt('2026-01-01T03:00:00.000Z', [item('A', 1)], 'REVERSED')] });
  await insert({ status: 'APPROVED', deliveryDueDate: clock.tomorrow, receipts: [] }, 'horizonte', 'horizonte-mg');
  await insert({ status: 'APPROVED', deliveryDueDate: clock.tomorrow, receipts: [] }, 'vertice', 'vertice-pr');
  const worklist = await listSupplierDeliveryWorklist(db, actor);
  assert.equal(worklist.asOf, clock.today);
  assert.equal(worklist.timeZone, 'America/Sao_Paulo');
  assert.deepEqual(worklist.orders.map(order => [order.id, order.deliveryStatus]),
    [[incomplete, 'OVERDUE'], [today, 'DUE_TODAY'], [tomorrow, 'UPCOMING'], [undated, 'NO_TARGET']]);
  const daysLate = (Date.parse(clock.today) - Date.parse('2026-01-01')) / 86400000;
  assert.deepEqual(worklist.orders.map(order => order.daysOverdue), [daysLate, 0, 0, null]);
  const agedFilter = { sku: 'A', minOverdueDays: String(daysLate), limit: 1 };
  const aged = await listSupplierDeliveryWorklist(db, actor, agedFilter);
  assert.deepEqual(aged.orders.map(order => order.id), [incomplete]);
  assert.deepEqual(aged.skuSummary, { sku: 'A', pendingQuantity: '1', overdueQuantity: '1' });
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { ...agedFilter, minOverdueDays: daysLate + 1 })).orders, []);
  assert.deepEqual((await exportSupplierDeliveryWorklist(db, actor, agedFilter)).filters,
    { sku: 'A', supplierId: null, status: null, minOverdueDays: daysLate, limit: 1 });
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { minOverdueDays: '0' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_OVERDUE_DAYS' });
  const overdueRange = { ...agedFilter, maxOverdueDays: String(daysLate) };
  const matchingOverdue = await listSupplierDeliveryWorklist(db, actor, { sku: 'A', maxOverdueDays: daysLate, limit: 1 });
  assert.deepEqual(matchingOverdue, aged);
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, overdueRange), {
    schemaVersion: 1, ...aged, filters: { supplierId: null, status: null, sku: 'A', limit: 1, minOverdueDays: daysLate, maxOverdueDays: daysLate },
  });
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { maxOverdueDays: daysLate - 1 })).orders, []);
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { minOverdueDays: '2', maxOverdueDays: '1' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_OVERDUE_DAYS' });
  const skuPage = await listSupplierDeliveryWorklist(db, actor, { sku: 'A', limit: 1 });
  assert.deepEqual(skuPage.skuSummary, { sku: 'A', pendingQuantity: '8', overdueQuantity: '1' });
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { sku: 'A', cursor: skuPage.nextCursor, limit: 1 })).skuSummary,
    skuPage.skuSummary);
  const quantityRange = { sku: 'A', minPendingQuantity: '1', maxPendingQuantity: '1', limit: 1 };
  const firstQuantityPage = await listSupplierDeliveryWorklist(db, actor, quantityRange);
  assert.deepEqual(firstQuantityPage.orders.map(order => order.id), [incomplete]);
  assert.deepEqual(firstQuantityPage.skuSummary, { sku: 'A', pendingQuantity: '2', overdueQuantity: '1' });
  const lastQuantityFilters = { ...quantityRange, cursor: firstQuantityPage.nextCursor };
  const lastQuantityPage = await listSupplierDeliveryWorklist(db, actor, lastQuantityFilters);
  assert.deepEqual(lastQuantityPage.orders.map(order => order.id), [tomorrow]);
  assert.deepEqual(lastQuantityPage.skuSummary, firstQuantityPage.skuSummary);
  assert.deepEqual(lastQuantityPage.summary, firstQuantityPage.summary);
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, lastQuantityFilters), {
    schemaVersion: 1, ...lastQuantityPage, filters: { supplierId: null, status: null, ...lastQuantityFilters },
  });
  assert.deepEqual(worklist.summary, [
    { deliveryStatus: 'OVERDUE', orderCount: '1', pendingLineCount: '2' },
    { deliveryStatus: 'DUE_TODAY', orderCount: '1', pendingLineCount: '2' },
    { deliveryStatus: 'UPCOMING', orderCount: '1', pendingLineCount: '1' },
    { deliveryStatus: 'NO_TARGET', orderCount: '1', pendingLineCount: '2' },
  ]);
  assert.deepEqual(worklist.orders[2].items, [
    { sku: 'A', orderedQuantity: '3', receivedQuantity: '2', pendingQuantity: '1' },
  ]);
  assert.equal(worklist.orders[1].receiptProgress, 'AWAITING_FIRST_RECEIPT');
  assert.equal(worklist.orders[1].activeReceiptCount, '0');
  assert.equal(worklist.orders[1].reversedReceiptCount, '1');
  assert.equal(worklist.orders[1].lastReceiptAt, null);
  assert.equal(worklist.orders[2].receiptProgress, 'PARTIALLY_RECEIVED');
  assert.equal(worklist.orders[2].activeReceiptCount, '1');
  assert.equal(worklist.orders[2].reversedReceiptCount, '1');
  assert.equal(new Date(worklist.orders[2].lastReceiptAt).toISOString(), '2026-01-01T02:30:00.000Z');
  const partialFilter = { receiptProgress: 'PARTIALLY_RECEIVED', limit: 1 };
  const firstPartial = await listSupplierDeliveryWorklist(db, actor, partialFilter);
  assert.deepEqual(firstPartial.orders.map(row => row.id), [incomplete]);
  assert.deepEqual(firstPartial.summary, [worklist.summary[0], worklist.summary[2]]);
  const restFilter = { ...partialFilter, cursor: firstPartial.nextCursor };
  const rest = await listSupplierDeliveryWorklist(db, actor, restFilter);
  assert.deepEqual(rest.orders.map(row => row.id), [tomorrow]);
  assert.deepEqual(rest.summary, firstPartial.summary);
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, restFilter), {
    schemaVersion: 1, ...rest, filters: { supplierId: null, status: null, ...restFilter },
  });
  const reversalFilter = { receiptReversal: 'WITH_REVERSAL', limit: 1, sku: 'A' };
  const reversalPage = await listSupplierDeliveryWorklist(db, actor, reversalFilter);
  assert.deepEqual(reversalPage.orders.map(order => order.id), [today]);
  assert.deepEqual(reversalPage.summary, worklist.summary.slice(1, 3));
  assert.deepEqual(reversalPage.skuSummary, { sku: 'A', pendingQuantity: '4', overdueQuantity: '0' });
  const nextReversalFilter = { ...reversalFilter, cursor: reversalPage.nextCursor };
  const nextReversal = await listSupplierDeliveryWorklist(db, actor, nextReversalFilter);
  assert.deepEqual(nextReversal.orders.map(order => order.id), [tomorrow]);
  assert.deepEqual(nextReversal.summary, reversalPage.summary);
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, nextReversalFilter), {
    schemaVersion: 1, ...nextReversal, filters: { supplierId: null, status: null, ...nextReversalFilter },
  });
  const noReversal = await listSupplierDeliveryWorklist(db, actor, { ...partialFilter, receiptReversal: 'WITHOUT_REVERSAL' });
  assert.deepEqual(noReversal.orders.map(order => order.id), [incomplete]);
  assert.deepEqual(noReversal.summary, [worklist.summary[0]]);
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { receiptReversal: 'REVERSED' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_RECEIPT_REVERSAL' });
  const bounded = await listSupplierDeliveryWorklist(db, actor, { supplierId: supplierId.toUpperCase(), limit: '1' });
  assert.deepEqual(bounded.orders, [worklist.orders[0]]);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(bounded.summary, worklist.summary.slice(0, 3));
  const pagedIds = [];
  let cursor;
  do {
    const page = await listSupplierDeliveryWorklist(db, actor, { cursor, limit: 1 });
    assert.deepEqual(page.summary, worklist.summary);
    pagedIds.push(...page.orders.map(order => order.id));
    cursor = page.nextCursor;
  } while (cursor && pagedIds.length <= worklist.orders.length);
  assert.deepEqual(pagedIds, [incomplete, today, tomorrow, undated]);
  const afterUndated = { cursor: `none/${undated}` };
  const lastPage = await listSupplierDeliveryWorklist(db, actor, afterUndated);
  assert.deepEqual(lastPage.orders, []);
  assert.deepEqual(lastPage.summary, worklist.summary);
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, afterUndated), {
    schemaVersion: 1, ...lastPage, filters: { supplierId: null, status: null, limit: 100, ...afterUndated },
  });
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { cursor: `2026-02-30/${incomplete}` }), {
    code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_CURSOR',
  });
  const dueToday = await listSupplierDeliveryWorklist(db, actor, { status: 'DUE_TODAY' });
  assert.deepEqual(dueToday.orders, [worklist.orders[1]]);
  assert.equal(dueToday.truncated, false);
  const dueRange = { dueFrom: clock.today, dueTo: clock.tomorrow, sku: 'A', limit: 1 };
  const dueRangePage = await listSupplierDeliveryWorklist(db, actor, dueRange);
  assert.deepEqual(dueRangePage.orders.map(order => order.id), [today]);
  assert.deepEqual(dueRangePage.summary, worklist.summary.slice(1, 3));
  assert.deepEqual(dueRangePage.skuSummary, { sku: 'A', pendingQuantity: '4', overdueQuantity: '0' });
  const dueRangeNext = { ...dueRange, cursor: dueRangePage.nextCursor };
  const dueRangeFile = await exportSupplierDeliveryWorklist(db, actor, dueRangeNext);
  assert.deepEqual(dueRangeFile.orders.map(order => order.id), [tomorrow]);
  assert.deepEqual(dueRangeFile.summary, dueRangePage.summary);
  assert.deepEqual(dueRangeFile.filters, { supplierId: null, status: null, ...dueRangeNext });
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { dueTo: clock.today, status: 'NO_TARGET' })).orders, []);
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { dueFrom: clock.tomorrow, dueTo: clock.today }),
    { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_DUE_RANGE' });
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { dueTo: '2026-02-30' }),
    { code: 'INVALID_SUPPLIER_DELIVERY_WORKLIST_DUE_RANGE' });
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, {
    supplierId: supplierId.toUpperCase(), limit: '1',
  }), {
    schemaVersion: 1, ...bounded, filters: { supplierId, status: null, limit: 1 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await exportSupplierDeliveryWorklist(db, actor, { status: 'UPCOMING' }))), {
    schemaVersion: 1, ...worklist, orders: [worklist.orders[2]], summary: [worklist.summary[2]],
    filters: { supplierId: null, status: 'UPCOMING', limit: 100 },
  });
  assert.deepEqual((await exportSupplierDeliveryWorklist(db, { ...actor, branchId: 'horizonte-mg' }, { status: 'DUE_TODAY' })).orders, []);
  const selected = await listSupplierDeliveryWorklist(db, actor, { sku: ' B ', status: 'OVERDUE', orderId: incomplete.toUpperCase(), limit: 1 });
  assert.deepEqual(selected, { ...worklist, orders: [worklist.orders[0]], summary: [worklist.summary[0]], truncated: false,
    skuSummary: { sku: 'B', pendingQuantity: '1', overdueQuantity: '1' } });
  assert.equal(selected.orders[0].items.length, 2);
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, { sku: ' B ', status: 'OVERDUE', orderId: incomplete.toUpperCase(), limit: 1 }), {
    schemaVersion: 1, ...selected, filters: { supplierId: null, status: 'OVERDUE', limit: 1, orderId: incomplete, sku: 'B' },
  });
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { orderId: tomorrow, sku: 'B' })).orders, []);
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { orderId: late, sku: 'A' })).orders, []);
  const otherBranchWorklist = await listSupplierDeliveryWorklist(db, { ...actor, branchId: 'horizonte-mg' }, { orderId: incomplete, sku: 'B' });
  assert.deepEqual(otherBranchWorklist.orders, []);
  assert.deepEqual(otherBranchWorklist.summary, []);

  const activity = await listSupplierDeliveryWorklist(db, actor, { receiptActivity: '1', limit: 2 });
  assert.deepEqual(activity.orders.map(order => [order.id, order.receiptActivitySource, order.receiptActivityOn, order.receiptIdleDays]),
    [[incomplete, 'LAST_RECEIPT', '2026-01-01', daysLate], [today, 'APPROVAL', '2025-12-31', daysLate + 1]]);
  assert.deepEqual(activity.summary, worklist.summary);
  const nextActivity = await listSupplierDeliveryWorklist(db, actor, { receiptActivity: '1', limit: 2, cursor: activity.nextCursor });
  assert.deepEqual(nextActivity.orders.map(order => [order.id, order.receiptActivitySource, order.receiptActivityOn, order.receiptIdleDays]),
    [[tomorrow, 'LAST_RECEIPT', '2025-12-31', daysLate + 1], [undated, 'APPROVAL', '2025-12-31', daysLate + 1]]);
  const idleSelection = { sku: 'A', minReceiptIdleDays: daysLate + 1, limit: 2 };
  const idle = await listSupplierDeliveryWorklist(db, actor, idleSelection);
  assert.deepEqual(idle.orders.map(order => order.id), [today, tomorrow]);
  assert.deepEqual(idle.skuSummary, { sku: 'A', pendingQuantity: '7', overdueQuantity: '0' });
  assert.deepEqual(await exportSupplierDeliveryWorklist(db, actor, idleSelection), {
    schemaVersion: 1, ...idle, filters: { supplierId: null, status: null, ...idleSelection },
  });
  const unknownActivity = await insert({ status: 'PARTIALLY_RECEIVED', receipts: [receipt(undefined, [item('A', 1)])] });
  const unknown = (await listSupplierDeliveryWorklist(db, actor, { orderId: unknownActivity, receiptActivity: '1' })).orders[0];
  assert.deepEqual([unknown.receiptActivitySource, unknown.receiptActivityOn, unknown.receiptIdleDays], [null, null, null]);
  assert.deepEqual((await listSupplierDeliveryWorklist(db, actor, { orderId: unknownActivity, minReceiptIdleDays: 0 })).orders, []);
  await assert.rejects(listSupplierDeliveryWorklist(null, actor, { minReceiptIdleDays: '-1' }), { code: 'INVALID_SUPPLIER_RECEIPT_IDLE_DAYS' });

  const capacitySupplier = randomUUID();
  const received = 2 ** 52;
  await Promise.all(Array.from({ length: 101 }, () => insert({
    supplierPartner: { id: capacitySupplier },
    items: [item('A', Number.MAX_SAFE_INTEGER)],
    receipts: [receipt('2026-01-01T03:00:00.000Z', [item('A', received)]),
      receipt('2026-01-02T03:00:00.000Z', [item('A', received + 1)])],
  })));
  const capacityExport = await exportSupplierDeliveryPerformance(db, actor, { ...window, supplierId: capacitySupplier });
  assert.equal(capacityExport.truncated, true);
  assert.equal(capacityExport.orders.length, 100);
  assert.ok(capacityExport.orders.every(order => order.items[0].receivedQuantity === '9007199254740993'));
  const latterScope = { ...window, supplierId: capacitySupplier, cursor: capacityExport.nextCursor };
  assert.equal(latterScope.cursor, capacityExport.orders.at(-1).id);
  const latter = await getSupplierDeliveryPerformance(db, actor, latterScope);
  assert.equal(latter.orders.length, 1);
  assert.equal(latter.truncated, false);
  assert.ok(capacityExport.orders.every(order => order.id !== latter.orders[0].id));
  assert.deepEqual(await exportSupplierDeliveryPerformance(db, actor, latterScope), {
    schemaVersion: 1, ...latter, filters: { ...latterScope, limit: 100 },
  });
  await assert.rejects(getSupplierDeliveryPerformance(db, { ...actor, branchId: 'horizonte-mg' }, latterScope), {
    code: 'INVALID_SUPPLIER_DELIVERY_CURSOR',
  });
  await assert.rejects(getSupplierDeliveryPerformance(null, actor, { ...window, limit: 101 }), {
    code: 'INVALID_SUPPLIER_DELIVERY_LIMIT',
  });
});
