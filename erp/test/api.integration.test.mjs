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
  const app = buildApp({ pool, operationalMetricsRetentionDays: '14' });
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
  for (const asset of ['demand-backtest.js', 'maintenance-deadlines.js', 'inventory-adjustment-review.js', 'production-lot-stock-queue.js',
    'maintenance-plan-coverage.js', 'maintenance-order-worklist.js', 'supplier-delivery-worklist.js', 'production-route-worklist.js',
    'purchase-receipt-review.js', 'stock-location-coverage.js',
    'project-indirect-costs.js', 'service-escalation-queue.js', 'transferred-lot-trace.js', 'hr-staffing-summary.js',
    'project-milestone-deadlines.js', 'sales-returns-review.js', 'milestone-acceptance.js', 'control-check-queue.js',
    'custody-issues.js', 'control-test-schedules.js', 'carrier-performance.js', 'transport-load-deadlines.js', 'custody-issue-reversals.js',
    'control-test-recurrences.js', 'project-financial-overview.js', 'project-budget-revisions.js', 'custody-reconciliation.js',
    'rollout-evidence-bundle.js', 'maintenance-part-cost-evidence.js', 'purchase-quarantine-sampling.js',
    'rollout-evidence-attestations.js', 'maintenance-part-cost-basis.js', 'purchase-quarantine-sampling-report.js',
    'maintenance-part-posting-preview.js', 'supplier-corrective-actions.js', 'maintenance-part-account-mappings.js', 'rollout-attestation-worklist.js',
    'maintenance-part-posting-drafts.js', 'supplier-corrective-action-summary.js']) {
    const module = await app.inject(`/${asset}`);
    assert.equal(module.statusCode, 200, module.payload);
    assert.match(module.headers['content-type'], /^text\/javascript/);
  }
  const [requester, approver, warehouse, accounts, treasury, controller, otherBranch, otherCompany] = await Promise.all(
    ['horizonte-sp-requester', 'horizonte-sp-approver', 'horizonte-sp-warehouse', 'horizonte-sp-accounts',
      'horizonte-sp-treasury', 'horizonte-sp-controller', 'horizonte-mg-requester', 'vertice-pr-requester'].map(login),
  );
  const input = { supplier: 'Fornecedor Sintético', deliveryDueDate: '2099-12-31', items: [{ sku: 'CAIXA', quantity: 100, unitPriceMinor: 1200 }] };
  const creationKey = randomUUID();
  const repeatedCreates = await Promise.all(Array.from({ length: 4 }, () =>
    expectPurchase(post(requester, '/api/purchases', input, creationKey), 201)));
  const [{ id }] = repeatedCreates;
  assert.ok(repeatedCreates.every(record => record.id === id));
  const conflict = await post(requester, '/api/purchases', { ...input, supplier: 'Outro' }, creationKey);
  assert.equal(conflict.statusCode, 409, conflict.payload);
  const purchaseUrl = `/api/purchases/${id}`;
  const receiptReviewPath = `${purchaseUrl}/receipt-review`;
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
  await get(receiptReviewPath, otherBranch, 404);
  const receiptReview = await get(receiptReviewPath, warehouse);
  assert.deepEqual(receiptReview.items.find(row => row.sku === 'CAIXA'), {
    sku: 'CAIXA', orderedQuantity: '100', receivedQuantity: '80', reversedQuantity: '0', pendingQuantity: '20',
  });
  const receiptAmounts = await get(`${receiptReviewPath}?sku=CAIXA&amounts=1`, warehouse);
  assert.deepEqual(receiptAmounts.amountReview.map(row => row.sku), ['CAIXA']);
  assert.deepEqual((await get(`${receiptReviewPath}/export?sku=CAIXA&amounts=1`, warehouse)).amountReview, receiptAmounts.amountReview);
  const supplierWorklistPath = '/api/procurement/supplier-delivery/worklist?status=UPCOMING';
  await get(supplierWorklistPath, requester, 403);
  const supplierWorklist = await get(supplierWorklistPath, controller);
  const pendingDelivery = supplierWorklist.orders.find(order => order.id === id);
  assert.equal(pendingDelivery.daysOverdue, 0);
  assert.deepEqual((await get(`${supplierWorklistPath}&orderId=${id}&minOverdueDays=1`, controller)).orders, []);
  assert.deepEqual(pendingDelivery.items, [{ sku: 'CAIXA', orderedQuantity: '100', receivedQuantity: '80', pendingQuantity: '20' }]);
  assert.equal(pendingDelivery.receiptProgress, 'PARTIALLY_RECEIVED');
  assert.equal(pendingDelivery.activeReceiptCount, '1');
  assert.equal(pendingDelivery.reversedReceiptCount, '0');
  assert.ok(Date.parse(pendingDelivery.lastReceiptAt));
  const receiptIdleQuery = `&orderId=${id}&minReceiptIdleDays=0`;
  const receiptIdlePage = await get(`${supplierWorklistPath}${receiptIdleQuery}`, controller);
  assert.equal(receiptIdlePage.orders[0].receiptActivitySource, 'LAST_RECEIPT');
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(receiptIdlePage.orders[0].receiptActivityOn));
  assert.ok(Number.isInteger(receiptIdlePage.orders[0].receiptIdleDays));
  const awaitingFirstReceipt = await get(`${supplierWorklistPath}&orderId=${id}&receiptProgress=AWAITING_FIRST_RECEIPT`, controller);
  assert.deepEqual(awaitingFirstReceipt.orders, []);
  const supplierDeliveryExportPath = '/api/procurement/supplier-delivery/worklist/export?status=UPCOMING';
  await get(supplierDeliveryExportPath, requester, 403);
  assert.deepEqual(await get(`${supplierDeliveryExportPath}${receiptIdleQuery}`, controller), {
    schemaVersion: 1, ...receiptIdlePage, filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id, minReceiptIdleDays: 0 },
  });
  const supplierDeliveryDownload = await app.inject({ url: supplierDeliveryExportPath, headers: { cookie: controller } });
  assert.equal(supplierDeliveryDownload.statusCode, 200, supplierDeliveryDownload.payload);
  assert.equal(supplierDeliveryDownload.headers['content-disposition'], 'attachment; filename="fila-entregas-fornecedores.json"');
  assert.equal(supplierDeliveryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(supplierDeliveryDownload.json(), { schemaVersion: 1, ...supplierWorklist,
    filters: { supplierId: null, status: 'UPCOMING', limit: 100 } });
  const deliveryDelayQuery = `&orderId=${id}&maxOverdueDays=10`;
  const deliveryDelayPage = await get(`${supplierWorklistPath}${deliveryDelayQuery}`, controller);
  assert.deepEqual(deliveryDelayPage.orders, []);
  assert.deepEqual(await get(`${supplierDeliveryExportPath}${deliveryDelayQuery}`, controller), {
    schemaVersion: 1, ...deliveryDelayPage, filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id, maxOverdueDays: 10 },
  });
  const dueDeliveryQuery = `&orderId=${id}&dueFrom=${pendingDelivery.deliveryDueDate}&dueTo=${pendingDelivery.deliveryDueDate}`;
  const dueDelivery = await get(`${supplierWorklistPath}${dueDeliveryQuery}`, controller);
  assert.deepEqual(dueDelivery.orders, [pendingDelivery]);
  assert.deepEqual(await get(`${supplierDeliveryExportPath}${dueDeliveryQuery}`, controller), {
    schemaVersion: 1, ...dueDelivery, filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id,
      dueFrom: pendingDelivery.deliveryDueDate, dueTo: pendingDelivery.deliveryDueDate },
  });
  const supplierAfter = `${pendingDelivery.deliveryDueDate}/${id}`;
  const supplierAfterQuery = `&orderId=${id}&cursor=${encodeURIComponent(supplierAfter)}`;
  const supplierNextPage = await get(`${supplierWorklistPath}${supplierAfterQuery}`, controller);
  assert.deepEqual(supplierNextPage.orders, []);
  assert.deepEqual(supplierNextPage.summary, [{ deliveryStatus: 'UPCOMING', orderCount: '1', pendingLineCount: '1' }]);
  assert.deepEqual(await get(`${supplierDeliveryExportPath}${supplierAfterQuery}`, controller), {
    schemaVersion: 1, ...supplierNextPage, filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id, cursor: supplierAfter },
  });
  const selectedDeliveryFilters = new URLSearchParams({ orderId: id.toUpperCase(), sku: 'CAIXA' });
  const selectedDeliveryQueue = await get(`${supplierWorklistPath}&${selectedDeliveryFilters}`, controller);
  assert.deepEqual(selectedDeliveryQueue.orders, [pendingDelivery]);
  assert.deepEqual(selectedDeliveryQueue.skuSummary, { sku: 'CAIXA', pendingQuantity: '20', overdueQuantity: '0' });
  assert.deepEqual(await get(`${supplierDeliveryExportPath}&${selectedDeliveryFilters}`, controller), {
    schemaVersion: 1, ...selectedDeliveryQueue, filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id, sku: 'CAIXA' },
  });
  const partialDeliveryFilter = `${selectedDeliveryFilters}&receiptProgress=PARTIALLY_RECEIVED`;
  assert.deepEqual(await get(`${supplierDeliveryExportPath}&${partialDeliveryFilter}`, controller), {
    schemaVersion: 1, ...selectedDeliveryQueue,
    filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id, sku: 'CAIXA', receiptProgress: 'PARTIALLY_RECEIVED' },
  });
  assert.deepEqual((await get(`${supplierWorklistPath}&orderId=${id}&sku=OUTRO`, controller)).orders, []);
  const invoice = { invoiceId: 'NF-SINTETICA', items: [{ sku: 'CAIXA', quantity: 100, unitPriceMinor: 1200 }] };
  const blocked = await expectPurchase(command(accounts, 'invoice', invoice));
  assert.equal(blocked.invoices[0].status, 'BLOCKED');
  const invoiceReadinessPath = `${purchaseUrl}/invoices/release-readiness?invoiceId=NF-SINTETICA`;
  await get(invoiceReadinessPath, otherBranch, 404);
  const invoiceReadiness = await get(invoiceReadinessPath, accounts);
  assert.equal(invoiceReadiness.status, 'INSUFFICIENT_RECEIPTS');
  assert.deepEqual(invoiceReadiness.currentIssues, [{ code: 'QUANTITY', sku: 'CAIXA', expected: '80', actual: '100' }]);
  const detailedInvoiceReadiness = await get(`${invoiceReadinessPath}&detail=1`, accounts);
  assert.deepEqual(detailedInvoiceReadiness.items, [{ sku: 'CAIXA', receivedQuantity: '80', invoicedQuantity: '0',
    availableQuantity: '80', invoiceQuantity: '100', shortageQuantity: '20' }]);
  assert.deepEqual(await get(`${invoiceReadinessPath}&detail=1&download=1`, accounts), detailedInvoiceReadiness);
  const invoiceReadinessFile = await app.inject({ url: `${invoiceReadinessPath}&download=1`, headers: { cookie: accounts } });
  assert.equal(invoiceReadinessFile.headers['content-disposition'], 'attachment; filename="conferencia-liberacao-nota-compra.json"');
  assert.deepEqual(invoiceReadinessFile.json(), invoiceReadiness);
  const blockedReceiptReview = await get(receiptReviewPath, accounts);
  const blockedInvoiceReview = blockedReceiptReview.invoiceReview;
  const receiptReviewExportPath = `${receiptReviewPath}/export`;
  await get(receiptReviewExportPath, otherBranch, 404);
  const receiptReviewDownload = await app.inject({ url: receiptReviewExportPath, headers: { cookie: accounts } });
  assert.equal(receiptReviewDownload.statusCode, 200, receiptReviewDownload.payload);
  assert.equal(receiptReviewDownload.headers['content-disposition'], 'attachment; filename="conferencia-recebimentos-compra.json"');
  assert.equal(receiptReviewDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(receiptReviewDownload.json(), { schemaVersion: 1, purchaseId: id, ...blockedReceiptReview });
  const skuReceiptReview = await get(`${receiptReviewPath}?sku=CAIXA`, accounts);
  assert.deepEqual(skuReceiptReview.filters, { sku: 'CAIXA' });
  assert.deepEqual(skuReceiptReview.items.map(row => row.sku), ['CAIXA']);
  assert.deepEqual(await get(`${receiptReviewExportPath}?sku=CAIXA`, accounts), { schemaVersion: 1, purchaseId: id, ...skuReceiptReview });
  const invoiceIssueQuery = '?sku=CAIXA&invoiceStatus=BLOCKED&invoiceIssue=QUANTITY';
  const issueReceiptReview = await get(`${receiptReviewPath}${invoiceIssueQuery}`, accounts);
  assert.deepEqual(issueReceiptReview, { ...skuReceiptReview, filters: { sku: 'CAIXA', invoiceStatus: 'BLOCKED', invoiceIssue: 'QUANTITY' } });
  assert.deepEqual(await get(`${receiptReviewExportPath}${invoiceIssueQuery}`, accounts), { schemaVersion: 1, purchaseId: id, ...issueReceiptReview });
  assert.deepEqual((await get(`${receiptReviewPath}?sku=CAIXA&invoiceIssue=NONE`, accounts)).invoiceReview.invoices, []);
  assert.equal((await get(`${receiptReviewPath}?invoiceIssue=INVALID`, accounts, 400)).code, 'INVALID_PURCHASE_RECEIPT_REVIEW_INVOICE_ISSUE');
  await get(`${receiptReviewPath}?sku=CAIXA`, otherBranch, 404);
  assert.equal((await get(`${receiptReviewPath}?sku=%00`, accounts, 400)).code, 'INVALID_PURCHASE_RECEIPT_REVIEW_SKU');
  const postedInvoiceFilter = '?sku=CAIXA&invoiceStatus=ACTIVE';
  const postedOnlyReceiptReview = await get(`${receiptReviewPath}${postedInvoiceFilter}`, accounts);
  assert.deepEqual(postedOnlyReceiptReview.filters, { sku: 'CAIXA', invoiceStatus: 'ACTIVE' });
  assert.deepEqual(postedOnlyReceiptReview.invoiceReview, { ...skuReceiptReview.invoiceReview, invoices: [] });
  assert.deepEqual(postedOnlyReceiptReview.receipts, skuReceiptReview.receipts);
  assert.deepEqual(await get(`${receiptReviewExportPath}${postedInvoiceFilter}`, accounts),
    { schemaVersion: 1, purchaseId: id, ...postedOnlyReceiptReview });
  await get(`${receiptReviewExportPath}${postedInvoiceFilter}`, otherBranch, 404);
  const purchaseDocumentFilters = { receiptId: 'R-80', receiptStatus: 'RECORDED', invoiceId: 'NF-SINTETICA', invoiceStatus: 'BLOCKED' };
  const purchaseDocumentQuery = new URLSearchParams(purchaseDocumentFilters);
  const purchaseDocumentReview = await get(`${receiptReviewPath}?${purchaseDocumentQuery}`, accounts);
  assert.deepEqual(purchaseDocumentReview, { ...blockedReceiptReview, filters: purchaseDocumentFilters });
  assert.deepEqual(await get(`${receiptReviewExportPath}?${purchaseDocumentQuery}`, accounts),
    { schemaVersion: 1, purchaseId: id, ...purchaseDocumentReview });
  await get(`${receiptReviewPath}?${purchaseDocumentQuery}`, otherBranch, 404);
  const receiptRecordedDay = purchaseDocumentReview.receipts[0].occurredAt.slice(0, 10);
  const receiptDateQuery = `${purchaseDocumentQuery}&from=${receiptRecordedDay}&to=${receiptRecordedDay}`;
  const datedReceiptReview = await get(`${receiptReviewPath}?${receiptDateQuery}`, accounts);
  assert.deepEqual(datedReceiptReview.items, purchaseDocumentReview.items);
  assert.deepEqual(datedReceiptReview.receipts, purchaseDocumentReview.receipts);
  assert.deepEqual(await get(`${receiptReviewExportPath}?${receiptDateQuery}`, accounts),
    { schemaVersion: 1, purchaseId: id, ...datedReceiptReview });
  const purchaseTimelinePath = `${purchaseUrl}/timeline/export`;
  await get(purchaseTimelinePath, otherBranch, 404);
  await get(purchaseTimelinePath, otherCompany, 404);
  const { purchase: purchaseWithTimeline } = await get(purchaseUrl, accounts);
  const purchaseTimelineDownload = await app.inject({ url: purchaseTimelinePath, headers: { cookie: accounts } });
  assert.equal(purchaseTimelineDownload.statusCode, 200, purchaseTimelineDownload.payload);
  assert.equal(purchaseTimelineDownload.headers['content-disposition'], 'attachment; filename="historico-compra.json"');
  assert.equal(purchaseTimelineDownload.headers['cache-control'], 'private, no-store');
  const approvalEvidence = purchaseWithTimeline.timeline.find(event => event.action === 'approve');
  assert.ok(approvalEvidence.actorId);
  assert.deepEqual(approvalEvidence.reviewedPurchase, { revision: purchaseWithTimeline.revision, supplier: purchaseWithTimeline.supplier,
    currency: purchaseWithTimeline.currency, totalMinor: purchaseWithTimeline.totalMinor });
  assert.deepEqual(purchaseTimelineDownload.json(), {
    schemaVersion: 1, purchaseId: id, status: purchaseWithTimeline.status, timeline: purchaseWithTimeline.timeline,
  });
  await get(`${purchaseTimelinePath}?action=receive`, otherBranch, 404);
  await get(`${purchaseTimelinePath}?action=desconhecido`, accounts, 400);
  assert.deepEqual(await get(`${purchaseTimelinePath}?action=receive`, accounts), {
    schemaVersion: 1, purchaseId: id, status: purchaseWithTimeline.status, filters: { action: 'receive' },
    timeline: purchaseWithTimeline.timeline.filter(event => event.action === 'receive'),
  });
  const firstTimelineReceipt = purchaseWithTimeline.timeline.find(event => event.action === 'receive');
  const receiptDay = new Date(firstTimelineReceipt.occurredAt).toISOString().slice(0, 10);
  const timelineFilters = { action: 'receive', from: receiptDay, to: receiptDay };
  const datedPurchaseTimeline = `${purchaseTimelinePath}?${new URLSearchParams(timelineFilters)}`;
  await get(datedPurchaseTimeline, otherBranch, 404);
  assert.deepEqual(await get(datedPurchaseTimeline, accounts), {
    schemaVersion: 1, purchaseId: id, status: purchaseWithTimeline.status, filters: timelineFilters, timeZone: 'UTC',
    timeline: purchaseWithTimeline.timeline.filter(event => event.action === 'receive'
      && new Date(event.occurredAt).toISOString().slice(0, 10) === receiptDay),
  });
  assert.equal((await get(`${purchaseTimelinePath}?from=2026-02-30`, accounts, 400)).code, 'INVALID_PURCHASE_TIMELINE_DATES');
  assert.deepEqual(blockedInvoiceReview.summary, { active: '0', blocked: '1', reversed: '0' });
  const blockedInvoiceItem = blockedInvoiceReview.items.find(row => row.sku === 'CAIXA');
  assert.equal(blockedInvoiceItem.receivedQuantity, '80');
  assert.equal(blockedInvoiceItem.invoicedQuantity, '0');
  assert.equal(blockedInvoiceItem.blockedInvoiceQuantity, '100');
  assert.equal(blockedReceiptReview.currency, blocked.currency);
  assert.deepEqual(blockedInvoiceReview.invoices[0].items, [
    { sku: 'CAIXA', quantity: '100', unitPriceMinor: '1200', totalMinor: '120000' },
  ]);
  assert.ok(blockedInvoiceReview.invoices[0].issues.some(issue => issue.code === 'QUANTITY'
    && issue.sku === 'CAIXA' && issue.expected === '80' && issue.actual === '100'));
  const premature = await command(treasury, 'pay', { invoiceId: invoice.invoiceId, paymentId: 'P-1' });
  assert.equal(premature.statusCode, 409, premature.payload);
  const receiptAttempts = await Promise.all(['R-20', 'R-DUP'].map(receiptId =>
    command(warehouse, 'receive', { receiptId, items: [{ sku: 'CAIXA', quantity: 20 }] })));
  assert.deepEqual(receiptAttempts.map(reply => reply.statusCode).sort(), [200, 409]);
  const receiptId = receiptAttempts.find(reply => reply.statusCode === 200).json().purchase.receipts[1].id;
  const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
  const deliveryScope = new URLSearchParams({ from: localDay.format(new Date(Date.now() - 86400000)), to: localDay.format(new Date()) });
  const supplierDeliveryPath = `/api/procurement/supplier-delivery?${deliveryScope}`;
  await get(supplierDeliveryPath, requester, 403);
  const { report: deliveryReport } = await get(supplierDeliveryPath, controller);
  const completedDelivery = deliveryReport.orders.find(order => order.id === id);
  assert.equal(completedDelivery.deliveryDueDate, input.deliveryDueDate);
  assert.equal(completedDelivery.deliveryStatus, 'ON_TIME');
  assert.deepEqual(completedDelivery.items[0], { sku: 'CAIXA', orderedQuantity: '100', receivedQuantity: '100' });
  assert.ok(BigInt(completedDelivery.completeReceiptMinutes) >= BigInt(completedDelivery.firstReceiptMinutes));
  const supplierPerformanceExportPath = `/api/procurement/supplier-delivery/export?${deliveryScope}`;
  const dueQuery = `&dueFrom=${input.deliveryDueDate}&dueTo=${input.deliveryDueDate}&targetStatus=WITH_TARGET`;
  const { report: supplierDuePerformance } = await get(`${supplierDeliveryPath}${dueQuery}`, controller);
  assert.ok(supplierDuePerformance.orders.some(order => order.id === id && order.deliveryStatus === 'ON_TIME'));
  assert.ok(BigInt(supplierDuePerformance.total) >= 1n);
  assert.deepEqual(await get(`${supplierPerformanceExportPath}${dueQuery}`, controller), {
    schemaVersion: 1, ...supplierDuePerformance, filters: { from: deliveryScope.get('from'), to: deliveryScope.get('to'),
      supplierId: null, limit: 100, dueFrom: input.deliveryDueDate, dueTo: input.deliveryDueDate, targetStatus: 'WITH_TARGET' },
  });
  const latestReceiptAt = receiptAttempts.find(reply => reply.statusCode === 200).json().purchase.receipts[1].occurredAt;
  const latestReceiptOn = localDay.format(new Date(latestReceiptAt));
  const supplierReceiptDateQuery = new URLSearchParams({ lastReceiptFrom: latestReceiptOn, lastReceiptTo: latestReceiptOn });
  const { report: supplierReceiptPerformance } = await get(`${supplierDeliveryPath}&${supplierReceiptDateQuery}`, controller);
  assert.equal(supplierReceiptPerformance.orders.find(order => order.id === id)?.lastReceiptOn, latestReceiptOn);
  assert.ok(BigInt(supplierReceiptPerformance.total) >= 1n);
  assert.deepEqual(await get(`${supplierPerformanceExportPath}&${supplierReceiptDateQuery}`, controller), {
    schemaVersion: 1, ...supplierReceiptPerformance, filters: { from: deliveryScope.get('from'), to: deliveryScope.get('to'),
      supplierId: null, limit: 100, ...Object.fromEntries(supplierReceiptDateQuery) },
  });
  const supplierPerformancePageQuery = `&cursor=${deliveryReport.orders[0].id}&limit=1`;
  const { report: supplierPerformanceNextPage } = await get(`${supplierDeliveryPath}${supplierPerformancePageQuery}`, controller);
  assert.deepEqual(supplierPerformanceNextPage.orders, deliveryReport.orders.slice(1, 2));
  assert.deepEqual(await get(`${supplierPerformanceExportPath}${supplierPerformancePageQuery}`, controller), {
    schemaVersion: 1, ...supplierPerformanceNextPage, filters: { from: deliveryScope.get('from'), to: deliveryScope.get('to'),
      supplierId: null, limit: 1, cursor: deliveryReport.orders[0].id },
  });
  await get(supplierPerformanceExportPath, requester, 403);
  const supplierPerformanceDownload = await app.inject({ url: supplierPerformanceExportPath, headers: { cookie: controller } });
  assert.equal(supplierPerformanceDownload.statusCode, 200, supplierPerformanceDownload.payload);
  assert.equal(supplierPerformanceDownload.headers['content-disposition'], 'attachment; filename="desempenho-entregas-fornecedores.json"');
  assert.equal(supplierPerformanceDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(supplierPerformanceDownload.json(), { schemaVersion: 1, ...deliveryReport, filters: {
    from: deliveryScope.get('from'), to: deliveryScope.get('to'), supplierId: null, limit: 100,
  } });
  assert.ok(!(await get(supplierWorklistPath, controller)).orders.some(order => order.id === id));

  const complementaryReadiness = await get(invoiceReadinessPath, controller);
  assert.equal(complementaryReadiness.status, 'AWAITING_CONTROLLER');
  assert.deepEqual(complementaryReadiness.currentIssues, []);
  assert.deepEqual(complementaryReadiness.recordedIssues, invoiceReadiness.recordedIssues);
  const receiptDependencyQuery = 'receiptId=R-80&invoiceDependency=1';
  const beforeInvoicePosting = await get(`${receiptReviewPath}?${receiptDependencyQuery}`, controller);
  assert.deepEqual(beforeInvoicePosting.receipts[0].invoiceDependency, { status: 'NO_INVOICE_DEPENDENCY', blockers: [] });
  await expectPurchase(command(controller, 'resolve', { invoiceId: invoice.invoiceId, reason: 'Último lote conferido' }));
  const receiptDependencyReport = await get(`${receiptReviewPath}?${receiptDependencyQuery}`, controller);
  assert.deepEqual(receiptDependencyReport.receipts[0].invoiceDependency, { status: 'DEPENDENT_INVOICES',
    blockers: [{ sku: 'CAIXA', remainingQuantity: '20', invoicedQuantity: '100', shortageQuantity: '80' }] });
  assert.deepEqual(await get(`${receiptReviewExportPath}?${receiptDependencyQuery}`, controller),
    { schemaVersion: 1, purchaseId: id, ...receiptDependencyReport });
  const dependentReceiptReversal = await command(controller, 'reverse', { type: 'receipt', id: 'R-80', reason: 'Conferir dependência da nota' });
  assert.equal(dependentReceiptReversal.statusCode, 409, dependentReceiptReversal.payload);
  const paymentSimulationQuery = new URLSearchParams({ invoiceId: invoice.invoiceId, period: '2027-01', amountMinor: '120000' });
  const paymentSimulationPath = `/api/accounting/purchases/${id}/payment-simulation?${paymentSimulationQuery}`;
  await get(paymentSimulationPath, warehouse, 403);
  await get(paymentSimulationPath, await login('horizonte-mg-accounting_manager'), 404);
  const paymentSimulation = await get(paymentSimulationPath, controller);
  assert.equal(paymentSimulation.current.ready, true);
  assert.equal(paymentSimulation.outstandingMinor, '120000');
  assert.deepEqual(await get(`${paymentSimulationPath}&download=1`, controller), paymentSimulation);
  const purchaseRulePath = '/api/accounting/purchase-payment-rules';
  await get(`${purchaseRulePath}?currency=USD`, warehouse, 403);
  const purchaseRuleMaker = await login('horizonte-sp-accounting_manager');
  const purchaseRuleProposal = await post(purchaseRuleMaker, purchaseRulePath, {
    currency: 'USD', creditAccount: 'BANK', reason: 'Validar configuração de pagamento por moeda',
  });
  assert.equal(purchaseRuleProposal.statusCode, 201, purchaseRuleProposal.payload);
  const purchaseRuleId = purchaseRuleProposal.json().rule.id;
  const reviewedPurchaseRule = await post(controller, `${purchaseRulePath}/${purchaseRuleId}/review`, {
    decision: 'approve', reason: 'Conta de pagamento conferida',
  });
  assert.equal(reviewedPurchaseRule.statusCode, 200, reviewedPurchaseRule.payload);
  const currentPurchaseRules = await get(`${purchaseRulePath}?currency=USD&status=APPROVED`, controller);
  assert.deepEqual(currentPurchaseRules.rules.map(row => [row.id, row.creditAccount, row.current]), [[purchaseRuleId, 'BANK', true]]);
  assert.deepEqual(await get(`${purchaseRulePath}?currency=USD&status=APPROVED&download=1`, controller), currentPurchaseRules);
  const paid = await expectPurchase(command(treasury, 'pay', { invoiceId: invoice.invoiceId, paymentId: 'P-1' }));
  assert.equal(paid.invoices[0].status, 'PAID');
  assert.deepEqual(paymentSimulation.current.paymentLines, paid.journal.at(-1).lines.map(line => ({
    account: line.account, debitMinor: String(line.debitMinor), creditMinor: String(line.creditMinor),
  })));
  const purchaseRuleDiagnosisPath = `${purchaseRulePath}/diagnosis?currency=BRL`;
  await get(purchaseRuleDiagnosisPath, treasury, 403);
  const purchaseRuleDiagnosis = await get(purchaseRuleDiagnosisPath, controller);
  assert.deepEqual(purchaseRuleDiagnosis.current.map(row => [row.currency, row.ruleId, row.credit.code, row.ready]),
    [['BRL', null, 'BANK', true]]);
  assert.deepEqual(purchaseRuleDiagnosis.reversalExposure,
    [{ currency: 'BRL', paymentCount: '1', blockedCount: '0', blockedMinor: '0', unverifiedCount: '0' }]);
  assert.deepEqual(await get(`${purchaseRuleDiagnosisPath}&download=1`, controller), purchaseRuleDiagnosis);
  await expectPurchase(command(controller, 'reconcile', { paymentId: 'P-1', reference: 'EXTRATO-001' }));
  await expectPurchase(command(controller, 'reverse', { type: 'payment', id: 'P-1', reason: 'Crédito identificado', reference: 'EXTRATO-EST-001' }));
  const purchasePaymentTracePath = `/api/accounting/purchases/${id}/payment-rule-applications`;
  await get(purchasePaymentTracePath, treasury, 403);
  const purchasePaymentTrace = await get(purchasePaymentTracePath, controller);
  const [tracedPayment] = purchasePaymentTrace.entries;
  assert.equal(tracedPayment.paymentId, 'P-1');
  assert.equal(tracedPayment.ruleId, null);
  assert.deepEqual([tracedPayment.posting.status, tracedPayment.reversal.status], ['MATCHED', 'MATCHED']);
  assert.deepEqual(tracedPayment.posting.recordedLines, tracedPayment.posting.postedLines);
  assert.deepEqual(await get(`${purchasePaymentTracePath}?download=1`, controller), purchasePaymentTrace);
  await expectPurchase(command(controller, 'reverse', { type: 'invoice', id: invoice.invoiceId, reason: 'Nota cancelada em simulação' }));
  await expectPurchase(command(controller, 'reverse', { type: 'receipt', id: receiptId, reason: 'Devolução integral do recebimento' }));
  const reversedReceiptReview = await get(receiptReviewPath, controller);
  assert.deepEqual(reversedReceiptReview.items.find(row => row.sku === 'CAIXA'), {
    sku: 'CAIXA', orderedQuantity: '100', receivedQuantity: '80', reversedQuantity: '20', pendingQuantity: '20',
  });
  assert.equal(reversedReceiptReview.receipts.find(row => row.id === receiptId).status, 'REVERSED');
  const reversedDeliveryQuery = `&orderId=${id}&receiptReversal=WITH_REVERSAL`;
  const reversedDelivery = await get(`${supplierWorklistPath}${reversedDeliveryQuery}`, controller);
  assert.deepEqual(reversedDelivery.orders.map(order => [order.id, order.reversedReceiptCount]), [[id, '1']]);
  assert.deepEqual(await get(`${supplierDeliveryExportPath}${reversedDeliveryQuery}`, controller), {
    schemaVersion: 1, ...reversedDelivery, filters: { supplierId: null, status: 'UPCOMING', limit: 100, orderId: id, receiptReversal: 'WITH_REVERSAL' },
  });
  assert.deepEqual((await get(`${supplierWorklistPath}&orderId=${id}&receiptReversal=WITHOUT_REVERSAL`, controller)).orders, []);
  assert.equal(reversedReceiptReview.receipts.find(row => row.id === receiptId).reversalReason, 'Devolução integral do recebimento');
  const reversalDay = reversedReceiptReview.receipts.find(row => row.id === receiptId).reversedAt.slice(0, 10);
  const datedReceiptReversalQuery = new URLSearchParams({ receiptId, reversedFrom: reversalDay, reversedTo: reversalDay });
  const datedReceiptReversal = await get(`${receiptReviewPath}?${datedReceiptReversalQuery}`, controller);
  assert.deepEqual(datedReceiptReversal.receipts.map(row => row.id), [receiptId]);
  assert.deepEqual(datedReceiptReversal.items, reversedReceiptReview.items);
  assert.deepEqual(await get(`${receiptReviewPath}/export?${datedReceiptReversalQuery}`, controller), {
    schemaVersion: 1, purchaseId: id, ...datedReceiptReversal,
  });
  assert.equal(reversedReceiptReview.invoiceReview.invoices.find(row => row.id === invoice.invoiceId).resolution.reason, 'Último lote conferido');
  assert.equal(reversedReceiptReview.invoiceReview.invoices.find(row => row.id === invoice.invoiceId).reversalReason, 'Nota cancelada em simulação');
  assert.equal(reversedReceiptReview.invoiceReview.summary.reversed, '1');
  assert.equal(reversedReceiptReview.invoiceReview.items.find(row => row.sku === 'CAIXA').reversedInvoiceQuantity, '100');
  const [receivingInspector, receivingQualityManager] = await Promise.all(['horizonte-sp-quality_inspector', 'horizonte-sp-quality_manager'].map(login));
  const purchaseQuarantinePath = '/api/quality/purchase-quarantine';
  const quarantineCandidates = await get(`${purchaseQuarantinePath}/candidates`, receivingInspector);
  assert.ok(quarantineCandidates.receipts.some(row => row.purchaseId === id && row.receiptId === 'R-80'));
  const heldReceipt = await post(receivingInspector, purchaseQuarantinePath, {
    purchaseId: id, receiptId: 'R-80', sku: 'CAIXA', quantity: 1, evidenceReference: 'INSPECAO-R80', reason: 'Peça separada para conferência',
  });
  assert.equal(heldReceipt.statusCode, 201, heldReceipt.payload);
  const supplierQuality = (await get(`${purchaseQuarantinePath}/suppliers`, receivingInspector)).suppliers.find(row => row.sku === 'CAIXA');
  assert.equal(supplierQuality.heldQuantity, '1');
  assert.equal(supplierQuality.releasedQuantity, '0');
  const heldStock = (await get('/api/stock', warehouse)).positions.find(row => row.sku === 'CAIXA');
  assert.equal(heldStock.lotTracked, 1);
  const quarantinedReceiptReversal = await command(controller, 'reverse', { type: 'receipt', id: 'R-80', reason: 'Verificar bloqueio da retenção' });
  assert.equal(quarantinedReceiptReversal.statusCode, 409, quarantinedReceiptReversal.payload);
  const heldReceiptPath = `${purchaseQuarantinePath}/${id}/${heldReceipt.json().hold.id}`;
  const purchaseSamplesPath = `${heldReceiptPath}/samples`;
  const recordedSample = await post(receivingInspector, purchaseSamplesPath, { sampleSize: 1, maxDefective: 0, defectiveCount: 1,
    method: 'Inspeção visual da unidade separada', evidenceReference: 'AMOSTRA-R80-01' });
  assert.equal(recordedSample.statusCode, 201, recordedSample.payload);
  assert.equal(recordedSample.json().sample.status, 'PENDING');
  const prematurelyReleased = await post(receivingQualityManager, `${heldReceiptPath}/release`, { reason: 'Teste de liberação antes da revisão' });
  assert.equal(prematurelyReleased.statusCode, 409, prematurelyReleased.payload);
  assert.equal(prematurelyReleased.json().code, 'PURCHASE_QUARANTINE_SAMPLE_REQUIRED');
  const rejectedSample = await post(receivingQualityManager, `${purchaseSamplesPath}/${recordedSample.json().sample.id}/review`, {
    decision: 'reject', reason: 'Inspeção fora do limite de defeitos da operação',
  });
  assert.equal(rejectedSample.statusCode, 200, rejectedSample.payload);
  const supplierActionsPath = '/api/quality/supplier-corrective-actions';
  const supplierOperatorId = 'horizonte-sp-quality_operator';
  const supplierOperator = await login(supplierOperatorId);
  const correctiveDueOn = localDay.format(new Date());
  const supplierAction = await post(receivingQualityManager, supplierActionsPath, { sampleId: recordedSample.json().sample.id,
    assigneeId: supplierOperatorId, dueOn: correctiveDueOn, reason: 'Apurar defeito observado no recebimento' });
  assert.equal(supplierAction.statusCode, 201, supplierAction.payload);
  const supplierActionId = supplierAction.json().action.id;
  const supplierDueToday = (await get(`${supplierActionsPath}?deadline=DUE_TODAY`, supplierOperator)).actions.find(row => row.id === supplierActionId);
  assert.equal(supplierDueToday.dueOn, correctiveDueOn);
  assert.equal(supplierDueToday.deadline, 'DUE_TODAY');
  const assignedToday = await get(`${supplierActionsPath}?deadline=DUE_TODAY&assigneeId=${supplierOperatorId}`, receivingQualityManager);
  assert.ok(assignedToday.actions.some(row => row.id === supplierActionId));
  const supplierActionFilters = { deadline: 'DUE_TODAY', assigneeId: supplierOperatorId, sku: 'CAIXA', sampleId: recordedSample.json().sample.id,
    status: 'ASSIGNED', purchaseId: id };
  const supplierActionQuery = new URLSearchParams(supplierActionFilters);
  const scopedSupplierActions = await get(`${supplierActionsPath}?${supplierActionQuery}`, supplierOperator);
  assert.deepEqual(scopedSupplierActions.actions.map(row => row.id), [supplierActionId]);
  const correctiveQueueDownload = await app.inject({ url: `${supplierActionsPath}/export?${supplierActionQuery}`, headers: { cookie: supplierOperator } });
  assert.equal(correctiveQueueDownload.statusCode, 200, correctiveQueueDownload.payload);
  assert.equal(correctiveQueueDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(correctiveQueueDownload.json(), { schemaVersion: 1, filters: supplierActionFilters, actions: scopedSupplierActions.actions,
    businessDate: scopedSupplierActions.businessDate, truncated: false });
  assert.deepEqual((await get(`${supplierActionsPath}?status=PENDING_REVIEW&purchaseId=${id}`, supplierOperator)).actions, []);
  await get(`${supplierActionsPath}/export`, requester, 403);
  assert.deepEqual((await get(`${supplierActionsPath}?deadline=DUE_TODAY&assigneeId=horizonte-mg-quality_operator`, receivingQualityManager)).actions, []);
  assert.deepEqual((await get(`${supplierActionsPath}?assigneeId=horizonte-sp-quality_manager`, supplierOperator)).actions, []);
  const treatedSupplierAction = await post(supplierOperator, `${supplierActionsPath}/${supplierActionId}/treat`, {
    description: 'Unidade reinspecionada com procedimento e evidência registrados', evidenceReference: 'ACAO-FORNECEDOR-01',
  });
  assert.equal(treatedSupplierAction.statusCode, 200, treatedSupplierAction.payload);
  const reviewedSupplierAction = await post(receivingQualityManager, `${supplierActionsPath}/${supplierActionId}/review`, {
    decision: 'approve', reason: 'Evidência da tratativa conferida',
  });
  assert.equal(reviewedSupplierAction.statusCode, 200, reviewedSupplierAction.payload);
  assert.ok((await get(`${supplierActionsPath}?deadline=CLOSED`, supplierOperator)).actions.some(row => row.id === supplierActionId && row.status === 'CLOSED'));
  assert.ok(!(await get(`${supplierActionsPath}?deadline=DUE_TODAY`, supplierOperator)).actions.some(row => row.id === supplierActionId));
  const supplierSummaryPath = `${supplierActionsPath}/summary?sku=CAIXA`;
  await get(supplierSummaryPath, supplierOperator, 403);
  const supplierSummary = (await get(supplierSummaryPath, receivingQualityManager)).rows.find(row => row.sku === 'CAIXA');
  assert.deepEqual([supplierSummary.rejectedHolds, supplierSummary.repeatRejections, supplierSummary.closedActions, supplierSummary.openActions], ['1', '0', '1', '0']);
  const supplierSummaryExport = `${supplierActionsPath}/summary/export`;
  await get(`${supplierSummaryExport}?sku=CAIXA`, supplierOperator, 403);
  await get(`${supplierSummaryExport}?limit=101`, receivingQualityManager, 400);
  const supplierSummaryDownload = await app.inject({ url: `${supplierSummaryExport}?sku=CAIXA`, headers: { cookie: receivingQualityManager } });
  assert.equal(supplierSummaryDownload.statusCode, 200, supplierSummaryDownload.payload);
  assert.match(supplierSummaryDownload.headers['content-type'], /^text\/csv; charset=utf-8$/i);
  assert.equal(supplierSummaryDownload.headers['content-disposition'], 'attachment; filename="acoes-corretivas-por-fornecedor.csv"');
  assert.equal(supplierSummaryDownload.headers['x-erp-export-truncated'], 'false');
  assert.equal(supplierSummaryDownload.headers['cache-control'], 'private, no-store');
  assert.match(supplierSummaryDownload.payload, /CAIXA/);
  const correctiveDossierPath = `${supplierActionsPath}/${supplierActionId}/dossier`;
  await get(correctiveDossierPath, requester, 403);
  const dossierDownload = await app.inject({ url: `${correctiveDossierPath}?download=1`, headers: { cookie: supplierOperator } });
  assert.equal(dossierDownload.statusCode, 200, dossierDownload.payload);
  assert.match(dossierDownload.headers['content-disposition'], /^attachment; filename="dossie-acao-corretiva-/);
  const { dossier: heldDossier } = dossierDownload.json();
  assert.equal(heldDossier.schemaVersion, 1);
  assert.equal(heldDossier.action.id, supplierActionId);
  assert.equal(heldDossier.action.treatments[0].evidenceReference, 'ACAO-FORNECEDOR-01');
  assert.equal(heldDossier.sample.id, recordedSample.json().sample.id);
  assert.equal(heldDossier.sample.status, 'REJECTED');
  assert.equal(heldDossier.retention.status, 'HELD');
  const afterTreatmentRelease = await post(receivingQualityManager, `${heldReceiptPath}/release`, { reason: 'Tratativa conferida sem aprovação de nova amostra' });
  assert.equal(afterTreatmentRelease.statusCode, 409, afterTreatmentRelease.payload);
  const resampledReceipt = await post(receivingInspector, purchaseSamplesPath, { sampleSize: 1, maxDefective: 0, defectiveCount: 0,
    method: 'Reinspeção visual da unidade separada após tratativa', evidenceReference: 'AMOSTRA-R80-02' });
  assert.equal(resampledReceipt.statusCode, 201, resampledReceipt.payload);
  const reviewedSample = await post(receivingQualityManager, `${purchaseSamplesPath}/${resampledReceipt.json().sample.id}/review`, {
    decision: 'approve', reason: 'Amostra e evidência conferidas de forma independente',
  });
  assert.equal(reviewedSample.statusCode, 200, reviewedSample.payload);
  const sampleReviewRegistry = await get(purchaseSamplesPath, receivingInspector);
  assert.equal(sampleReviewRegistry.samples[0].status, 'APPROVED');
  const sampleDossierUrl = `${purchaseSamplesPath}/${resampledReceipt.json().sample.id}/export`;
  const sampleDossierDownload = await app.inject({ url: sampleDossierUrl, headers: { cookie: receivingInspector } });
  assert.equal(sampleDossierDownload.statusCode, 200, sampleDossierDownload.payload);
  assert.equal(sampleDossierDownload.headers['content-disposition'], 'attachment; filename="dossie-amostra-retencao.json"');
  assert.equal(sampleDossierDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(sampleDossierDownload.json().sample, sampleReviewRegistry.samples[0]);
  assert.deepEqual(sampleDossierDownload.json().previous, sampleReviewRegistry.samples[1]);
  assert.deepEqual(sampleDossierDownload.json().comparison, { sampleSizeDelta: '0', maxDefectiveDelta: '0', defectiveCountDelta: '-1' });
  await get(sampleDossierUrl, requester, 403);
  assert.equal((await get('/api/stock', warehouse)).positions.find(row => row.sku === 'CAIXA').lotTracked, 1);
  const unlockedReceipt = await post(receivingQualityManager, `${purchaseQuarantinePath}/${id}/${heldReceipt.json().hold.id}/release`, {
    reason: 'Aprovação independente da conferência física',
  });
  assert.equal(unlockedReceipt.statusCode, 200, unlockedReceipt.payload);
  const { dossier: releasedDossier } = await get(correctiveDossierPath, receivingQualityManager);
  assert.equal(releasedDossier.retention.status, 'RELEASED');
  assert.equal(releasedDossier.sample.id, heldDossier.sample.id);
  const releasedQuality = (await get(`${purchaseQuarantinePath}/suppliers`, controller)).suppliers.find(row => row.sku === 'CAIXA');
  assert.equal(releasedQuality.heldQuantity, '0');
  assert.equal(releasedQuality.releasedQuantity, '1');
  assert.equal((await get(`${purchaseQuarantinePath}?purchaseId=${id}`, controller)).holds[0].status, 'RELEASED');
  const releasedHolds = await get(`${purchaseQuarantinePath}?purchaseId=${id}&status=RELEASED`, controller);
  assert.ok(releasedHolds.holds.some(hold => hold.id === heldReceipt.json().hold.id));
  assert.ok(releasedHolds.holds.every(hold => hold.status === 'RELEASED'));
  assert.ok(!(await get(`${purchaseQuarantinePath}?purchaseId=${id}&status=HELD`, controller)).holds.some(hold => hold.id === heldReceipt.json().hold.id));
  assert.equal((await get(`${purchaseQuarantinePath}?status=INVALID`, controller, 400)).code, 'PURCHASE_QUARANTINE_INVALID_STATUS');
  await get(`${purchaseQuarantinePath}?status=RELEASED`, requester, 403);
  const quarantineRegistryPath = `${purchaseQuarantinePath}/export?purchaseId=${id}&status=RELEASED`;
  await get(quarantineRegistryPath, requester, 403);
  const quarantineFile = await app.inject({ url: quarantineRegistryPath, headers: { cookie: controller } });
  assert.equal(quarantineFile.statusCode, 200, quarantineFile.payload);
  assert.equal(quarantineFile.headers['content-disposition'], 'attachment; filename="retencoes-compras.json"');
  assert.equal(quarantineFile.headers['cache-control'], 'private, no-store');
  const minimalHolds = releasedHolds.holds.map(({ id, purchaseId, sku, quantity, status, createdAt, releasedAt }) =>
    ({ id, purchaseId, sku, quantity, status, createdAt, releasedAt }));
  assert.deepEqual(quarantineFile.json(), { schemaVersion: 1, filters: { purchaseId: id, status: 'RELEASED' },
    holds: minimalHolds, truncated: releasedHolds.truncated });
  const quarantineFilters = { purchaseId: id, status: 'RELEASED', receiptId: 'R-80', sku: 'CAIXA' };
  const quarantineQuery = new URLSearchParams(quarantineFilters);
  const quarantineFiltered = await get(`${purchaseQuarantinePath}?${quarantineQuery}`, controller);
  assert.deepEqual(quarantineFiltered.holds.map(row => row.id), [heldReceipt.json().hold.id]);
  assert.deepEqual(await get(`${purchaseQuarantinePath}/export?${quarantineQuery}`, controller), {
    schemaVersion: 1, filters: quarantineFilters, holds: minimalHolds.filter(row => row.id === heldReceipt.json().hold.id), truncated: false,
  });
  const supplierSamplingPath = `${purchaseQuarantinePath}/sampling-report?sku=CAIXA`;
  await get(supplierSamplingPath, requester, 403);
  const supplierSampling = await get(supplierSamplingPath, receivingQualityManager);
  const samplingRow = supplierSampling.rows.find(row => row.sku === 'CAIXA');
  assert.ok(samplingRow, 'A amostra revisada deve aparecer no relatório do fornecedor');
  assert.deepEqual([samplingRow.reviewedHolds, samplingRow.approvedHolds, samplingRow.sampleSize, samplingRow.defectiveCount], ['1', '1', '1', '0']);
  assert.equal(samplingRow.outsideLimitAttempts, '1');
  const samplingExportPath = `${purchaseQuarantinePath}/sampling-report/export?sku=CAIXA`;
  await get(samplingExportPath, requester, 403);
  const samplingDownload = await app.inject({ url: samplingExportPath, headers: { cookie: receivingQualityManager } });
  assert.equal(samplingDownload.statusCode, 200, samplingDownload.payload);
  assert.equal(samplingDownload.headers['content-disposition'], 'attachment; filename="amostragem-quarentena-compras.json"');
  assert.equal(samplingDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(samplingDownload.json(), { schemaVersion: 1, filters: { sku: 'CAIXA', limit: 100 }, ...supplierSampling });
  const samplingCutoff = sampleReviewRegistry.samples[0].reviewedAt.slice(0, 10);
  const historicalSampling = await get(`${supplierSamplingPath}&asOf=${samplingCutoff}`, receivingQualityManager);
  assert.deepEqual(historicalSampling, { ...supplierSampling, asOf: samplingCutoff });
  assert.deepEqual(await get(`${samplingExportPath}&asOf=${samplingCutoff}`, receivingQualityManager), {
    schemaVersion: 1, filters: { sku: 'CAIXA', limit: 100, asOf: samplingCutoff }, ...historicalSampling,
  });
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

  const [masterData, accountingManager, remoteController, externalController] = await Promise.all(
    ['horizonte-sp-master_data', 'horizonte-mg-accounting_manager', 'horizonte-mg-controller', 'vertice-pr-controller'].map(login),
  );
  const catalog = { name: 'Fornecedor cadastrado de teste', taxId: '04.252.011/0001-10', kind: 'supplier' };
  assert.equal((await post(requester, '/api/catalog/partners', catalog)).statusCode, 403);
  const partnerResponse = await post(masterData, '/api/catalog/partners', catalog);
  assert.equal(partnerResponse.statusCode, 201, partnerResponse.payload);
  const { partner } = partnerResponse.json();
  assert.equal(partner.taxId, '04252011000110');
  assert.equal((await post(masterData, '/api/catalog/partners', { ...catalog, taxId: partner.taxId })).statusCode, 409);
  const partnerRevisions = `/api/catalog/partners/${partner.id}/revisions`;
  assert.equal((await post(masterData, partnerRevisions, { name: 'Fornecedor alterado', version: 0 })).statusCode, 409);
  const revised = await post(masterData, partnerRevisions, { name: 'Fornecedor alterado', version: 1 });
  assert.equal(revised.statusCode, 200, revised.payload);
  assert.equal(revised.json().partner.version, 2);
  const partnerList = await get('/api/catalog/partners', otherBranch);
  const partnersFile = await app.inject({ url: '/api/catalog/partners/export', headers: { cookie: otherBranch } });
  assert.equal(partnersFile.statusCode, 200, partnersFile.payload);
  assert.equal(partnersFile.headers['content-disposition'], 'attachment; filename="metadados-parceiros.json"');
  assert.equal(partnersFile.headers['cache-control'], 'private, no-store');
  const partnerMetadata = partnerList.partners.map(({ id, taxCountry, kind, active, version }) => ({ id, taxCountry, kind, active, version }));
  assert.deepEqual(partnersFile.json(), { schemaVersion: 1, filters: { cursor: null }, partners: partnerMetadata, nextCursor: partnerList.nextCursor });
  const partnerFilterQuery = new URLSearchParams({ id: partner.id.toUpperCase(), taxCountry: 'BR', kind: 'supplier', active: 'true' });
  const selectedPartners = await get(`/api/catalog/partners?${partnerFilterQuery}`, otherBranch);
  assert.deepEqual(selectedPartners.partners.map(row => row.id), [partner.id]);
  const namedPartnerQuery = new URLSearchParams({ id: partner.id, name: 'FORNECEDOR ALTERADO', limit: '1' });
  const namedPartnerPage = await get(`/api/catalog/partners?${namedPartnerQuery}`, otherBranch);
  assert.deepEqual(namedPartnerPage, { ...selectedPartners, total: '1' });
  assert.deepEqual(await get(`/api/catalog/partners/export?${namedPartnerQuery}`, otherBranch), {
    schemaVersion: 1, filters: { cursor: null, id: partner.id, nameSearchApplied: true, limit: 1 },
    partners: partnerMetadata.filter(row => row.id === partner.id), nextCursor: null, total: '1',
  });
  assert.deepEqual(await get(`/api/catalog/partners/export?${partnerFilterQuery}`, otherBranch), {
    schemaVersion: 1, filters: { cursor: null, id: partner.id, taxCountry: 'BR', kind: 'supplier', active: true },
    partners: partnerMetadata.filter(row => row.id === partner.id), nextCursor: null,
  });
  const partnerAuditQuery = `${namedPartnerQuery}&auditCoverage=1&auditStatus=MATCHED`;
  const partnerAudit = await get(`/api/catalog/partners?${partnerAuditQuery}`, otherBranch);
  assert.deepEqual(partnerAudit, { ...namedPartnerPage, auditSummary: { matched: '1', missing: '0', divergent: '0' },
    partners: [{ ...namedPartnerPage.partners[0], auditStatus: 'MATCHED' }] });
  assert.deepEqual(await get(`/api/catalog/partners/export?${partnerAuditQuery}`, otherBranch), {
    schemaVersion: 1, filters: { cursor: null, id: partner.id, nameSearchApplied: true, limit: 1, auditCoverage: '1', auditStatus: 'MATCHED' },
    partners: [{ ...partnerMetadata.find(row => row.id === partner.id), auditStatus: 'MATCHED' }],
    nextCursor: null, total: '1', auditSummary: partnerAudit.auditSummary,
  });
  const partnerDossierPath = `/api/catalog/partners/${partner.id}/export`;
  const partnerDossierFile = await app.inject({ url: partnerDossierPath, headers: { cookie: masterData } });
  assert.equal(partnerDossierFile.statusCode, 200, partnerDossierFile.payload);
  assert.equal(partnerDossierFile.headers['content-disposition'], 'attachment; filename="dossie-parceiro.json"');
  assert.equal(partnerDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(partnerDossierFile.json().history.map(event => event.version), [2, 1]);
  assert.deepEqual(partnerDossierFile.json().history[0].after, partnerMetadata.find(row => row.id === partner.id));
  assert.ok(!partnerDossierFile.payload.includes(partner.taxId));
  const partnerAuditDay = new Date(partnerDossierFile.json().history[0].occurredAt).toISOString().slice(0, 10);
  const partnerAuditWindowQuery = `${partnerAuditQuery}&auditFrom=${partnerAuditDay}&auditTo=${partnerAuditDay}`;
  const partnerAuditWindow = await get(`/api/catalog/partners?${partnerAuditWindowQuery}`, otherBranch);
  assert.equal(partnerAuditWindow.total, '1');
  assert.equal(partnerAuditWindow.partners[0].auditRecordedAt.slice(0, 10), partnerAuditDay);
  const partnerAuditWindowExport = await get(`/api/catalog/partners/export?${partnerAuditWindowQuery}`, otherBranch);
  assert.equal(partnerAuditWindowExport.filters.auditFrom, partnerAuditDay);
  assert.equal(partnerAuditWindowExport.partners[0].auditRecordedAt, partnerAuditWindow.partners[0].auditRecordedAt);
  assert.ok(!JSON.stringify(partnerAuditWindowExport).includes(partner.taxId));
  await get(partnerDossierPath, requester, 403);
  await get(partnerDossierPath, externalController, 404);
  const partnerComparisonPath = `/api/catalog/partners/${partner.id}/comparison?fromVersion=1&toVersion=2`;
  await get(partnerComparisonPath, requester, 403);
  await get(partnerComparisonPath, externalController, 404);
  const partnerComparison = await get(partnerComparisonPath, masterData);
  assert.equal(partnerComparison.nameChanged, true);
  assert.deepEqual(partnerComparison.changes, []);
  assert.doesNotMatch(JSON.stringify(partnerComparison), /Fornecedor alterado|04252011000110|taxId/);
  const partnerComparisonFile = await app.inject({ url: `${partnerComparisonPath}&download=1`, headers: { cookie: masterData } });
  assert.equal(partnerComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-versoes-parceiro.json"');
  assert.deepEqual(partnerComparisonFile.json(), partnerComparison);
  const productResponse = await post(masterData, '/api/catalog/products', { sku: 'CX-01', name: 'Caixa', unit: 'UN' });
  assert.equal(productResponse.statusCode, 201, productResponse.payload);
  const products = await app.inject({ url: '/api/catalog/products', headers: { cookie: otherBranch } });
  assert.equal(products.json().products[0].sku, 'CX-01');
  const productCatalogExport = '/api/catalog/products/export';
  const productCatalogFile = await app.inject({ url: productCatalogExport, headers: { cookie: otherBranch } });
  assert.equal(productCatalogFile.statusCode, 200, productCatalogFile.payload);
  assert.equal(productCatalogFile.headers['content-disposition'], 'attachment; filename="cadastro-produtos.json"');
  assert.equal(productCatalogFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(productCatalogFile.json(), { schemaVersion: 1, filters: { cursor: null }, ...products.json() });
  const productDossier = await get('/api/catalog/products/CX-01/export', masterData);
  assert.deepEqual(productDossier.product, productResponse.json().product);
  assert.equal(productDossier.history[0].before, null);
  assert.deepEqual(productDossier.history[0].after, productDossier.product);
  assert.deepEqual(await get(`${productCatalogExport}?cursor=CX-01`, otherBranch),
    { schemaVersion: 1, filters: { cursor: 'CX-01' }, ...await get('/api/catalog/products?cursor=CX-01', otherBranch) });
  const productFilterQuery = 'sku=CX-01&name=CAIX&active=true';
  const selectedProducts = await get(`/api/catalog/products?${productFilterQuery}`, otherBranch);
  assert.deepEqual(selectedProducts.products.map(row => row.sku), ['CX-01']);
  assert.deepEqual(await get(`${productCatalogExport}?${productFilterQuery}`, otherBranch), {
    schemaVersion: 1, filters: { cursor: null, sku: 'CX-01', name: 'CAIX', active: true }, ...selectedProducts,
  });
  const countedProductQuery = `${productFilterQuery}&unit=un&limit=1`;
  const countedProduct = await get(`/api/catalog/products?${countedProductQuery}`, otherBranch);
  assert.deepEqual(countedProduct, { ...selectedProducts, total: '1' });
  assert.deepEqual(await get(`${productCatalogExport}?${countedProductQuery}`, otherBranch), {
    schemaVersion: 1, filters: { cursor: null, sku: 'CX-01', name: 'CAIX', active: true, unit: 'un', limit: 1 }, ...countedProduct,
  });
  const productAuditQuery = `${countedProductQuery}&auditCoverage=1&auditStatus=MATCHED`;
  const productAudit = await get(`/api/catalog/products?${productAuditQuery}`, otherBranch);
  assert.deepEqual(productAudit.products, [{ ...countedProduct.products[0], auditStatus: 'MATCHED' }]);
  assert.deepEqual(productAudit.auditSummary, { matched: '1', missing: '0', divergent: '0' });
  assert.deepEqual(await get(`${productCatalogExport}?${productAuditQuery}`, otherBranch), {
    schemaVersion: 1, filters: { cursor: null, sku: 'CX-01', name: 'CAIX', active: true, unit: 'un', limit: 1,
      auditCoverage: '1', auditStatus: 'MATCHED' }, ...productAudit,
  });
  const productUpdate = await post(masterData, '/api/catalog/products/CX-01/revisions', { version: 1, name: 'Caixa revisada' });
  assert.equal(productUpdate.statusCode, 200, productUpdate.payload);
  const productComparisonPath = '/api/catalog/products/CX-01/comparison?fromVersion=1&toVersion=2';
  await get(productComparisonPath, requester, 403);
  const productComparison = await get(productComparisonPath, masterData);
  assert.deepEqual(productComparison.changes, [{ field: 'name', before: 'Caixa', after: 'Caixa revisada' }]);
  const productComparisonFile = await app.inject({ url: `${productComparisonPath}&download=1`, headers: { cookie: masterData } });
  assert.equal(productComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-versoes-produto.json"');
  assert.deepEqual(productComparisonFile.json(), productComparison);
  const importUrl = '/api/catalog/imports';
  const newMaster = { sku: 'IMPORT-01', name: 'Produto do legado', unit: 'UN' };
  const badImport = { products: [newMaster, { ...newMaster, sku: 'CX-01' }] };
  const checked = await post(masterData, `${importUrl}/preview`, badImport);
  assert.equal(checked.statusCode, 200, checked.payload);
  assert.equal(checked.json().preview.ready, false);
  assert.equal(checked.json().preview.rows[1].row, 2);
  assert.equal((await post(masterData, importUrl, badImport)).statusCode, 409);
  const cleanImport = { products: [newMaster] };
  const importKey = randomUUID();
  const imported = await post(masterData, importUrl, cleanImport, importKey);
  assert.equal(imported.statusCode, 201, imported.payload);
  assert.equal(imported.json().imported.created[0].record.sku, 'IMPORT-01');
  assert.deepEqual((await post(masterData, importUrl, cleanImport, importKey)).json(), imported.json());
  const importBatchPath = `${importUrl}/batches/${imported.json().imported.batchId}`;
  const importedBatch = (await get(importBatchPath, controller)).batch;
  assert.equal(importedBatch.status, 'PENDING');
  assert.equal(importedBatch.total, imported.json().imported.total);
  assert.equal(importedBatch.rows[0].recordVersion, 1);
  const importRegistryPath = `${importUrl}/batches`;
  const pendingImportQuery = new URLSearchParams({ q: importedBatch.id, minPendingHours: '0' });
  const pendingImport = await get(`${importRegistryPath}?${pendingImportQuery}`, controller);
  assert.deepEqual(pendingImport.batches.map(row => row.id), [importedBatch.id]);
  assert.equal(pendingImport.filteredCount, '1');
  const pendingImportExport = await get(`${importRegistryPath}/export?${pendingImportQuery}`, controller);
  assert.deepEqual(pendingImportExport.filters, { status: null, searchApplied: true, minPendingHours: 0 });
  assert.equal(pendingImportExport.filteredCount, pendingImport.filteredCount);
  const reviewedImport = await post(controller, `${importBatchPath}/review`, {
    decision: 'approve', reason: 'Linhas da importação conferidas', evidenceReference: 'CONFERENCIA-CAD-01',
  });
  assert.equal(reviewedImport.statusCode, 200, reviewedImport.payload);
  assert.equal(reviewedImport.json().batch.status, 'APPROVED');
  assert.equal((await get(`${importRegistryPath}?${pendingImportQuery}`, controller)).filteredCount, '0');
  const importEvidenceQuery = new URLSearchParams({ q: importedBatch.id, evidenceStatus: 'COMPLETE', limit: '1' });
  const importEvidence = await get(`${importRegistryPath}?${importEvidenceQuery}`, controller);
  assert.deepEqual(importEvidence.evidenceSummary, { complete: '1', partial: '0', missing: '0' });
  assert.deepEqual(importEvidence.batches.map(row => [row.id, row.evidenceStatus, row.matchedRecords, row.missingRecords]),
    [[importedBatch.id, 'COMPLETE', importedBatch.total, 0]]);
  const importEvidenceExport = await get(`${importRegistryPath}/export?${importEvidenceQuery}`, controller);
  assert.deepEqual(importEvidenceExport.evidenceSummary, importEvidence.evidenceSummary);
  assert.deepEqual(importEvidenceExport.filters, { status: null, searchApplied: true, evidenceStatus: 'COMPLETE', limit: 1 });
  assert.equal(importEvidenceExport.batches[0].matchedRecords, importedBatch.total);
  const importOriginQuery = new URLSearchParams({ q: importedBatch.id, originIssue: 'AUTHOR_MISMATCH', limit: '1' });
  const importOriginRegistry = await get(`${importRegistryPath}?${importOriginQuery}`, controller);
  assert.equal(importOriginRegistry.filteredCount, '0');
  assert.ok(importOriginRegistry.originIssueSummary.every(row => row.batches === '0' && row.lines === '0'));
  assert.deepEqual(await get(`${importRegistryPath}/export?${importOriginQuery}`, controller), { schemaVersion: 1,
    filters: { status: null, searchApplied: true, originIssue: 'AUTHOR_MISMATCH', limit: 1 }, ...importOriginRegistry });
  const approvedImportBatches = await get(`${importRegistryPath}?status=APPROVED`, controller);
  assert.ok(approvedImportBatches.batches.some(row => row.id === importedBatch.id));
  const importHistoryQuery = 'asOf=2000-01-01&limit=1&evidenceCoverage=1';
  const importHistory = await get(`${importRegistryPath}?${importHistoryQuery}`, controller);
  assert.equal(importHistory.filteredCount, '0');
  assert.deepEqual(importHistory.batches, []);
  assert.deepEqual(await get(`${importRegistryPath}/export?${importHistoryQuery}`, controller), {
    schemaVersion: 1, filters: { status: null, searchApplied: false, asOf: '2000-01-01', evidenceCoverage: '1', limit: 1 }, ...importHistory,
  });
  await get(`${importRegistryPath}?asOf=2000-02-30`, controller, 400);
  assert.ok(approvedImportBatches.batches.every(row => row.status === 'APPROVED'));
  assert.ok(!(await get(`${importRegistryPath}?status=PENDING`, masterData)).batches.some(row => row.id === importedBatch.id));
  assert.equal((await get(`${importRegistryPath}?status=INVALID`, controller, 400)).code, 'INVALID_MASTER_IMPORT_BATCH_STATUS');
  await get(`${importRegistryPath}?status=APPROVED`, requester, 403);
  const importedBatchPrefix = importedBatch.id.slice(0, 8).toUpperCase();
  const importByReference = await get(`${importRegistryPath}?status=APPROVED&q=${importedBatchPrefix}`, controller);
  assert.deepEqual(importByReference.batches.map(row => row.id), [importedBatch.id]);
  const importRegistryExport = `${importRegistryPath}/export?status=APPROVED&q=${importedBatchPrefix}`;
  await get(importRegistryExport, requester, 403);
  const importRegistryFile = await app.inject({ url: importRegistryExport, headers: { cookie: controller } });
  assert.equal(importRegistryFile.statusCode, 200, importRegistryFile.payload);
  assert.equal(importRegistryFile.headers['content-disposition'], 'attachment; filename="fila-importacoes-cadastrais.json"');
  assert.equal(importRegistryFile.headers['cache-control'], 'private, no-store');
  const importMetadata = importByReference.batches.map(({ id, partnerCount, productCount, total, createdAt, status, reviewedAt }) =>
    ({ id, partnerCount, productCount, total, createdAt, status, reviewedAt }));
  assert.deepEqual(importRegistryFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED', searchApplied: true },
    batches: importMetadata, truncated: importByReference.truncated });
  const importCreatedDay = importedBatch.createdAt.slice(0, 10);
  const importReviewedDay = importMetadata[0].reviewedAt.slice(0, 10);
  const importReviewFilters = { reviewedFrom: importReviewedDay, reviewedTo: importReviewedDay };
  const importReviewQuery = new URLSearchParams({ status: 'APPROVED', q: importedBatchPrefix, ...importReviewFilters });
  assert.deepEqual(await get(`${importRegistryPath}?${importReviewQuery}`, controller), importByReference);
  assert.deepEqual(await get(`${importRegistryPath}/export?${importReviewQuery}`, controller), {
    schemaVersion: 1, filters: { status: 'APPROVED', searchApplied: true, ...importReviewFilters },
    batches: importMetadata, truncated: false,
  });
  const importReportFilters = { composition: 'PRODUCTS', importedFrom: importCreatedDay, importedTo: importCreatedDay };
  const importFilterQuery = new URLSearchParams({ ...importReportFilters, status: 'APPROVED', q: importedBatchPrefix });
  assert.deepEqual(await get(`${importRegistryPath}?${importFilterQuery}`, controller), importByReference);
  assert.deepEqual(await get(`${importRegistryPath}/export?${importFilterQuery}`, controller), {
    schemaVersion: 1, filters: { status: 'APPROVED', searchApplied: true, ...importReportFilters },
    batches: importMetadata, truncated: false,
  });
  const nextImportBatchQuery = `${importFilterQuery}&limit=1&cursor=${importedBatch.id}`;
  const nextImportBatches = await get(`${importRegistryPath}?${nextImportBatchQuery}`, controller);
  assert.deepEqual(nextImportBatches, { batches: [], truncated: false, filteredCount: '1', nextCursor: null });
  assert.deepEqual(await get(`${importRegistryPath}/export?${nextImportBatchQuery}`, controller), {
    schemaVersion: 1, ...nextImportBatches,
    filters: { status: 'APPROVED', searchApplied: true, ...importReportFilters, limit: 1, cursor: importedBatch.id },
  });
  assert.deepEqual((await get(`${importRegistryPath}?status=PENDING&q=${importedBatchPrefix}`, controller)).batches, []);
  assert.equal((await get(`${importRegistryPath}?q=%00`, controller, 400)).code, 'INVALID_MASTER_IMPORT_BATCH_SEARCH');
  const importExportPath = `${importBatchPath}/export`;
  await get(importExportPath, requester, 403);
  const importDownload = await app.inject({ url: importExportPath, headers: { cookie: masterData } });
  assert.equal(importDownload.statusCode, 200, importDownload.payload);
  assert.equal(importDownload.headers['content-disposition'], 'attachment; filename="dossie-importacao-cadastral.json"');
  assert.equal(importDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(importDownload.json(), { schemaVersion: 1, ...await get(importBatchPath, controller) });
  const importAudit = await get(`${importBatchPath}?audit=true`, controller);
  assert.equal(importAudit.batch.audit.matched, importAudit.batch.total);
  assert.ok(importAudit.batch.audit.lines.every(row => row.auditEventId && row.occurredAt));
  assert.deepEqual(await get(`${importExportPath}?audit=true`, masterData), { schemaVersion: 1, ...importAudit });
  const importOriginDiagnostics = await get(`${importBatchPath}?originDiagnostics=1`, controller);
  assert.deepEqual(importOriginDiagnostics.batch.audit.originIssueCounts, {
    NON_INITIAL_VERSION: 0, INSERTION_NOT_FOUND: 0, INITIAL_EVENT_NOT_INSERTION: 0, AUTHOR_MISMATCH: 0,
  });
  assert.ok(importOriginDiagnostics.batch.audit.lines.every(row => row.originIssue === null));
  assert.deepEqual(await get(`${importExportPath}?originDiagnostics=1`, masterData), { schemaVersion: 1, ...importOriginDiagnostics });
  const importComparisonPath = `${importBatchPath}/comparison`;
  const importComparison = await get(importComparisonPath, controller);
  assert.equal(importComparison.batchId, importedBatch.id);
  assert.deepEqual(importComparison.counts, { unchanged: importedBatch.total, revised: 0, missing: 0 });
  assert.deepEqual(importComparison.lines, importAudit.batch.rows.map(row => ({
    ...row, currentVersion: row.recordVersion, active: true, status: 'UNCHANGED',
  })));
  await get(importComparisonPath, requester, 403);
  const importComparisonFile = await app.inject({ url: `${importComparisonPath}?download=1`, headers: { cookie: masterData } });
  assert.equal(importComparisonFile.statusCode, 200, importComparisonFile.payload);
  assert.equal(importComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-importacao-cadastral.json"');
  assert.equal(importComparisonFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(importComparisonFile.json(), importComparison);
  const importCutoverPath = `${importBatchPath}/cutover?issue=RECORD_INACTIVE`;
  const importCutover = await get(importCutoverPath, controller);
  assert.equal(importCutover.batchId, importedBatch.id);
  assert.equal(importCutover.summary.distinctAuditMatches, importedBatch.total);
  assert.equal(importCutover.summary.affected, 0);
  assert.deepEqual(importCutover.lines, []);
  await get(importCutoverPath, requester, 403);
  const importCutoverFile = await app.inject({ url: `${importCutoverPath}&download=1`, headers: { cookie: masterData } });
  assert.equal(importCutoverFile.statusCode, 200, importCutoverFile.payload);
  assert.match(importCutoverFile.headers['content-disposition'], /ocorrencias-corte-cadastral\.json/);
  assert.deepEqual(importCutoverFile.json(), importCutover);
  const cutoverDate = new Date(importAudit.batch.createdAt).toISOString().slice(0, 10);
  const datedCutover = `${importCutoverPath}&cutoffDate=${cutoverDate}`;
  const historicalCutover = await get(datedCutover, controller);
  assert.equal(historicalCutover.filters.cutoffDate, cutoverDate);
  assert.deepEqual(await get(`${datedCutover}&download=1`, masterData), historicalCutover);
  const pagedCutover = await get(`${datedCutover}&limit=1`, controller);
  assert.equal(pagedCutover.filteredCount, '0');
  assert.equal(pagedCutover.nextCursor, null);
  assert.deepEqual(pagedCutover.summary, historicalCutover.summary);
  assert.deepEqual(await get(`${datedCutover}&limit=1&download=1`, masterData), pagedCutover);
  await get(`${importCutoverPath}&cutoffDate=2000-01-01`, controller, 409);
  assert.equal((await get(`${importCutoverPath}&cutoffDate=2026-02-30`, controller, 400)).code, 'INVALID_MASTER_IMPORT_CUTOFF_DATE');
  const importedProductRevision = await post(masterData, '/api/catalog/products/IMPORT-01/revisions',
    { version: 1, name: 'Produto legado revisado' });
  assert.equal(importedProductRevision.statusCode, 200, importedProductRevision.payload);
  const importEntityPath = `${importBatchPath}/cutover?collection=products&entityId=IMPORT-01&detail=1&limit=1`;
  const importEntityCutover = await get(importEntityPath, controller);
  assert.equal(importEntityCutover.filteredCount, '1');
  assert.deepEqual(importEntityCutover.lines.map(row => [row.entityId, row.issues, row.changedFields]),
    [['IMPORT-01', ['RECORD_REVISED'], ['name']]]);
  assert.deepEqual(await get(`${importEntityPath}&download=1`, masterData), importEntityCutover);
  const importChangedFieldPath = `${importEntityPath}&changedField=name&fieldSummary=1`;
  const importChangedField = await get(importChangedFieldPath, masterData);
  assert.equal(importChangedField.fieldSummary.byField.name, 1);
  assert.equal(importChangedField.filteredCount, '1');
  assert.deepEqual(importChangedField.lines, importEntityCutover.lines);
  assert.deepEqual(await get(`${importChangedFieldPath}&download=1`, controller), importChangedField);
  const comparisonDate = new Date().toISOString().slice(0, 10);
  const importCutoverComparisonPath = `${importBatchPath}/cutover-comparison?from=${comparisonDate}&to=${comparisonDate}&movement=persisting`;
  await get(importCutoverComparisonPath, requester, 403);
  const importCutoverComparison = await get(importCutoverComparisonPath, controller);
  assert.deepEqual(importCutoverComparison.counts, { added: 0, resolved: 0, persisting: 1 });
  assert.deepEqual(importCutoverComparison.lines.map(row => [row.entityId, row.persisting]), [['IMPORT-01', ['RECORD_REVISED']]]);
  assert.deepEqual(await get(`${importCutoverComparisonPath}&download=1`, masterData), importCutoverComparison);
  const revisedImportComparisonPath = `${importComparisonPath}?status=REVISED&collection=products&active=true&limit=1`;
  const revisedImportComparison = await get(revisedImportComparisonPath, controller);
  assert.deepEqual(revisedImportComparison.counts, { unchanged: 0, revised: 1, missing: 0 });
  assert.deepEqual(revisedImportComparison.lines.map(row => [row.entityId, row.status]), [['IMPORT-01', 'REVISED']]);
  assert.equal(revisedImportComparison.filteredCount, '1');
  assert.deepEqual(await get(`${revisedImportComparisonPath}&download=1`, masterData), revisedImportComparison);
  const comparisonImport = await post(masterData, importUrl, {
    products: [{ sku: 'IMPORT-QA-02', name: 'Produto de comparação cadastral', unit: 'UN' }],
  });
  assert.equal(comparisonImport.statusCode, 201, comparisonImport.payload);
  const comparisonBatchId = comparisonImport.json().imported.batchId;
  const qualityDate = new Date().toISOString().slice(0, 10);
  const qualityPath = `${importBatchPath}/quality-comparison?otherBatchId=${comparisonBatchId}&cutoffDate=${qualityDate}`;
  await get(qualityPath, requester, 403);
  const importQuality = await get(qualityPath, controller);
  assert.deepEqual(importQuality.compared, { batchId: comparisonBatchId, status: 'PENDING', records: 1 });
  assert.equal(importQuality.metrics.find(row => row.code === 'RECORD_REVISED').countDelta, -1);
  assert.deepEqual(await get(`${qualityPath}&download=1`, masterData), importQuality);
  const sourceCountPath = `/api/catalog/imports/batches/${comparisonBatchId}/source-count?cutoffDate=${qualityDate}&expectedPartners=0&expectedProducts=1`;
  const sourceCounts = await get(sourceCountPath, controller);
  assert.deepEqual(sourceCounts.checks, { countsMatch: true, originEvidenceComplete: true,
    recordsWithoutOccurrences: true, independentReviewApproved: false });
  const sourceCountsDownload = await app.inject({ url: `${sourceCountPath}&download=1`, headers: { cookie: masterData } });
  assert.equal(sourceCountsDownload.headers['content-disposition'], 'attachment; filename="contagens-origem-cadastral.json"');
  assert.deepEqual(sourceCountsDownload.json(), sourceCounts);
  await get(sourceCountPath, requester, 403);
  await get(sourceCountPath, remoteController, 404);
  const groupCountPath = `/api/catalog/imports/batches/source-count?cutoffDate=${qualityDate}&expectedPartners=0&expectedProducts=2&batchIds=${imported.json().imported.batchId},${comparisonBatchId}`;
  const groupCounts = await get(groupCountPath, controller);
  assert.deepEqual(groupCounts.checks, { countsMatch: true, noRepeatedRecords: true, originEvidenceComplete: true,
    recordsWithoutOccurrences: false, independentReviewApproved: false });
  assert.deepEqual(groupCounts.collections.map(row => row.uniqueRecords), [0, 2]);
  assert.deepEqual(await get(`${groupCountPath}&download=1`, masterData), groupCounts);
  await get(groupCountPath, requester, 403);
  await get(groupCountPath, remoteController, 404);
  const sourceManifestPath = '/api/catalog/imports/batches/source-manifest';
  const sourceManifestInput = { batchIds: `${imported.json().imported.batchId},${comparisonBatchId}`, cutoffDate: qualityDate,
    partners: [], products: ['IMPORT-01', 'IMPORT-DIVERGENTE'] };
  const sourceManifestResponse = await post(controller, sourceManifestPath, sourceManifestInput);
  assert.equal(sourceManifestResponse.statusCode, 200, sourceManifestResponse.payload);
  assert.equal(sourceManifestResponse.headers['cache-control'], 'private, no-store');
  assert.deepEqual(sourceManifestResponse.json().collections[1].unexpectedImportRows, [{ batchId: comparisonBatchId, row: 1 }]);
  assert.deepEqual(sourceManifestResponse.json().collections[1].unmatchedSourceRows, [2]);
  assert.doesNotMatch(sourceManifestResponse.payload, /IMPORT-01|IMPORT-DIVERGENTE|IMPORT-QA-02/);
  assert.equal((await post(requester, sourceManifestPath, sourceManifestInput)).statusCode, 403);
  assert.equal((await post(remoteController, sourceManifestPath, sourceManifestInput)).statusCode, 404);
  const manifestEvidencePath = `${sourceManifestPath}/evidence`;
  const manifestEvidenceKey = randomUUID();
  const manifestEvidenceInput = { ...sourceManifestInput, sourceReference: 'Extracao-piloto-01' };
  const savedManifest = await post(masterData, manifestEvidencePath, manifestEvidenceInput, manifestEvidenceKey);
  assert.equal(savedManifest.statusCode, 201, savedManifest.payload);
  const manifestEvidence = savedManifest.json();
  assert.deepEqual(manifestEvidence.report, sourceManifestResponse.json());
  assert.equal((await post(masterData, manifestEvidencePath, manifestEvidenceInput, manifestEvidenceKey)).json().id, manifestEvidence.id);
  const { rows: [savedManifestRequest] } = await pool.query('SELECT fingerprint, result FROM erp_action_request WHERE request_key = $1', [manifestEvidenceKey]);
  assert.doesNotMatch(JSON.stringify(savedManifestRequest), /IMPORT-01|IMPORT-DIVERGENTE|IMPORT-QA-02/);
  assert.deepEqual((await get(manifestEvidencePath, controller)).evidence.map(row => row.id), [manifestEvidence.id]);
  const manifestDossierPath = `${manifestEvidencePath}/${manifestEvidence.id}`;
  await get(manifestDossierPath, remoteController, 404);
  assert.equal((await post(controller, `${manifestDossierPath}/review`, { decision: 'approve', reason: 'Teste' })).statusCode, 409);
  const rejectedManifest = await post(controller, `${manifestDossierPath}/review`, { decision: 'reject', reason: 'Manifesto divergente' });
  assert.equal(rejectedManifest.statusCode, 200, rejectedManifest.payload);
  const manifestDownload = await app.inject({ url: `${manifestDossierPath}?download=1`, headers: { cookie: masterData } });
  assert.equal(manifestDownload.headers['content-disposition'], 'attachment; filename="evidencia-manifesto-legado.json"');
  assert.deepEqual(manifestDownload.json(), rejectedManifest.json());
  const manifestReviewDate = rejectedManifest.json().reviewedAt.slice(0, 10);
  const manifestReviewWindow = `${manifestEvidencePath}?asOf=${manifestReviewDate}&status=REJECTED`;
  const filteredManifest = await get(manifestReviewWindow, controller);
  assert.equal(filteredManifest.total, '1');
  assert.deepEqual(filteredManifest.evidence.map(row => [row.id, row.decision]), [[manifestEvidence.id, 'reject']]);
  const filteredManifestJson = await app.inject({ url: `${manifestReviewWindow}&download=1`, headers: { cookie: masterData } });
  assert.equal(filteredManifestJson.headers['content-disposition'], 'attachment; filename="registro-manifestos-legado.json"');
  assert.deepEqual(filteredManifestJson.json(), filteredManifest);
  const manifestResultPath = `${manifestReviewWindow}&result=DIVERGENT`;
  const divergentManifest = await get(manifestResultPath, controller);
  assert.equal(divergentManifest.total, '1');
  assert.deepEqual(divergentManifest.evidence.map(row => [row.id, row.manifestResult]), [[manifestEvidence.id, 'DIVERGENT']]);
  assert.deepEqual(await get(`${manifestResultPath}&download=1`, controller), divergentManifest);
  assert.equal((await get(manifestReviewWindow, remoteController)).total, '0');
  await get(`${manifestDossierPath}?asOf=2000-01-01`, controller, 404);
  assert.equal((await post(requester, `${importUrl}/preview`, cleanImport)).statusCode, 403);
  assert.equal((await post(otherCompany, '/api/purchases', { ...input, supplierId: partner.id })).statusCode, 404);
  const linkedPurchase = await expectPurchase(post(requester, '/api/purchases', { items: input.items, supplierId: partner.id }), 201);
  assert.equal(linkedPurchase.supplier, 'Fornecedor alterado');
  assert.equal(linkedPurchase.supplierPartner.version, 2);
  const linkedCommand = (cookie, action, payload) => post(cookie, `/api/purchases/${linkedPurchase.id}/actions/${action}`, payload);
  assert.equal((await linkedCommand(requester, 'amend', { ...input, reason: 'Remoção indevida do vínculo' })).statusCode, 400);
  await expectPurchase(linkedCommand(requester, 'submit'));
  await expectPurchase(linkedCommand(approver, 'approve'));

  const issuer = partner.taxId;
  const recipient = '00000000000000';
  const accessKey = `352612${issuer}55${'0'.repeat(22)}`;
  const xml = `<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
    <NFe><infNFe Id="NFe${accessKey}" versao="4.00"><ide><mod>55</mod><nNF>123</nNF><serie>1</serie>
    <dhEmi>2026-12-20T10:00:00-03:00</dhEmi><tpAmb>2</tpAmb></ide>
    <emit><CNPJ>${issuer}</CNPJ><xNome>Fornecedor alterado</xNome></emit><dest><CNPJ>${recipient}</CNPJ><xNome>Destinatário de teste</xNome></dest>
    <det nItem="1"><prod><cProd>CAIXA</cProd><xProd>Caixa de teste</xProd><NCM>00000000</NCM><CFOP>0000</CFOP>
    <uCom>UN</uCom><qCom>100.0000</qCom><vUnCom>12.0000000000</vUnCom><vProd>1200.00</vProd></prod></det></infNFe></NFe>
    <protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>${accessKey}</chNFe>
    <nProt>000000000000000</nProt><cStat>100</cStat></infProt></protNFe></nfeProc>`;
  const fiscalUrl = '/api/fiscal/nfe/incoming';
  const fiscalKey = randomUUID();
  const uploaded = await post(accounts, fiscalUrl, { purchaseId: linkedPurchase.id, xml }, fiscalKey);
  assert.equal(uploaded.statusCode, 201, uploaded.payload);
  const incoming = uploaded.json().document;
  assert.equal(incoming.comparison.verification, 'unverified');
  assert.equal(incoming.comparison.issuer.status, 'MATCHES_PARTNER_MASTER');
  assert.equal((await post(accounts, fiscalUrl, { purchaseId: linkedPurchase.id, xml }, fiscalKey)).json().document.id, incoming.id);
  assert.equal((await post(accounts, fiscalUrl, { purchaseId: linkedPurchase.id, xml })).statusCode, 409);
  assert.equal((await app.inject({ url: `${fiscalUrl}/${incoming.id}`, headers: { cookie: remoteController } })).statusCode, 404);
  const fiscalDossierPath = `${fiscalUrl}/${incoming.id}/export`;
  const fiscalDossier = await app.inject({ url: fiscalDossierPath, headers: { cookie: accounts } });
  assert.equal(fiscalDossier.statusCode, 200, fiscalDossier.payload);
  assert.equal(fiscalDossier.headers['content-disposition'], 'attachment; filename="dossie-pre-entrada-nfe.json"');
  assert.equal(fiscalDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fiscalDossier.json(), { schemaVersion: 1, document: incoming });
  await get(fiscalDossierPath, remoteController, 404);
  await get(fiscalDossierPath, warehouse, 403);
  const fiscalComparisonPath = `${fiscalUrl}/${incoming.id}/comparison`;
  const fiscalComparison = await get(fiscalComparisonPath, accounts);
  assert.equal(fiscalComparison.recorded.revision, incoming.comparison.purchaseRevision);
  assert.equal(fiscalComparison.current.issuerStatus, 'MATCHES_PARTNER_MASTER');
  assert.ok(fiscalComparison.lines.every(line => typeof line.declaredLineMinor === 'string'));
  assert.ok(!Object.hasOwn(fiscalComparison, 'preview') && !Object.hasOwn(fiscalComparison, 'accessKey'));
  await get(fiscalComparisonPath, remoteController, 404);
  await get(fiscalComparisonPath, warehouse, 403);
  const fiscalComparisonDownload = await app.inject({ url: `${fiscalComparisonPath}?download=1`, headers: { cookie: controller } });
  assert.equal(fiscalComparisonDownload.statusCode, 200, fiscalComparisonDownload.payload);
  assert.equal(fiscalComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-pre-entrada-nfe.json"');
  assert.equal(fiscalComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fiscalComparisonDownload.json(), fiscalComparison);
  const nfeHomologationPath = `${fiscalUrl}/${incoming.id}/homologation-readiness`;
  const nfeHomologation = await get(nfeHomologationPath, accounts);
  assert.equal(nfeHomologation.verification, 'unverified');
  assert.equal(nfeHomologation.status, 'REVIEW_REQUIRED');
  assert.equal(nfeHomologation.checks.find(check => check.code === 'ISSUER_MASTER').passed, true);
  assert.equal(nfeHomologation.checks.find(check => check.code === 'RECIPIENT_DECLARATION').passed, false);
  assert.doesNotMatch(JSON.stringify(nfeHomologation), /accessKey|preview|000000000000000|<nfeProc/);
  const nfeHomologationFile = await app.inject({ url: `${nfeHomologationPath}?download=1`, headers: { cookie: controller } });
  assert.equal(nfeHomologationFile.headers['content-disposition'], 'attachment; filename="prontidao-ensaio-nfe.json"');
  assert.equal(nfeHomologationFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(nfeHomologationFile.json(), nfeHomologation);
  await get(nfeHomologationPath, remoteController, 404);
  await get(nfeHomologationPath, warehouse, 403);
  const internalNfeTestsPath = `${fiscalUrl}/${incoming.id}/internal-tests`;
  const runWithoutReadiness = await post(accounts, internalNfeTestsPath, { reference: 'ENS-PILOTO', outcome: 'PASSED' });
  assert.equal(runWithoutReadiness.statusCode, 409, runWithoutReadiness.payload);
  assert.equal(runWithoutReadiness.json().code, 'NFE_INTERNAL_TEST_NOT_READY');
  const emptyInternalNfeTests = await get(internalNfeTestsPath, accounts);
  assert.deepEqual(emptyInternalNfeTests, { schemaVersion: 1, documentId: incoming.id, verification: 'unverified', records: [], nextCursor: null });
  const internalNfeDownload = await app.inject({ url: `${internalNfeTestsPath}?download=1`, headers: { cookie: controller } });
  assert.equal(internalNfeDownload.headers['content-disposition'], 'attachment; filename="ensaios-internos-nfe.json"');
  assert.deepEqual(internalNfeDownload.json(), emptyInternalNfeTests);
  await get(internalNfeTestsPath, remoteController, 404);
  await get(internalNfeTestsPath, warehouse, 403);
  const internalNfeValidityPath = `${internalNfeTestsPath}/validity`;
  const internalNfeValidity = await get(internalNfeValidityPath, accounts);
  assert.equal(internalNfeValidity.status, 'NO_TEST');
  assert.equal(internalNfeValidity.latest, null);
  assert.deepEqual(internalNfeValidity.current, nfeHomologation);
  const nfeHomologationDossierPath = `${fiscalUrl}/${incoming.id}/homologation-dossier`;
  const nfeHomologationDossier = await get(nfeHomologationDossierPath, accounts);
  assert.deepEqual(nfeHomologationDossier, { schemaVersion: 1, verification: 'unverified', documentId: incoming.id,
    purchaseId: incoming.purchaseId, companyId: 'horizonte', branchId: 'horizonte-sp', provenance: incoming.provenance,
    comparison: fiscalComparison, internalTest: internalNfeValidity });
  assert.doesNotMatch(JSON.stringify(nfeHomologationDossier), /accessKey|<nfeProc|000000000000000/);
  const nfeHomologationDossierFile = await app.inject({
    url: `${nfeHomologationDossierPath}?download=1`, headers: { cookie: controller },
  });
  assert.equal(nfeHomologationDossierFile.headers['content-disposition'], 'attachment; filename="dossie-ensaio-nfe.json"');
  assert.equal(nfeHomologationDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(nfeHomologationDossierFile.json(), nfeHomologationDossier);
  await get(nfeHomologationDossierPath, remoteController, 404);
  await get(nfeHomologationDossierPath, warehouse, 403);
  const internalNfeValidityDownload = await app.inject({ url: `${internalNfeValidityPath}?download=1`, headers: { cookie: controller } });
  assert.equal(internalNfeValidityDownload.headers['content-disposition'], 'attachment; filename="vigencia-ensaio-nfe.json"');
  assert.equal(internalNfeValidityDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(internalNfeValidityDownload.json(), internalNfeValidity);
  await get(internalNfeValidityPath, remoteController, 404);
  await get(internalNfeValidityPath, warehouse, 403);
  const internalNfeCoveragePath = `${fiscalUrl}/internal-test-coverage`;
  const internalNfeCoverage = await get(internalNfeCoveragePath, accounts);
  assert.equal(internalNfeCoverage.documentCount, '1');
  assert.equal(internalNfeCoverage.noTestCount, '1');
  assert.equal(internalNfeCoverage.basis, 'LATEST_RECORDED_INTERNAL_TEST');
  assert.equal((await get(internalNfeCoveragePath, remoteController)).documentCount, '0');
  await get(internalNfeCoveragePath, warehouse, 403);
  assert.equal((await get(`${internalNfeCoveragePath}?asOf=2000-01-01`, accounts)).documentCount, '0');
  const internalNfeCoverageDownload = await app.inject({ url: `${internalNfeCoveragePath}?download=1`, headers: { cookie: controller } });
  assert.equal(internalNfeCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-ensaios-internos-nfe.json"');
  assert.equal(internalNfeCoverageDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(internalNfeCoverageDownload.json(), internalNfeCoverage);
  const nfeCoverageDetailPath = `${internalNfeCoveragePath}?outcome=NO_TEST&limit=1`;
  const nfeCoverageDetail = await get(nfeCoverageDetailPath, accounts);
  assert.deepEqual(nfeCoverageDetail, { ...internalNfeCoverage, detail: { outcome: 'NO_TEST', nextCursor: null,
    entries: [{ documentId: incoming.id, purchaseId: linkedPurchase.id, importedAt: incoming.provenance.importedAt,
      outcome: 'NO_TEST', recordedAt: null }] } });
  assert.deepEqual(await get(`${nfeCoverageDetailPath}&download=1`, controller), nfeCoverageDetail);
  assert.deepEqual((await get(nfeCoverageDetailPath, remoteController)).detail.entries, []);
  await get(`${internalNfeCoveragePath}?outcome=FAILED&cursor=${incoming.id}`, accounts, 404);
  const nfeValidityPagePath = `${fiscalUrl}/internal-test-validity`;
  const nfeValidityPage = await get(nfeValidityPagePath, accounts);
  assert.deepEqual(nfeValidityPage.pageSummary, { NO_TEST: 1, CURRENT_PASSED: 0, CURRENT_FAILED: 0, OUTDATED: 0 });
  const nfeReadinessBlockers = nfeHomologation.checks.filter(check => !check.passed).map(check => check.code);
  assert.deepEqual(nfeValidityPage.entries, [{ documentId: incoming.id, purchaseId: linkedPurchase.id,
    importedAt: incoming.provenance.importedAt, status: 'NO_TEST', changedFields: [], readinessStatus: 'REVIEW_REQUIRED',
    blockers: nfeReadinessBlockers, latest: null }]);
  assert.deepEqual(nfeValidityPage.blockersByCheck, Object.fromEntries(nfeReadinessBlockers.map(code => [code, 1])));
  assert.deepEqual(await get(`${nfeValidityPagePath}?purchaseId=${linkedPurchase.id}&download=1`, controller),
    { ...nfeValidityPage, filters: { ...nfeValidityPage.filters, purchaseId: linkedPurchase.id } });
  assert.equal(nfeValidityPage.nextCursor, null);
  assert.deepEqual((await get(`${nfeValidityPagePath}?to=2000-01-01`, controller)).entries, []);
  assert.deepEqual((await get(nfeValidityPagePath, remoteController)).entries, []);
  await get(nfeValidityPagePath, warehouse, 403);
  assert.equal((await get(`${nfeValidityPagePath}?limit=11`, accounts, 400)).code, 'INVALID_NFE_INTERNAL_TEST_VALIDITY_LIMIT');
  const nfeValidityPageExport = await app.inject({ url: `${nfeValidityPagePath}?download=1`, headers: { cookie: controller } });
  assert.equal(nfeValidityPageExport.headers['content-disposition'], 'attachment; filename="vigencia-ensaios-nfe-filial.json"');
  assert.equal(nfeValidityPageExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(nfeValidityPageExport.json(), nfeValidityPage);
  const importedNfeDate = incoming.provenance.importedAt.slice(0, 10);
  const nfeRegistryFilters = { purchaseId: linkedPurchase.id, comparisonStatus: incoming.comparison.status, from: importedNfeDate, to: importedNfeDate };
  const nfeRegistryQuery = new URLSearchParams(nfeRegistryFilters);
  const terminalNfeQueue = `${nfeRegistryQuery}&limit=1&cursor=${incoming.id}`;
  const terminalNfePage = await get(`${fiscalUrl}?${terminalNfeQueue}`, accounts);
  assert.deepEqual(terminalNfePage, { documents: [], filteredCount: '1', nextCursor: null, truncated: false });
  const registryIssueQuery = `${nfeRegistryQuery}&issue=ZERO_QUANTITY&limit=1`;
  const registryIssue = await get(`${fiscalUrl}?${registryIssueQuery}`, accounts);
  assert.deepEqual(registryIssue.documents, []);
  assert.equal(registryIssue.filteredCount, '0');
  assert.equal((await get(`${fiscalUrl}/export?${registryIssueQuery}`, accounts)).filters.issue, 'ZERO_QUANTITY');
  assert.deepEqual(await get(`${fiscalUrl}?${nfeRegistryQuery}`, accounts), { documents: [incoming] });
  assert.deepEqual(await get(`${fiscalUrl}/export?${nfeRegistryQuery}`, accounts), {
    schemaVersion: 1, filters: nfeRegistryFilters, truncated: false, documents: [{
      id: incoming.id, purchaseId: linkedPurchase.id, comparisonStatus: incoming.comparison.status,
      purchaseRevision: incoming.comparison.purchaseRevision, importedAt: incoming.provenance.importedAt,
    }],
  });
  assert.deepEqual((await get(`${fiscalUrl}/export?${nfeRegistryQuery}`, remoteController)).documents, []);
  const productNfeQuery = `${nfeRegistryQuery}&productCode=CAIXA&limit=1`;
  const productNfePage = await get(`${fiscalUrl}?${productNfeQuery}`, accounts);
  assert.deepEqual(productNfePage.documents.map(row => row.id), [incoming.id]);
  assert.equal(productNfePage.filteredCount, '1');
  const productNfeExport = await get(`${fiscalUrl}/export?${productNfeQuery}`, accounts);
  assert.deepEqual(productNfeExport.documents.map(row => row.id), [incoming.id]);
  assert.equal(productNfeExport.filters.productCode, 'CAIXA');
  assert.equal((await get(`${fiscalUrl}?${productNfeQuery}&issue=ZERO_QUANTITY`, accounts)).filteredCount, '0');
  const nfeSummaryQuery = `${terminalNfeQueue}&issueSummary=1`;
  const nfeSummary = await get(`${fiscalUrl}?${nfeSummaryQuery}`, accounts);
  assert.deepEqual(nfeSummary.documents, []);
  assert.equal(nfeSummary.filteredCount, '1');
  assert.deepEqual((await get(`${fiscalUrl}/export?${nfeSummaryQuery}`, accounts)).issueCounts, nfeSummary.issueCounts);
  await get(`${fiscalUrl}?${nfeSummaryQuery}`, warehouse, 403);
  const nfeCoveragePath = `${fiscalUrl}/purchase-coverage?purchaseId=${linkedPurchase.id}`;
  const nfeCoverage = await get(nfeCoveragePath, controller);
  assert.equal(nfeCoverage.verification, 'unverified');
  assert.equal(nfeCoverage.documentCount, '1');
  assert.deepEqual(nfeCoverage.items[0].units, [{ unit: 'UN', quantityScaled4: '1000000', documentCount: '1' }]);
  assert.equal(nfeCoverage.items[0].receipts.receivedScaled4, '0');
  const nfeCoverageDownload = await app.inject({ url: `${nfeCoveragePath}&download=1`, headers: { cookie: controller } });
  assert.equal(nfeCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-pre-entradas-nfe.json"');
  assert.deepEqual(nfeCoverageDownload.json(), nfeCoverage);
  await get(nfeCoveragePath, remoteController, 404);
  const { rows: [savedUpload] } = await pool.query('SELECT fingerprint FROM erp_action_request WHERE request_key = $1', [fiscalKey]);
  assert.doesNotMatch(savedUpload.fingerprint, /<nfeProc|Fornecedor alterado/);
  assert.match(savedUpload.fingerprint, /"xmlHash":"[0-9a-f]{64}"/);

  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date());
  const periodUrl = `/api/accounting/periods/${date}/actions`;
  const ledgerUrl = `/api/accounting/ledger?period=${date}`;
  const ledger = await app.inject({ url: ledgerUrl, headers: { cookie: controller } });
  assert.equal(ledger.statusCode, 200, ledger.payload);
  assert.ok(ledger.json().entries.some(row => row.module === 'purchase'));
  assert.ok(ledger.json().entries.some(row => row.module === 'sales'));
  const ledgerFirstPage = await get(`${ledgerUrl}&limit=1`, controller);
  assert.ok(ledgerFirstPage.nextCursor);
  assert.deepEqual(ledgerFirstPage.balances, ledger.json().balances);
  const ledgerSecondQuery = `period=${date}&limit=1&cursor=${ledgerFirstPage.nextCursor}`;
  const ledgerSecondPage = await get(`/api/accounting/ledger?${ledgerSecondQuery}`, controller);
  assert.notEqual(ledgerSecondPage.entries[0].id, ledgerFirstPage.entries[0].id);
  assert.deepEqual(ledgerSecondPage.balances, ledgerFirstPage.balances);
  assert.equal(ledgerSecondPage.total, ledgerFirstPage.total);
  assert.deepEqual(await get(`/api/accounting/ledger/export?${ledgerSecondQuery}`, controller), {
    schemaVersion: 1, ...ledgerSecondPage, filters: { period: date, module: null, sourceReference: null, limit: 1, cursor: ledgerFirstPage.nextCursor },
  });
  const purchaseOnlyLedger = await get(`${ledgerUrl}&module=purchase`, controller);
  assert.deepEqual(purchaseOnlyLedger.entries, ledger.json().entries.filter(row => row.module === 'purchase'));
  assert.ok(purchaseOnlyLedger.balances.length);
  const purchaseReference = purchaseOnlyLedger.entries.find(row => row.sourceReference).sourceReference;
  const ledgerReferenceQuery = new URLSearchParams({ module: 'purchase', sourceReference: purchaseReference });
  const ledgerByReference = await get(`${ledgerUrl}&${ledgerReferenceQuery}`, controller);
  assert.deepEqual(ledgerByReference.entries, purchaseOnlyLedger.entries.filter(row => row.sourceReference?.includes(purchaseReference)));
  assert.ok(ledgerByReference.balances.length);
  const exactLedgerSource = ledgerByReference.entries[0];
  const ledgerSourceDay = exactLedgerSource.occurredAt.slice(0, 10);
  const ledgerSourceFilters = { module: exactLedgerSource.module, sourceEntryId: exactLedgerSource.sourceEntryId,
    documentId: exactLedgerSource.documentId, occurredFrom: ledgerSourceDay, occurredTo: ledgerSourceDay };
  const ledgerSourceQuery = new URLSearchParams(ledgerSourceFilters);
  const exactLedgerPage = await get(`${ledgerUrl}&${ledgerSourceQuery}`, controller);
  assert.deepEqual(exactLedgerPage.entries, [exactLedgerSource]);
  assert.deepEqual(await get(`/api/accounting/ledger/export?period=${date}&${ledgerSourceQuery}`, controller), {
    schemaVersion: 1, ...exactLedgerPage, filters: { period: date, sourceReference: null, ...ledgerSourceFilters },
  });
  const postingTotal = String(exactLedgerSource.lines.reduce((sum, line) => sum + BigInt(line.debitMinor), 0n));
  const postingFilters = { ...ledgerSourceFilters, currency: exactLedgerSource.currency, minPostingMinor: postingTotal, maxPostingMinor: postingTotal };
  const postingQuery = new URLSearchParams(postingFilters);
  assert.deepEqual(await get(`${ledgerUrl}&${postingQuery}`, controller), exactLedgerPage);
  assert.deepEqual(await get(`/api/accounting/ledger/export?period=${date}&${postingQuery}`, controller), {
    schemaVersion: 1, ...exactLedgerPage, filters: { period: date, sourceReference: null, ...postingFilters },
  });
  const filteredLedgerExportPath = `/api/accounting/ledger/export?period=${date}&${ledgerReferenceQuery}`;
  await get(filteredLedgerExportPath, warehouse, 403);
  const ledgerDownload = await app.inject({ url: filteredLedgerExportPath, headers: { cookie: controller } });
  assert.equal(ledgerDownload.statusCode, 200, ledgerDownload.payload);
  assert.equal(ledgerDownload.headers['content-disposition'], 'attachment; filename="razao-contabil.json"');
  assert.equal(ledgerDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(ledgerDownload.json(), { schemaVersion: 1, ...ledgerByReference, filters: {
    period: date, module: 'purchase', sourceReference: purchaseReference,
  } });
  const ledgerLineQuery = new URLSearchParams({ module: 'purchase', sourceReference: purchaseReference,
    account: ledgerByReference.entries[0].lines[0].account, currency: ledgerByReference.entries[0].currency });
  const ledgerByLine = await get(`${ledgerUrl}&${ledgerLineQuery}`, controller);
  assert.deepEqual(ledgerByLine.entries, ledgerByReference.entries.filter(row => row.currency === ledgerLineQuery.get('currency') &&
    row.lines.some(line => line.account === ledgerLineQuery.get('account'))));
  assert.deepEqual(await get(`/api/accounting/ledger/export?period=${date}&${ledgerLineQuery}`, controller), {
    schemaVersion: 1, ...ledgerByLine, filters: { period: date, ...Object.fromEntries(ledgerLineQuery) },
  });
  await get(`${ledgerUrl}&sourceReference=%20`, controller, 400);
  await get(`${ledgerUrl}&module=INVALID`, controller, 400);
  await get(`${ledgerUrl}&module=purchase`, warehouse, 403);
  assert.deepEqual((await app.inject({ url: ledgerUrl, headers: { cookie: externalController } })).json().balances, []);
  assert.equal((await post(controller, `${periodUrl}/close`, { reason: 'Tentativa sem alçada' })).statusCode, 403);
  const closed = await post(accountingManager, `${periodUrl}/close`, { reason: 'Fechamento mensal' });
  assert.equal(closed.statusCode, 200, closed.payload);
  const receivePayload = { receiptId: 'EM-PERIODO-FECHADO', items: [{ sku: 'CAIXA', quantity: 5 }] };
  const failedReceipt = await linkedCommand(warehouse, 'receive', receivePayload);
  assert.equal(failedReceipt.statusCode, 409, failedReceipt.payload);
  assert.equal(failedReceipt.json().code, 'ACCOUNTING_PERIOD_CLOSED');
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 100, reserved: 0 });
  assert.equal((await post(accountingManager, `${periodUrl}/reopen`, { reason: 'Revisão contábil autorizada' })).statusCode, 200);
  const accountingPeriodsExportPath = '/api/accounting/periods/export';
  await get(accountingPeriodsExportPath, warehouse, 403);
  const accountingPeriodsDownload = await app.inject({ url: accountingPeriodsExportPath, headers: { cookie: controller } });
  assert.equal(accountingPeriodsDownload.statusCode, 200, accountingPeriodsDownload.payload);
  assert.equal(accountingPeriodsDownload.headers['content-disposition'], 'attachment; filename="periodos-contabeis.json"');
  assert.equal(accountingPeriodsDownload.headers['cache-control'], 'private, no-store');
  const exportedPeriods = accountingPeriodsDownload.json();
  assert.equal(exportedPeriods.schemaVersion, 1);
  assert.deepEqual(exportedPeriods.periods.map(({ period, status }) => ({ period, status })), (await get('/api/accounting/periods', controller)).periods);
  const periodHistory = exportedPeriods.periods.find(row => row.period === date).history;
  assert.deepEqual(periodHistory.map(row => [row.action, row.reason]), [['close', 'Fechamento mensal'], ['reopen', 'Revisão contábil autorizada']]);
  assert.ok(periodHistory.every(row => typeof row.id === 'string' && row.actorId && row.occurredAt));
  const exactAccountingPeriod = { status: 'OPEN', from: date, to: date };
  const exactAccountingPeriodQuery = new URLSearchParams(exactAccountingPeriod);
  assert.deepEqual(await get(`/api/accounting/periods?${exactAccountingPeriodQuery}`, controller),
    { periods: [{ period: date, status: 'OPEN' }] });
  assert.deepEqual(await get(`${accountingPeriodsExportPath}?${exactAccountingPeriodQuery}`, controller), {
    schemaVersion: 1, filters: exactAccountingPeriod, periods: [{ period: date, status: 'OPEN', history: periodHistory }],
  });
  const openAccountingPeriods = await get('/api/accounting/periods?status=OPEN', controller);
  assert.ok(openAccountingPeriods.periods.some(row => row.period === date));
  const openAccountingExport = await get(`${accountingPeriodsExportPath}?status=OPEN`, controller);
  assert.deepEqual(openAccountingExport, {
    schemaVersion: 1, filters: { status: 'OPEN' }, periods: exportedPeriods.periods.filter(row => row.status === 'OPEN'),
  });
  assert.deepEqual(openAccountingExport.periods.map(({ period, status }) => ({ period, status })), openAccountingPeriods.periods);
  assert.ok(!(await get('/api/accounting/periods?status=CLOSED', controller)).periods.some(row => row.period === date));
  assert.equal((await get('/api/accounting/periods?status=INVALID', controller, 400)).code, 'INVALID_ACCOUNTING_PERIOD_STATUS');
  await get(`${accountingPeriodsExportPath}?status=OPEN`, warehouse, 403);
  await expectPurchase(linkedCommand(warehouse, 'receive', receivePayload));
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 105, reserved: 0 });
  const nfeCoverageAfterReceipt = await get(nfeCoveragePath, accounts);
  assert.equal(nfeCoverageAfterReceipt.items[0].receipts.receivedScaled4, '50000');
  assert.equal(nfeCoverageAfterReceipt.items[0].receipts.reversedScaled4, '0');
  assert.deepEqual((await get(`${nfeCoveragePath}&download=1`, accounts)).items[0].receipts, nfeCoverageAfterReceipt.items[0].receipts);
  const historicNfeCoverage = await get(`${nfeCoveragePath}&asOf=${importedNfeDate}`, accounts);
  assert.equal(historicNfeCoverage.asOf, importedNfeDate);
  assert.equal(historicNfeCoverage.orderAndUnitsBasis, 'CURRENT');
  assert.equal(historicNfeCoverage.documentCount, '1');
  assert.deepEqual(await get(`${nfeCoveragePath}&asOf=${importedNfeDate}&download=1`, accounts), historicNfeCoverage);

  const bill = { invoiceId: 'NOTA-COM-VENCIMENTO', items: [{ sku: 'CAIXA', quantity: 5, unitPriceMinor: 1200 }] };
  const malformedDate = await linkedCommand(accounts, 'invoice', { ...bill, dueDate: '2026-02-30' });
  assert.equal(malformedDate.statusCode, 400, malformedDate.payload);
  assert.equal(malformedDate.json().code, 'INVALID_DUE_DATE');
  const openBill = await expectPurchase(linkedCommand(accounts, 'invoice', { ...bill, dueDate: '2026-12-01' }));
  assert.equal(openBill.invoices[0].dueDate, '2026-12-01');
  const forecastUrl = '/api/treasury/forecast?asOf=2026-12-20';
  const report = await app.inject({ url: forecastUrl, headers: { cookie: treasury } });
  assert.equal(report.statusCode, 200, report.payload);
  assert.equal(report.json().forecast.currencies[0].payableMinor, '6000');
  assert.equal(report.json().forecast.currencies[0].netProjectedMinor, '-6000');
  assert.equal((await app.inject({ url: forecastUrl, headers: { cookie: requester } })).statusCode, 403);
  const cashForecastExportPath = '/api/treasury/forecast/export?asOf=2026-12-20';
  await get(cashForecastExportPath, requester, 403);
  const cashForecastDownload = await app.inject({ url: cashForecastExportPath, headers: { cookie: treasury } });
  assert.equal(cashForecastDownload.statusCode, 200, cashForecastDownload.payload);
  assert.equal(cashForecastDownload.headers['content-disposition'], 'attachment; filename="previsao-carteira.json"');
  assert.equal(cashForecastDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(cashForecastDownload.json(), { schemaVersion: 1, ...report.json().forecast });
  const cashSelection = '&currency=BRL&bucket=overdue&field=payableMinor';
  const selectedCash = (await get(`${forecastUrl}${cashSelection}`, treasury)).forecast;
  assert.ok(selectedCash.documents.some(row => row.invoiceId === bill.invoiceId));
  assert.ok(selectedCash.documents.every(row => row.currency === 'BRL' && row.bucket === 'overdue' && row.field === 'payableMinor'));
  assert.deepEqual(await get(`${cashForecastExportPath}${cashSelection}`, treasury), { schemaVersion: 1, ...selectedCash });
  const cashPageQuery = `${cashSelection}&limit=1&offset=0`;
  const selectedCashPage = (await get(`${forecastUrl}${cashPageQuery}`, treasury)).forecast;
  assert.deepEqual(selectedCashPage.documents, selectedCash.documents.slice(0, 1));
  assert.deepEqual(selectedCashPage.currencies, selectedCash.currencies);
  assert.equal(selectedCashPage.pagination.total, selectedCash.documents.length);
  assert.deepEqual(await get(`${cashForecastExportPath}${cashPageQuery}`, treasury), { schemaVersion: 1, ...selectedCashPage });
  const cashInvoiceSelection = `${cashPageQuery}&documentId=${openBill.id}&invoiceId=${encodeURIComponent(bill.invoiceId)}`;
  const requestedInvoiceForecast = (await get(`${forecastUrl}${cashInvoiceSelection}`, treasury)).forecast;
  assert.deepEqual(requestedInvoiceForecast.documents, selectedCash.documents.filter(row =>
    row.documentId === openBill.id && row.invoiceId === bill.invoiceId));
  assert.equal(requestedInvoiceForecast.documents.length, 1);
  assert.equal(requestedInvoiceForecast.currencies[0].payableMinor, '6000');
  assert.deepEqual(await get(`${cashForecastExportPath}${cashInvoiceSelection}`, treasury),
    { schemaVersion: 1, ...requestedInvoiceForecast });
  assert.equal(requestedInvoiceForecast.documents[0].counterparty, openBill.supplier);
  const selectedCashParty = `${cashInvoiceSelection}&${new URLSearchParams({ counterparty: openBill.supplier })}`;
  const cashPartyForecast = (await get(`${forecastUrl}${selectedCashParty}`, treasury)).forecast;
  assert.equal(cashPartyForecast.filters.counterparty, openBill.supplier);
  assert.deepEqual(cashPartyForecast.documents, requestedInvoiceForecast.documents);
  assert.deepEqual(await get(`${cashForecastExportPath}${selectedCashParty}`, treasury), { schemaVersion: 1, ...cashPartyForecast });
  const cashPartyLink = cashPartyForecast.counterpartySummary[0].linked ? 'LINKED' : 'UNLINKED';
  const cashLinkedSelection = `${selectedCashParty}&counterpartyRole=supplier&counterpartyLink=${cashPartyLink}`;
  const cashLinkedForecast = (await get(`${forecastUrl}${cashLinkedSelection}`, treasury)).forecast;
  assert.deepEqual(cashLinkedForecast.documents, cashPartyForecast.documents);
  assert.deepEqual(cashLinkedForecast.filters, { ...cashPartyForecast.filters, counterpartyRole: 'supplier', counterpartyLink: cashPartyLink });
  assert.deepEqual(await get(`${cashForecastExportPath}${cashLinkedSelection}`, treasury), { schemaVersion: 1, ...cashLinkedForecast });
  assert.deepEqual((await get(`${forecastUrl}${selectedCashParty}&counterpartyRole=customer`, treasury)).forecast.documents, []);
  const dueWindowSelection = `${cashInvoiceSelection}&dueFrom=${requestedInvoiceForecast.documents[0].dueDate}&dueTo=${requestedInvoiceForecast.documents[0].dueDate}`;
  const dueWindowForecast = (await get(`${forecastUrl}${dueWindowSelection}`, treasury)).forecast;
  assert.deepEqual(dueWindowForecast.documents, requestedInvoiceForecast.documents);
  assert.deepEqual(dueWindowForecast.currencies, requestedInvoiceForecast.currencies);
  assert.equal(dueWindowForecast.filters.dueFrom, requestedInvoiceForecast.documents[0].dueDate);
  assert.deepEqual(await get(`${cashForecastExportPath}${dueWindowSelection}`, treasury),
    { schemaVersion: 1, ...dueWindowForecast });
  const overdueCashFilter = `&${new URLSearchParams({ invoiceId: bill.invoiceId, minOverdueDays: '19', limit: '1' })}`;
  const overdueCash = (await get(`${forecastUrl}${overdueCashFilter}`, treasury)).forecast;
  assert.equal(overdueCash.filters.minOverdueDays, 19);
  assert.deepEqual(overdueCash.documents.map(row => [row.invoiceId, row.overdueDays]), [[bill.invoiceId, 19]]);
  assert.deepEqual(await get(`${cashForecastExportPath}${overdueCashFilter}`, treasury), { schemaVersion: 1, ...overdueCash });
  await get(`${forecastUrl}&minOverdueDays=0`, treasury, 400);
  const liquidityPath = '/api/treasury/liquidity-plans';
  const liquidityDraft = await post(treasury, liquidityPath, {
    reference: 'LIQUIDEZ-01', currency: 'BRL', asOf: '2026-12-20', through: '2026-12-21',
    openingMinor: '7000', minimumMinor: '1500', reason: 'Exercício de liquidez com título vencido',
  });
  assert.equal(liquidityDraft.statusCode, 201, liquidityDraft.payload);
  const liquidityRecordPath = `${liquidityPath}/${liquidityDraft.json().plan.id}`;
  const liquidityPremisePath = `${liquidityRecordPath}/export`;
  await get(liquidityPremisePath, requester, 403);
  const liquidityPremiseFile = await app.inject({ url: liquidityPremisePath, headers: { cookie: treasury } });
  assert.equal(liquidityPremiseFile.statusCode, 200, liquidityPremiseFile.payload);
  assert.equal(liquidityPremiseFile.headers['content-disposition'], 'attachment; filename="dossie-plano-liquidez.json"');
  assert.equal(liquidityPremiseFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(liquidityPremiseFile.json(), { schemaVersion: 1, plan: liquidityDraft.json().plan });
  assert.equal((await app.inject({ url: `${liquidityRecordPath}/projection`, headers: { cookie: treasury } })).statusCode, 409);
  const liquidityExportPath = `${liquidityRecordPath}/projection/export`;
  await get(liquidityExportPath, treasury, 409);
  await get(liquidityExportPath, requester, 403);
  const scenarioPath = `${liquidityRecordPath}/scenario?openingMinor=9000&minimumMinor=2000`;
  await get(scenarioPath, treasury, 409);
  await get(scenarioPath, requester, 403);
  const liquidityApproval = await post(controller, `${liquidityRecordPath}/review`, { decision: 'approve', reason: 'Premissas verificadas' });
  assert.equal(liquidityApproval.statusCode, 200, liquidityApproval.payload);
  const approvedLiquidityPlans = await get(`${liquidityPath}?status=APPROVED`, treasury);
  assert.ok(approvedLiquidityPlans.plans.some(row => row.id === liquidityDraft.json().plan.id));
  assert.ok(approvedLiquidityPlans.plans.every(row => row.status === 'APPROVED'));
  assert.ok((await get(`${liquidityPath}?status=PENDING`, controller)).plans.every(row => row.status === 'PENDING'));
  assert.equal((await get(`${liquidityPath}?status=INVALID`, treasury, 400)).code, 'INVALID_LIQUIDITY_PLAN_STATUS');
  await get(`${liquidityPath}?status=APPROVED`, requester, 403);
  const liquidityRegistryPath = `${liquidityPath}/export?status=APPROVED`;
  await get(liquidityRegistryPath, requester, 403);
  const liquidityRegistryDownload = await app.inject({ url: liquidityRegistryPath, headers: { cookie: treasury } });
  assert.equal(liquidityRegistryDownload.statusCode, 200, liquidityRegistryDownload.payload);
  assert.equal(liquidityRegistryDownload.headers['content-disposition'], 'attachment; filename="planos-liquidez.json"');
  assert.equal(liquidityRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(liquidityRegistryDownload.json(), { schemaVersion: 1, filters: { status: 'APPROVED' },
    ...approvedLiquidityPlans, truncated: false });
  const liquidityFilters = { status: 'APPROVED', currency: 'BRL', reference: 'liquidez-01', from: '2026-12-21', to: '2026-12-21' };
  const liquidityQuery = new URLSearchParams(liquidityFilters);
  const filteredLiquidityPlans = await get(`${liquidityPath}?${liquidityQuery}`, treasury);
  assert.deepEqual(filteredLiquidityPlans.plans.map(row => row.id), [liquidityDraft.json().plan.id]);
  assert.deepEqual(await get(`${liquidityPath}/export?${liquidityQuery}`, treasury), {
    schemaVersion: 1, filters: liquidityFilters, ...filteredLiquidityPlans,
  });
  const exactPlanId = liquidityDraft.json().plan.id;
  const exactLiquidityFilters = { status: 'APPROVED', planId: exactPlanId, limit: '1' };
  const exactLiquidityQuery = new URLSearchParams(exactLiquidityFilters);
  assert.deepEqual(await get(`${liquidityPath}?${exactLiquidityQuery}`, treasury), filteredLiquidityPlans);
  exactLiquidityQuery.set('cursor', exactPlanId);
  const emptyLiquidityPage = await get(`${liquidityPath}?${exactLiquidityQuery}`, treasury);
  assert.deepEqual(emptyLiquidityPage, { plans: [], truncated: false });
  assert.deepEqual(await get(`${liquidityPath}/export?${exactLiquidityQuery}`, treasury), {
    schemaVersion: 1, filters: { ...exactLiquidityFilters, cursor: exactPlanId, limit: 1 }, ...emptyLiquidityPage,
  });
  exactLiquidityQuery.set('includeTotal', '1');
  assert.deepEqual(await get(`${liquidityPath}?${exactLiquidityQuery}`, treasury), { ...emptyLiquidityPage, total: '1' });
  assert.deepEqual(await get(`${liquidityPath}/export?${exactLiquidityQuery}`, treasury), {
    schemaVersion: 1, filters: { ...exactLiquidityFilters, cursor: exactPlanId, limit: 1, includeTotal: '1' },
    ...emptyLiquidityPage, total: '1',
  });
  const liquidityReport = await get(`${liquidityRecordPath}/projection`, treasury);
  assert.deepEqual(await get(liquidityPremisePath, controller), { schemaVersion: 1, plan: liquidityReport.plan });
  const historicalLiquidityFilters = { recordedThrough: '2000-01-01', includeTotal: '1' };
  const historicalLiquidityQuery = new URLSearchParams(historicalLiquidityFilters);
  const historicalLiquidity = await get(`${liquidityPath}?${historicalLiquidityQuery}`, treasury);
  assert.deepEqual(historicalLiquidity, { plans: [], truncated: false, total: '0' });
  assert.deepEqual(await get(`${liquidityPath}/export?${historicalLiquidityQuery}`, treasury), {
    schemaVersion: 1, filters: { status: null, ...historicalLiquidityFilters }, ...historicalLiquidity,
  });
  await get(`${liquidityPremisePath}?${historicalLiquidityQuery}`, treasury, 404);
  assert.equal((await get(`${liquidityPath}?recordedThrough=2025-02-29`, treasury, 400)).code, 'INVALID_LIQUIDITY_PLAN_RECORDED_THROUGH');
  const { projection: cashProjection } = liquidityReport;
  const liquidityDownload = await app.inject({ url: liquidityExportPath, headers: { cookie: treasury } });
  assert.equal(liquidityDownload.statusCode, 200, liquidityDownload.payload);
  assert.equal(liquidityDownload.headers['content-disposition'], 'attachment; filename="projecao-liquidez.json"');
  assert.equal(liquidityDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(liquidityDownload.json(), { schemaVersion: 1, ...liquidityReport });
  const liquidityWithSummary = await get(`${liquidityRecordPath}/projection?summary=1`, treasury);
  assert.deepEqual(liquidityWithSummary.projection, cashProjection);
  assert.equal(liquidityWithSummary.summary.closingMinor, cashProjection.days.at(-1).closingMinor);
  assert.deepEqual(await get(`${liquidityExportPath}?summary=1`, treasury), { schemaVersion: 1, ...liquidityWithSummary });
  const liquidityMonthly = await get(`${liquidityRecordPath}/projection?monthly=1`, treasury);
  assert.equal(liquidityMonthly.months[0].openingMinor, liquidityReport.plan.openingMinor);
  assert.equal(liquidityMonthly.months.at(-1).closingMinor, cashProjection.days.at(-1).closingMinor);
  assert.deepEqual(await get(`${liquidityExportPath}?monthly=1`, treasury), { schemaVersion: 1, ...liquidityMonthly });
  const fundingScheduleQuery = 'summary=1&fundingSchedule=1';
  const liquidityFunding = await get(`${liquidityRecordPath}/projection?${fundingScheduleQuery}`, treasury);
  assert.deepEqual(liquidityFunding.projection, cashProjection);
  assert.deepEqual(liquidityFunding.fundingSchedule.contributions[0],
    { date: '2026-12-20', amountMinor: '500', cumulativeMinor: '500', closingAfterFundingMinor: '1500' });
  assert.equal(liquidityFunding.fundingSchedule.totalMinor, liquidityWithSummary.summary.additionalOpeningMinor);
  assert.deepEqual(await get(`${liquidityExportPath}?${fundingScheduleQuery}`, treasury), { schemaVersion: 1, ...liquidityFunding });
  const cappedFundingQuery = `${fundingScheduleQuery}&fundingLimitMinor=0`;
  const cappedLiquidity = await get(`${liquidityRecordPath}/projection?${cappedFundingQuery}`, treasury);
  assert.equal(cappedLiquidity.fundingSchedule.limitMinor, '0');
  assert.deepEqual(cappedLiquidity.fundingSchedule.contributions, []);
  assert.equal(cappedLiquidity.fundingSchedule.unfundedDays, liquidityFunding.summary.daysBelowMinimum);
  assert.equal(cappedLiquidity.fundingSchedule.peakUnfundedMinor, liquidityFunding.summary.additionalOpeningMinor);
  assert.deepEqual(await get(`${liquidityExportPath}?${cappedFundingQuery}`, treasury), { schemaVersion: 1, ...cappedLiquidity });
  const delayedFundingQuery = 'fundingAvailableFrom=2026-12-21';
  const liquidityWithDeferredFunding = await get(`${liquidityRecordPath}/projection?${delayedFundingQuery}`, treasury);
  assert.equal(liquidityWithDeferredFunding.fundingSchedule.availableFrom, '2026-12-21');
  assert.equal(liquidityWithDeferredFunding.fundingSchedule.firstUnfundedDate, '2026-12-20');
  assert.ok(liquidityWithDeferredFunding.fundingSchedule.contributions.every(row => row.date >= '2026-12-21'));
  assert.deepEqual(await get(`${liquidityExportPath}?${delayedFundingQuery}`, treasury), { schemaVersion: 1, ...liquidityWithDeferredFunding });
  assert.deepEqual(cashProjection.days[0], { date: '2026-12-20', inflowMinor: '0', outflowMinor: '6000', closingMinor: '1000', shortfallMinor: '500' });
  assert.equal(cashProjection.firstShortfallDate, '2026-12-20');
  assert.equal(cashProjection.shortfallPeriods[0].from, '2026-12-20');
  const liquidityDayPath = `${liquidityRecordPath}/days/2026-12-20`;
  const liquidityDay = await get(liquidityDayPath, treasury);
  assert.deepEqual(liquidityDay.day, cashProjection.days[0]);
  assert.ok(liquidityDay.documents.some(row => row.carriedForward && row.direction === 'outflow'));
  assert.equal(liquidityDay.documents.reduce((total, row) => total + BigInt(row.amountMinor), 0n), 6000n);
  const liquidityDayDownload = await app.inject({ url: `${liquidityDayPath}/export`, headers: { cookie: treasury } });
  assert.equal(liquidityDayDownload.statusCode, 200, liquidityDayDownload.payload);
  assert.equal(liquidityDayDownload.headers['content-disposition'], 'attachment; filename="liquidez-documentos-do-dia.json"');
  assert.deepEqual(liquidityDayDownload.json(), { schemaVersion: 1, ...liquidityDay });
  const overdueLiquidityPath = '?direction=OUTFLOW&timing=OVERDUE';
  const overdueLiquidity = await get(`${liquidityDayPath}${overdueLiquidityPath}`, treasury);
  assert.deepEqual(overdueLiquidity.day, liquidityDay.day);
  assert.ok(overdueLiquidity.documents.length && overdueLiquidity.documents.every(row => row.carriedForward && row.direction === 'outflow'));
  assert.deepEqual(await get(`${liquidityDayPath}/export${overdueLiquidityPath}`, treasury), { schemaVersion: 1, ...overdueLiquidity });
  const { documentId: projectedOrderId, invoiceId: projectedInvoiceId } = overdueLiquidity.documents[0];
  const liquidityDocumentQuery = new URLSearchParams({ documentId: projectedOrderId, invoiceId: projectedInvoiceId });
  const exactLiquidityDocument = await get(`${liquidityDayPath}?${liquidityDocumentQuery}`, treasury);
  assert.deepEqual(exactLiquidityDocument.day, liquidityDay.day);
  assert.ok(exactLiquidityDocument.documents.length && exactLiquidityDocument.documents.every(row =>
    row.documentId === projectedOrderId && row.invoiceId === projectedInvoiceId));
  assert.deepEqual(await get(`${liquidityDayPath}/export?${liquidityDocumentQuery}`, treasury), { schemaVersion: 1, ...exactLiquidityDocument });
  const projectedDocumentAmount = exactLiquidityDocument.documents[0].amountMinor;
  liquidityDocumentQuery.set('minAmountMinor', projectedDocumentAmount);
  liquidityDocumentQuery.set('maxAmountMinor', projectedDocumentAmount);
  const amountFilteredLiquidity = await get(`${liquidityDayPath}?${liquidityDocumentQuery}`, treasury);
  assert.deepEqual(amountFilteredLiquidity.day, liquidityDay.day);
  assert.ok(amountFilteredLiquidity.documents.length > 0 && amountFilteredLiquidity.documents.every(row => row.amountMinor === projectedDocumentAmount));
  assert.deepEqual(await get(`${liquidityDayPath}/export?${liquidityDocumentQuery}`, treasury), { schemaVersion: 1, ...amountFilteredLiquidity });
  await get(liquidityDayPath, requester, 403);
  const liquidityExclusionsPath = `${liquidityRecordPath}/exclusions`;
  const liquidityExclusionQuery = '?reason=BLOCKED&limit=1';
  const liquidityExclusions = await get(`${liquidityExclusionsPath}${liquidityExclusionQuery}`, treasury);
  assert.deepEqual(liquidityExclusions.totals, { inflowMinor: '0', outflowMinor: cashProjection.blockedMinor });
  assert.deepEqual(await get(`${liquidityExclusionsPath}/export${liquidityExclusionQuery}`, controller),
    { schemaVersion: 1, ...liquidityExclusions });
  await get(`${liquidityExclusionsPath}${liquidityExclusionQuery}`, requester, 403);
  const scenarioComparison = await get(scenarioPath, treasury);
  const { plan: scenarioPlan, projection: scenarioBaseline, scenario: liquidityScenario } = scenarioComparison;
  assert.equal(scenarioPlan.openingMinor, '7000');
  assert.deepEqual(scenarioBaseline, cashProjection);
  assert.deepEqual(liquidityScenario.projection.days[0], { date: '2026-12-20', inflowMinor: '0', outflowMinor: '6000', closingMinor: '3000', shortfallMinor: '0' });
  assert.equal(liquidityScenario.projection.firstShortfallDate, null);
  assert.deepEqual(liquidityScenario.projection.shortfallPeriods, []);
  assert.ok(scenarioComparison.shortfall.baseline.daysBelowMinimum >= 1);
  assert.equal(scenarioComparison.shortfall.alternative.daysBelowMinimum, 0);
  assert.equal(scenarioComparison.shortfall.alternative.additionalOpeningMinor, '0');
  const scenarioExportPath = `${liquidityRecordPath}/scenario/export?openingMinor=9000&minimumMinor=2000`;
  await get(scenarioExportPath, requester, 403);
  const scenarioDownload = await app.inject({ url: scenarioExportPath, headers: { cookie: treasury } });
  assert.equal(scenarioDownload.statusCode, 200, scenarioDownload.payload);
  assert.equal(scenarioDownload.headers['content-disposition'], 'attachment; filename="comparacao-cenarios-liquidez.json"');
  assert.equal(scenarioDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(scenarioDownload.json(), { schemaVersion: 1, ...scenarioComparison });
  const fundingScenarioReport = await get(`${scenarioPath}&fundingLimitMinor=0`, treasury);
  const { fundingComparison: scenarioFunding, ...comparisonWithoutFunding } = fundingScenarioReport;
  assert.deepEqual(comparisonWithoutFunding, scenarioComparison);
  assert.equal(scenarioFunding.baseline.limitMinor, '0');
  assert.deepEqual(scenarioFunding.baseline.contributions, []);
  assert.equal(scenarioFunding.baseline.unfundedDays, scenarioComparison.shortfall.baseline.daysBelowMinimum);
  assert.equal(scenarioFunding.alternative.unfundedDays, 0);
  assert.deepEqual(await get(`${scenarioExportPath}&fundingLimitMinor=0`, controller), { schemaVersion: 1, ...fundingScenarioReport });
  const scenarioWithDeferredFunding = await get(`${scenarioPath}&${delayedFundingQuery}`, treasury);
  assert.deepEqual(scenarioWithDeferredFunding.fundingComparison.baseline, liquidityWithDeferredFunding.fundingSchedule);
  assert.equal(scenarioWithDeferredFunding.fundingComparison.alternative.availableFrom, '2026-12-21');
  assert.deepEqual(await get(`${scenarioExportPath}&${delayedFundingQuery}`, controller), { schemaVersion: 1, ...scenarioWithDeferredFunding });
  const monthlyLiquidityScenario = await get(`${scenarioPath}&monthly=1`, treasury);
  assert.equal(monthlyLiquidityScenario.months[0].month, '2026-12');
  assert.equal(monthlyLiquidityScenario.months[0].variation.openingMinor, '2000');
  assert.equal(monthlyLiquidityScenario.months[0].variation.closingMinor, '2000');
  assert.deepEqual(await get(`${scenarioExportPath}&monthly=1`, controller), { schemaVersion: 1, ...monthlyLiquidityScenario });
  const adjustmentQuery = '&adjustmentDate=2026-12-20&adjustmentDirection=OUTFLOW&adjustmentMinor=1200';
  const adjustedLiquidity = await get(`${scenarioPath}${adjustmentQuery}`, treasury);
  assert.deepEqual(adjustedLiquidity.projection, cashProjection);
  assert.deepEqual(adjustedLiquidity.scenario.adjustment, { date: '2026-12-20', direction: 'OUTFLOW', amountMinor: '1200' });
  assert.equal(adjustedLiquidity.scenario.projection.days[0].closingMinor, '1800');
  assert.deepEqual(await get(`${scenarioExportPath}${adjustmentQuery}`, treasury), { schemaVersion: 1, ...adjustedLiquidity });
  const extraordinaryFlows = [
    { date: '2026-12-20', direction: 'OUTFLOW', amountMinor: '1200' },
    { date: '2026-12-20', direction: 'INFLOW', amountMinor: '500' },
  ];
  const extraordinaryQuery = `&${new URLSearchParams({ adjustments: JSON.stringify(extraordinaryFlows) })}`;
  const extraordinaryScenario = await get(`${scenarioPath}${extraordinaryQuery}`, treasury);
  assert.deepEqual(extraordinaryScenario.scenario.adjustments, extraordinaryFlows);
  assert.equal(extraordinaryScenario.scenario.projection.days[0].closingMinor, '2300');
  assert.deepEqual(await get(`${scenarioExportPath}${extraordinaryQuery}`, treasury), { schemaVersion: 1, ...extraordinaryScenario });
  const delayedLiquidity = await get(`${scenarioPath}&receiptDelayDays=1`, treasury);
  assert.deepEqual(delayedLiquidity.projection, cashProjection);
  assert.equal(delayedLiquidity.scenario.receiptDelay.days, 1);
  assert.deepEqual(await get(`${scenarioExportPath}&receiptDelayDays=1`, treasury), { schemaVersion: 1, ...delayedLiquidity });
  const combinedLiquidity = await get(`${scenarioPath}&receiptDelayDays=1&outflowAdvanceDays=2`, treasury);
  assert.deepEqual(combinedLiquidity.projection, cashProjection);
  assert.deepEqual(combinedLiquidity.scenario.receiptDelay, delayedLiquidity.scenario.receiptDelay);
  assert.equal(combinedLiquidity.scenario.outflowAdvance.days, 2);
  assert.deepEqual(await get(`${scenarioExportPath}&receiptDelayDays=1&outflowAdvanceDays=2`, treasury),
    { schemaVersion: 1, ...combinedLiquidity });
  const shiftedSelection = '&receiptDelayDays=1&outflowAdvanceDays=2&shiftedLimit=1';
  const shiftedLiquidity = await get(`${scenarioPath}${shiftedSelection}`, treasury);
  assert.equal(shiftedLiquidity.scenario.shiftedDocuments.pagination.limit, 1);
  assert.equal(shiftedLiquidity.scenario.shiftedDocuments.pagination.total,
    combinedLiquidity.scenario.receiptDelay.affectedDocumentCount + combinedLiquidity.scenario.outflowAdvance.affectedDocumentCount);
  assert.deepEqual(await get(`${scenarioExportPath}${shiftedSelection}`, treasury), { schemaVersion: 1, ...shiftedLiquidity });

  const nif = await post(masterData, '/api/localization/nif/validate', { nif: 'PT500000018' });
  assert.deepEqual(nif.json(), { valid: true, normalized: '500000018', verification: 'structural' });
  const portuguese = await post(masterData, '/api/catalog/partners', { name: 'Fornecedor de teste português', taxCountry: 'PT',
    taxId: 'PT500000018', kind: 'supplier' });
  assert.equal(portuguese.statusCode, 201, portuguese.payload);
  const portugueseSupplier = portuguese.json().partner;
  assert.equal(portugueseSupplier.taxCountry, 'PT');
  assert.equal(portugueseSupplier.taxId, '500000018');
  const foreignPurchase = await expectPurchase(post(requester, '/api/purchases', { items: input.items, supplierId: portugueseSupplier.id }), 201);
  const domesticIntake = await post(accounts, fiscalUrl, { purchaseId: foreignPurchase.id, xml });
  assert.equal(domesticIntake.statusCode, 422, domesticIntake.payload);
  assert.equal(domesticIntake.json().code, 'NFE_FOREIGN_SUPPLIER');

  const countsUrl = '/api/inventory/counts';
  const opened = await post(warehouse, countsUrl, { sku: 'CAIXA' });
  assert.equal(opened.statusCode, 201, opened.payload);
  const count = opened.json().count;
  assert.equal(count.expectedOnHand, 105);
  const countAction = `${countsUrl}/${count.id}/actions`;
  assert.equal((await post(warehouse, `${countAction}/submit`, { quantity: 103 })).statusCode, 200);
  const adjusted = await post(controller, `${countAction}/approve`, { reason: 'Recontagem validada' });
  assert.equal(adjusted.statusCode, 200, adjusted.payload);
  assert.equal(adjusted.json().count.status, 'APPROVED');
  const approvedCounts = await get(`${countsUrl}?status=APPROVED`, controller);
  assert.ok(approvedCounts.counts.some(row => row.id === count.id));
  assert.ok(approvedCounts.counts.every(row => row.status === 'APPROVED'));
  const openCounts = await get(`${countsUrl}?status=OPEN`, warehouse);
  assert.ok(openCounts.counts.every(row => row.status === 'OPEN'));
  assert.equal((await get(`${countsUrl}?status=INVALID`, warehouse, 400)).code, 'INVALID_INVENTORY_COUNT_STATUS');
  await get(`${countsUrl}?status=APPROVED`, requester, 403);
  const countExportPath = `${countsUrl}/export?status=APPROVED`;
  await get(countExportPath, requester, 403);
  const countDownload = await app.inject({ url: countExportPath, headers: { cookie: controller } });
  assert.equal(countDownload.statusCode, 200, countDownload.payload);
  assert.equal(countDownload.headers['content-disposition'], 'attachment; filename="contagens-ciclicas.json"');
  assert.equal(countDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(countDownload.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedCounts, truncated: false });
  const countFilters = { status: 'APPROVED', sku: 'CAIXA', countId: count.id, result: 'SHORTAGE' };
  const countQuery = new URLSearchParams(countFilters);
  const matchedCounts = await get(`${countsUrl}?${countQuery}`, controller);
  assert.deepEqual(matchedCounts.counts.map(row => row.id), [count.id]);
  const inventoryCountDay = count.openedAt.slice(0, 10);
  const openedCountQuery = `${countQuery}&openedFrom=${inventoryCountDay}&openedTo=${inventoryCountDay}&limit=1`;
  const openedCountPage = await get(`${countsUrl}?${openedCountQuery}`, controller);
  assert.equal(openedCountPage.total, '1');
  assert.deepEqual(openedCountPage.counts, matchedCounts.counts);
  const openedCountFile = await get(`${countsUrl}/export?${openedCountQuery}`, controller);
  assert.deepEqual(openedCountFile, { schemaVersion: 1, ...openedCountPage,
    filters: { ...countFilters, openedFrom: inventoryCountDay, openedTo: inventoryCountDay, limit: 1 } });
  assert.deepEqual(await get(`${countsUrl}/export?${countQuery}`, controller), {
    schemaVersion: 1, filters: countFilters, ...matchedCounts, truncated: false,
  });
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 103, reserved: 0 });
  const adjustmentReviewPath = '/api/stock/inventory-adjustments?sku=CAIXA';
  await get(adjustmentReviewPath, warehouse, 403);
  assert.ok(!(await get(adjustmentReviewPath, accountingManager)).adjustments.some(row => row.countId === count.id));
  const inventoryTrace = (await get(adjustmentReviewPath, controller)).adjustments.find(row => row.countId === count.id);
  assert.ok(inventoryTrace, 'A controladoria deve localizar o ajuste aprovado da própria filial');
  assert.equal(inventoryTrace.status, 'TRACE_CONFIRMED');
  assert.equal(inventoryTrace.valuationStatus, 'PENDING_COST_BASIS');
  assert.equal(inventoryTrace.postingReadiness.status, 'BLOCKED');
  assert.ok(inventoryTrace.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
  assert.ok(!inventoryTrace.postingReadiness.blockers.includes('PHYSICAL_TRACE_UNCONFIRMED'));
  assert.equal(String(inventoryTrace.expectedDelta), '-2');
  assert.equal(inventoryTrace.movements.length, 1);
  const exactAdjustmentQuery = new URLSearchParams({ countId: count.id, sku: 'CAIXA', status: 'TRACE_CONFIRMED' });
  const adjustmentByCount = await get(`/api/stock/inventory-adjustments?${exactAdjustmentQuery}`, controller);
  assert.equal(adjustmentByCount.countId, count.id);
  assert.deepEqual(adjustmentByCount.adjustments, [inventoryTrace]);
  assert.deepEqual(await get(`/api/stock/inventory-adjustments/export?${exactAdjustmentQuery}`, controller),
    { schemaVersion: 1, ...adjustmentByCount });
  assert.deepEqual((await get(`/api/stock/inventory-adjustments?${exactAdjustmentQuery}`, accountingManager)).adjustments, []);
  const adjustmentDossierPath = `/api/stock/inventory-adjustments/${count.id}/export`;
  const adjustmentDossier = await app.inject({ url: adjustmentDossierPath, headers: { cookie: controller } });
  assert.equal(adjustmentDossier.statusCode, 200, adjustmentDossier.payload);
  assert.equal(adjustmentDossier.headers['content-disposition'], 'attachment; filename="dossie-ajuste-inventario.json"');
  assert.equal(adjustmentDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(adjustmentDossier.json(), { schemaVersion: 1, adjustment: inventoryTrace });
  await get(adjustmentDossierPath, accountingManager, 404);
  await get(adjustmentDossierPath, warehouse, 403);
  const valuationPath = `/api/stock/inventory-adjustments/${count.id}/valuation-preview`;
  const valuationInput = { currency: 'BRL', unitCostMinor: '9007199254740993' };
  assert.equal((await post(warehouse, valuationPath, valuationInput)).statusCode, 403);
  const valuationPreview = await post(controller, valuationPath, valuationInput);
  assert.equal(valuationPreview.statusCode, 200, valuationPreview.payload);
  assert.equal(valuationPreview.headers['cache-control'], 'private, no-store');
  assert.equal(valuationPreview.json().valueDeltaMinor, '-18014398509481986');
  assert.equal(valuationPreview.json().adjustment.countId, count.id);
  const costSourcePath = `/api/stock/inventory-adjustments/${count.id}/cost-sources?purchaseId=${secondPurchase}`;
  const costSources = await get(costSourcePath, controller);
  assert.deepEqual(costSources.references.map(row => [row.receiptId, row.status, row.unitPriceMinor, row.indicativeValueMinor]),
    [['R-100', 'CONFIRMED_REFERENCE', '1200', '-2400']]);
  const costSourceFile = await app.inject({ url: `${costSourcePath}&download=1`, headers: { cookie: controller } });
  assert.equal(costSourceFile.headers['content-disposition'], 'attachment; filename="referencias-custo-ajuste.json"');
  assert.deepEqual(costSourceFile.json(), costSources);
  await get(costSourcePath, warehouse, 403);
  const filteredTrace = await get(`${adjustmentReviewPath}&status=TRACE_CONFIRMED&limit=1`, controller);
  assert.ok(filteredTrace.adjustments.some(row => row.countId === count.id));
  assert.equal(filteredTrace.summary.total, filteredTrace.summary.traceConfirmed);
  assert.equal(filteredTrace.summary.divergent, '0');
  const adjustmentExportPath = '/api/stock/inventory-adjustments/export?sku=CAIXA&status=TRACE_CONFIRMED&limit=1';
  await get(adjustmentExportPath, warehouse, 403);
  const adjustmentDownload = await app.inject({ url: adjustmentExportPath, headers: { cookie: controller } });
  assert.equal(adjustmentDownload.statusCode, 200, adjustmentDownload.payload);
  assert.equal(adjustmentDownload.headers['content-disposition'], 'attachment; filename="ajustes-inventario.json"');
  assert.equal(adjustmentDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(adjustmentDownload.json(), { schemaVersion: 1, ...filteredTrace });
  assert.equal((await get(`${adjustmentReviewPath}&status=MISSING_MOVEMENT`, controller)).summary.total, '0');
  await get(`${adjustmentReviewPath}&status=UNKNOWN`, controller, 400);
  const reconciliation = await app.inject({ url: `/api/accounting/reconciliation?period=${date}`, headers: { cookie: controller } });
  assert.equal(reconciliation.statusCode, 200, reconciliation.payload);
  assert.equal(reconciliation.json().balanced, true, reconciliation.payload);
  assert.ok(reconciliation.json().summary.matched > 0);
  const ledgerExportPath = `/api/accounting/reconciliation/export?period=${date}`;
  await get(ledgerExportPath, warehouse, 403);
  const ledgerExport = await app.inject({ url: ledgerExportPath, headers: { cookie: controller } });
  assert.equal(ledgerExport.statusCode, 200, ledgerExport.payload);
  assert.equal(ledgerExport.headers['content-disposition'], 'attachment; filename="conciliacao-razao.json"');
  assert.equal(ledgerExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(ledgerExport.json(), { schemaVersion: 1, ...reconciliation.json() });

  // Simulate a legacy source document in another branch without its ledger projection.
  await pool.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
    [randomUUID(), 'horizonte', 'horizonte-mg', { journal: openBill.journal }]);
  const rejectedClose = await post(accountingManager, `${periodUrl}/close`, { reason: 'Teste de divergência entre filiais' });
  assert.equal(rejectedClose.statusCode, 409, rejectedClose.payload);
  assert.equal(rejectedClose.json().code, 'ACCOUNTING_RECONCILIATION_REQUIRED');
  const { rows: [currentPeriod] } = await pool.query('SELECT status FROM erp_accounting_period WHERE company_id = $1 AND period = $2',
    ['horizonte', `${date}-01`]);
  assert.equal(currentPeriod.status, 'OPEN');

  const accountsUrl = '/api/accounting/accounts';
  const chart = await app.inject({ url: accountsUrl, headers: { cookie: controller } });
  assert.equal(chart.statusCode, 200, chart.payload);
  assert.ok(chart.json().accounts.some(account => account.code === 'INVENTORY' && account.postable));
  const accountDraft = { code: '1.5', name: 'Ativos de teste', type: 'ASSET', postable: false, reason: 'Plano corporativo' };
  const newAccount = await post(accountingManager, accountsUrl, accountDraft);
  assert.equal(newAccount.statusCode, 201, newAccount.payload);
  const accountCode = newAccount.json().account.code;
  const revisedAccount = await post(accountingManager, `${accountsUrl}/${accountCode}/revisions`,
    { version: 1, name: 'Ativo operacional', reason: 'Padronização do grupo' });
  assert.equal(revisedAccount.statusCode, 200, revisedAccount.payload);
  const history = await app.inject({ url: `${accountsUrl}/${accountCode}/history?beforeVersion=2`, headers: { cookie: controller } });
  assert.equal(history.statusCode, 200, history.payload);
  assert.deepEqual(history.json().history.map(row => row.version), [1]);
  const chartUsagePath = `${accountsUrl}/SALES/sales-rule-usage`;
  await get(chartUsagePath, requester, 403);
  assert.deepEqual(await get(chartUsagePath, controller), {
    schemaVersion: 1, accountCode: 'SALES', total: '0', branchTotal: '0', rules: [], truncated: false,
  });
  const chartUsageDownload = await app.inject({ url: `${chartUsagePath}?download=1`, headers: { cookie: controller } });
  assert.equal(chartUsageDownload.statusCode, 200, chartUsageDownload.payload);
  assert.equal(chartUsageDownload.headers['content-disposition'], 'attachment; filename="uso-conta-regras-venda.json"');
  assert.deepEqual(chartUsageDownload.json(), await get(chartUsagePath, controller));
  const chartQuery = new URLSearchParams({ cursor: accountCode });
  const chartPage = await get(`${accountsUrl}?${chartQuery}`, controller);
  const chartExportPath = `${accountsUrl}/export?${chartQuery}`;
  await get(chartExportPath, requester, 403);
  const chartDownload = await app.inject({ url: chartExportPath, headers: { cookie: controller } });
  assert.equal(chartDownload.statusCode, 200, chartDownload.payload);
  assert.equal(chartDownload.headers['content-disposition'], 'attachment; filename="plano-de-contas.json"');
  assert.equal(chartDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(chartDownload.json(), { schemaVersion: 1, filters: { cursor: accountCode }, ...chartPage });
  const chartFilterQuery = `?code=${accountCode}&type=ASSET&active=true&postable=false`;
  const selectedChart = await get(`${accountsUrl}${chartFilterQuery}`, controller);
  assert.deepEqual(selectedChart.accounts.map(row => row.code), [accountCode]);
  assert.deepEqual(await get(`${accountsUrl}/export${chartFilterQuery}`, controller), {
    schemaVersion: 1, filters: { cursor: null, code: accountCode, type: 'ASSET', active: true, postable: false }, ...selectedChart,
  });
  const chartSubtreeQuery = '?subtreeCode=1&postable=true';
  const chartSubtree = await get(`${accountsUrl}${chartSubtreeQuery}`, controller);
  assert.ok(chartSubtree.accounts.some(row => row.code === 'INVENTORY'));
  assert.ok(chartSubtree.accounts.every(row => row.postable && row.type === 'ASSET'));
  assert.deepEqual(await get(`${accountsUrl}/export${chartSubtreeQuery}`, controller), {
    schemaVersion: 1, filters: { cursor: null, subtreeCode: '1', postable: true }, ...chartSubtree,
  });

  const [planner, productionManager] = await Promise.all(['horizonte-sp-manufacturing_planner', 'horizonte-sp-manufacturing_manager'].map(login));
  for (const [sku, name] of [['CAIXA', 'Caixa'], ['KIT', 'Kit de teste']]) {
    const res = await post(masterData, '/api/catalog/products', { sku, name, unit: 'UN' });
    assert.equal(res.statusCode, 201, res.payload);
  }
  const billUrl = '/api/manufacturing/boms';
  const newBill = await post(planner, billUrl, { sku: 'KIT', components: [{ sku: 'CAIXA', quantity: 1 }] });
  assert.equal(newBill.statusCode, 201, newBill.payload);
  const materialStructure = newBill.json().bill;
  const activated = await post(productionManager, `${billUrl}/${materialStructure.id}/actions/activate`, { reason: 'Estrutura validada' });
  assert.equal(activated.statusCode, 200, activated.payload);
  assert.equal(activated.json().bill.status, 'ACTIVE');
  const billsForKit = await get(`${billUrl}?sku=KIT`, planner);
  const billExportPath = `${billUrl}/export?sku=KIT`;
  await get(billExportPath, requester, 403);
  const billDownload = await app.inject({ url: billExportPath, headers: { cookie: planner } });
  assert.equal(billDownload.statusCode, 200, billDownload.payload);
  assert.equal(billDownload.headers['content-disposition'], 'attachment; filename="estruturas-materiais.json"');
  assert.equal(billDownload.headers['cache-control'], 'private, no-store');
  assert.ok(billsForKit.bills.some(bill => bill.id === materialStructure.id));
  assert.deepEqual(billDownload.json(), { schemaVersion: 1, filters: { sku: 'KIT' }, ...billsForKit, truncated: false });
  const bomComponentQuery = 'sku=KIT&componentSku=CAIXA&status=ACTIVE&limit=1';
  const bomComponentPage = await get(`${billUrl}?${bomComponentQuery}`, planner);
  assert.deepEqual(bomComponentPage.bills.map(bill => bill.id), [materialStructure.id]);
  assert.equal(bomComponentPage.total, '1');
  assert.equal(bomComponentPage.nextCursor, null);
  assert.deepEqual(await get(`${billUrl}/export?${bomComponentQuery}`, planner), { schemaVersion: 1,
    filters: { sku: 'KIT', componentSku: 'CAIXA', status: 'ACTIVE', limit: 1 }, ...bomComponentPage });
  const billCutoff = bomComponentPage.bills[0].activatedAt.slice(0, 10);
  const historicalBills = await get(`${billUrl}?${bomComponentQuery}&asOf=${billCutoff}`, planner);
  assert.deepEqual(historicalBills, { ...bomComponentPage, asOf: billCutoff });
  assert.deepEqual(await get(`${billUrl}/export?${bomComponentQuery}&asOf=${billCutoff}`, planner), { schemaVersion: 1,
    filters: { sku: 'KIT', componentSku: 'CAIXA', status: 'ACTIVE', limit: 1, asOf: billCutoff }, ...historicalBills });
  const materialScenario = { asOf: '2026-12-20', demands: [
    { sku: 'KIT', quantity: 120, dueDate: '2026-12-25' },
  ] };
  const materialPlan = await post(planner, '/api/planning/materials', materialScenario);
  assert.equal(materialPlan.statusCode, 200, materialPlan.payload);
  const { suggestions } = materialPlan.json().plan;
  assert.equal(suggestions.find(row => row.sku === 'KIT').quantity, 120);
  assert.equal(suggestions.find(row => row.sku === 'CAIXA').quantity, 17);
  const materialExportPath = '/api/planning/materials/export';
  assert.equal((await post(warehouse, materialExportPath, materialScenario)).statusCode, 403);
  const materialDownload = await post(planner, materialExportPath, materialScenario);
  assert.equal(materialDownload.statusCode, 200, materialDownload.payload);
  assert.equal(materialDownload.headers['content-disposition'], 'attachment; filename="planejamento-materiais.json"');
  assert.equal(materialDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(materialDownload.json(), { schemaVersion: 1,
    scenario: { ...materialScenario, policies: [], scheduledReceipts: [] }, plan: materialPlan.json().plan });
  const historicalMaterialScenario = { ...materialScenario, bomAsOf: billCutoff };
  const historicalMaterial = await post(planner, '/api/planning/materials', historicalMaterialScenario);
  assert.equal(historicalMaterial.statusCode, 200, historicalMaterial.payload);
  const { bomBasis, ...historicalPlan } = historicalMaterial.json().plan;
  assert.deepEqual(historicalPlan, materialPlan.json().plan);
  assert.deepEqual(bomBasis, { asOf: billCutoff, revisions: [{ sku: 'KIT', id: materialStructure.id, revision: materialStructure.revision }] });
  const historicalMaterialDownload = await post(planner, materialExportPath, historicalMaterialScenario);
  assert.deepEqual(historicalMaterialDownload.json(), { schemaVersion: 1,
    scenario: { ...historicalMaterialScenario, policies: [], scheduledReceipts: [] }, plan: historicalMaterial.json().plan });
  const beforeBom = await post(planner, '/api/planning/materials', { ...materialScenario, bomAsOf: '2000-01-01' });
  assert.equal(beforeBom.statusCode, 200, beforeBom.payload);
  assert.deepEqual(beforeBom.json().plan.bomBasis.revisions, []);
  assert.deepEqual(beforeBom.json().plan.suggestions.map(row => [row.sku, row.action]), [['KIT', 'PURCHASE']]);
  const purchaseReceiptsPath = '/api/planning/materials/purchase-receipts';
  const purchaseReceiptsQuery = '?sku=SEM-COMPRA&asOf=2026-12-20&through=2026-12-25&window=IN_HORIZON';
  await get(`${purchaseReceiptsPath}${purchaseReceiptsQuery}`, warehouse, 403);
  const purchaseReceipts = await get(`${purchaseReceiptsPath}${purchaseReceiptsQuery}`, planner);
  assert.deepEqual(purchaseReceipts, { sku: 'SEM-COMPRA', asOf: '2026-12-20', through: '2026-12-25',
    window: 'IN_HORIZON', summary: [], orders: [], truncated: false });
  assert.deepEqual(await get(`${purchaseReceiptsPath}/export${purchaseReceiptsQuery}`, planner),
    { schemaVersion: 1, ...purchaseReceipts });
  const pagedPurchaseReceipts = await get(`${purchaseReceiptsPath}${purchaseReceiptsQuery}&limit=1`, planner);
  assert.deepEqual(pagedPurchaseReceipts, { ...purchaseReceipts, filteredCount: '0', nextCursor: null });
  assert.deepEqual(await get(`${purchaseReceiptsPath}/export${purchaseReceiptsQuery}&limit=1`, planner),
    { schemaVersion: 1, ...pagedPurchaseReceipts });
  const demandReceiptsPath = `${purchaseReceiptsPath}${purchaseReceiptsQuery}&demandQuantity=4`;
  const demandReceipts = await get(demandReceiptsPath, planner);
  assert.deepEqual(demandReceipts.coverage,
    { demandQuantity: '4', inHorizonQuantity: '0', uncoveredQuantity: '4', status: 'NO_PURCHASE_RECEIPTS' });
  assert.equal(demandReceipts.coverageDate, null);
  const emptyDemandTimeline = await get(`${demandReceiptsPath}&timeline=1`, planner);
  assert.deepEqual(emptyDemandTimeline.coverageTimeline, { dateCount: 0, truncated: false, dates: [] });
  assert.deepEqual(await get(`${purchaseReceiptsPath}/export${purchaseReceiptsQuery}&demandQuantity=4`, planner),
    { schemaVersion: 1, ...demandReceipts });
  const requiredReceiptQuery = `${purchaseReceiptsQuery}&demandQuantity=4&requiredBy=2026-12-22`;
  const requiredReceipts = await get(`${purchaseReceiptsPath}${requiredReceiptQuery}`, planner);
  assert.deepEqual(requiredReceipts.coverageByRequiredDate, { requiredBy: '2026-12-22', quantityThroughDate: '0',
    quantityAfterDate: '0', uncoveredQuantity: '4', status: 'NO_PURCHASE_RECEIPTS' });
  assert.deepEqual(await get(`${purchaseReceiptsPath}/export${requiredReceiptQuery}`, planner), { schemaVersion: 1, ...requiredReceipts });
  const comparisonPath = '/api/planning/materials/compare';
  const comparisonInput = { ...materialScenario, objective: 'FEWEST_LATE_SUGGESTIONS',
    alternativePolicies: [{ sku: 'KIT', safetyStock: 0, leadTimeDays: 10 }] };
  assert.equal((await post(warehouse, comparisonPath, comparisonInput)).statusCode, 403);
  const materialComparison = await post(planner, comparisonPath, comparisonInput);
  assert.equal(materialComparison.statusCode, 200, materialComparison.payload);
  assert.equal(materialComparison.json().preferred, 'BASE');
  assert.deepEqual(materialComparison.json().base.suggestions, suggestions);
  assert.ok(materialComparison.json().alternative.metrics.lateSuggestions > materialComparison.json().base.metrics.lateSuggestions);
  const historicalComparison = await post(planner, comparisonPath, { ...comparisonInput, bomAsOf: '2000-01-01' });
  assert.equal(historicalComparison.statusCode, 200, historicalComparison.payload);
  assert.deepEqual(historicalComparison.json().scenario.bomBasis, { asOf: '2000-01-01', revisions: [] });
  assert.deepEqual(historicalComparison.json().base.suggestions.map(row => [row.sku, row.action]), [['KIT', 'PURCHASE']]);
  const materialSelectionPath = '/api/planning/materials/select';
  const selectedMaterial = await post(planner, materialSelectionPath, { ...materialScenario, objective: 'FEWEST_LATE_SUGGESTIONS',
    maxLateSuggestions: 0, candidates: [{ id: 'LONG', policies: comparisonInput.alternativePolicies }] });
  assert.equal(selectedMaterial.statusCode, 200, selectedMaterial.payload);
  assert.equal(selectedMaterial.json().selectedId, 'BASE');
  assert.deepEqual(selectedMaterial.json().candidates.map(row => [row.id, row.feasible]), [['BASE', true], ['LONG', false]]);
  const selectedProposalPath = '/api/planning/proposals/from-selection';
  const selectedProposalInput = { reference: 'REPOSICAO-CENARIO-01', reason: 'Aplicar cenário vencedor', expectedSelectedId: 'BASE',
    selection: { ...materialScenario, objective: 'FEWEST_LATE_SUGGESTIONS', maxLateSuggestions: 0,
      candidates: [{ id: 'LONG', policies: comparisonInput.alternativePolicies }] } };
  const historicalSelection = { ...selectedProposalInput.selection, bomAsOf: billCutoff };
  const historicalSelectionResult = await post(planner, materialSelectionPath, historicalSelection);
  assert.equal(historicalSelectionResult.statusCode, 200, historicalSelectionResult.payload);
  assert.deepEqual(historicalSelectionResult.json().scenario.bomBasis, bomBasis);
  const historicalProposal = await post(planner, selectedProposalPath, { ...selectedProposalInput, selection: historicalSelection });
  assert.equal(historicalProposal.statusCode, 400, historicalProposal.payload);
  assert.equal(historicalProposal.json().code, 'INVALID_REPLENISHMENT_PROPOSAL');
  assert.equal((await post(planner, selectedProposalPath, { ...selectedProposalInput, expectedSelectedId: 'LONG' })).statusCode, 409);
  const selectedProposalKey = randomUUID();
  const selectionProposal = await post(planner, selectedProposalPath, selectedProposalInput, selectedProposalKey);
  assert.equal(selectionProposal.statusCode, 201, selectionProposal.payload);
  assert.equal(selectionProposal.json().proposal.status, 'PENDING');
  assert.equal(selectionProposal.json().proposal.plan.selection.selectedId, 'BASE');
  assert.deepEqual((await post(planner, selectedProposalPath, selectedProposalInput, selectedProposalKey)).json(), selectionProposal.json());
  const selectionReviewPath = `/api/planning/proposals/${selectionProposal.json().proposal.id}/selection-review`;
  await get(selectionReviewPath, warehouse, 403);
  const selectionReview = await get(selectionReviewPath, productionManager);
  assert.equal(selectionReview.status, 'MATCH');
  assert.equal(selectionReview.recalculated.selectedId, 'BASE');
  assert.equal(selectionReview.suggestionsChanged, false);
  const proposalForConversionResponse = await post(planner, selectedProposalPath, {
    ...selectedProposalInput, reference: 'REPOSICAO-CENARIO-CONVERSAO',
  });
  assert.equal(proposalForConversionResponse.statusCode, 201, proposalForConversionResponse.payload);
  const proposalForConversion = proposalForConversionResponse.json().proposal;
  const proposalConversionPath = `/api/planning/proposals/${proposalForConversion.id}`;
  assert.equal((await post(productionManager, `${proposalConversionPath}/review`,
    { decision: 'approve', reason: 'Cenário confirmado antes da mudança' })).statusCode, 200);
  const generatedMaterialsPath = '/api/planning/materials/generate';
  const materialGrid = { ...materialScenario, objective: 'FEWEST_LATE_SUGGESTIONS', maxLateSuggestions: 0,
    grid: { sku: 'KIT', safetyStocks: [0], leadTimeDays: [10, 0] } };
  assert.equal((await post(warehouse, generatedMaterialsPath, materialGrid)).statusCode, 403);
  const generatedMaterials = await post(planner, generatedMaterialsPath, materialGrid);
  assert.equal(generatedMaterials.statusCode, 200, generatedMaterials.payload);
  assert.deepEqual(generatedMaterials.json().grid.leadTimeDays, [0, 10]);
  assert.deepEqual(generatedMaterials.json().candidates.map(row => [row.id, row.feasible]), [['BASE', true], ['G1', true], ['G2', false]]);
  const historicalGrid = await post(planner, generatedMaterialsPath, { ...materialGrid, bomAsOf: billCutoff });
  assert.equal(historicalGrid.statusCode, 200, historicalGrid.payload);
  assert.deepEqual(historicalGrid.json().scenario.bomBasis, bomBasis);
  assert.deepEqual(historicalGrid.json().candidates, generatedMaterials.json().candidates);
  const generatedWithTieBreak = await post(planner, generatedMaterialsPath, {
    ...materialGrid, secondaryObjective: 'FEWEST_PURCHASE_SUGGESTIONS',
  });
  assert.equal(generatedWithTieBreak.statusCode, 200, generatedWithTieBreak.payload);
  assert.equal(generatedWithTieBreak.json().secondaryObjective, 'FEWEST_PURCHASE_SUGGESTIONS');
  assert.deepEqual(generatedWithTieBreak.json().bestIds, ['BASE', 'G1']);
  const purchaseLimitedMaterials = await post(planner, generatedMaterialsPath, { ...materialGrid, maxPurchaseSuggestions: 0 });
  assert.equal(purchaseLimitedMaterials.statusCode, 200, purchaseLimitedMaterials.payload);
  assert.equal(purchaseLimitedMaterials.json().status, 'INFEASIBLE');
  assert.deepEqual(purchaseLimitedMaterials.json().candidates[0].violations, ['MAX_PURCHASE_SUGGESTIONS_EXCEEDED']);
  assert.deepEqual(purchaseLimitedMaterials.json().candidates[2].violations,
    ['MAX_LATE_SUGGESTIONS_EXCEEDED', 'MAX_PURCHASE_SUGGESTIONS_EXCEEDED']);
  const policyUrl = '/api/planning/policies';
  const policyInput = { sku: 'CAIXA', version: 0, effectiveFrom: '2026-12-20', safetyStock: 10, leadTimeDays: 2, reason: 'Estoque mínimo do piloto' };
  assert.equal((await post(planner, policyUrl, policyInput)).statusCode, 403);
  const savedPolicy = await post(productionManager, policyUrl, policyInput);
  assert.equal(savedPolicy.statusCode, 201, savedPolicy.payload);
  const policyDossierPath = `${policyUrl}/revision/export?sku=CAIXA&version=1`;
  const policyDossier = await app.inject({ url: policyDossierPath, headers: { cookie: planner } });
  assert.equal(policyDossier.statusCode, 200, policyDossier.payload);
  assert.equal(policyDossier.headers['cache-control'], 'private, no-store');
  assert.equal(policyDossier.headers['content-disposition'], 'attachment; filename="dossie-politica-materiais.json"');
  assert.deepEqual(policyDossier.json(), { schemaVersion: 1, policy: savedPolicy.json().policy, previous: null, changedFields: [] });
  await get(policyDossierPath, requester, 403);
  const updatedPlan = await post(planner, '/api/planning/materials', {
    asOf: '2026-12-20', demands: [{ sku: 'KIT', quantity: 120, dueDate: '2026-12-25' }],
  });
  assert.equal(updatedPlan.statusCode, 200, updatedPlan.payload);
  assert.equal(updatedPlan.json().plan.suggestions.find(row => row.sku === 'CAIXA').quantity, 27);
  assert.equal(updatedPlan.json().plan.policyVersions[0].version, 1);
  const changedSelection = await get(selectionReviewPath, productionManager);
  assert.equal(changedSelection.status, 'CHANGED');
  const changedBoxSuggestion = changedSelection.suggestionDiff.rows.find(row => row.sku === 'CAIXA' && row.action === 'PURCHASE');
  assert.equal(changedBoxSuggestion.status, 'CHANGED');
  assert.equal(changedBoxSuggestion.before.quantity, 17);
  assert.equal(changedBoxSuggestion.after.quantity, 27);
  assert.ok(changedBoxSuggestion.changedFields.includes('quantity'));
  const changedDiffOnly = await get(`${selectionReviewPath}?differenceStatus=CHANGED`, productionManager);
  assert.equal(changedDiffOnly.filters.differenceStatus, 'CHANGED');
  assert.equal(new Date(changedDiffOnly.checkedAt).toISOString(), changedDiffOnly.checkedAt);
  assert.deepEqual(changedDiffOnly.suggestionDiff.summary, changedSelection.suggestionDiff.summary);
  assert.ok(changedDiffOnly.suggestionDiff.rows.every(row => row.status === 'CHANGED'));
  assert.equal((await get(`${selectionReviewPath}?differenceStatus=OTHER`, productionManager, 400)).code, 'INVALID_REPLENISHMENT_DIFFERENCE_STATUS');
  const staleProposalPath = `/api/planning/proposals/${selectionProposal.json().proposal.id}/review`;
  const refusedApproval = await post(productionManager, staleProposalPath, {
    decision: 'approve', reason: 'Conferir a proposta depois da alteração de política',
  });
  assert.equal(refusedApproval.statusCode, 409, refusedApproval.payload);
  assert.equal(refusedApproval.json().code, 'REPLENISHMENT_SELECTION_CHANGED');
  assert.ok((await get('/api/planning/proposals?status=PENDING', planner)).proposals.some(row => row.id === selectionProposal.json().proposal.id));
  const changedPurchaseLine = proposalForConversion.plan.suggestions.findIndex(row => row.action === 'PURCHASE') + 1;
  const changedProductionLine = proposalForConversion.plan.suggestions.findIndex(row => row.action === 'MANUFACTURE') + 1;
  const stalePurchaseConversion = await post(requester, `${proposalConversionPath}/purchases`, {
    lineNumber: changedPurchaseLine, supplierId: partner.id, unitPriceMinor: 1200, reason: 'Conferir cenário após mudança',
  });
  assert.equal(stalePurchaseConversion.statusCode, 409, stalePurchaseConversion.payload);
  assert.equal(stalePurchaseConversion.json().code, 'REPLENISHMENT_SELECTION_CHANGED');
  const stalePurchasePreview = await post(requester, `${proposalConversionPath}/purchases/preview`, {
    lineNumber: changedPurchaseLine, supplierId: partner.id, unitPriceMinor: 1200, reason: 'Conferir cenário após mudança',
  });
  assert.equal(stalePurchasePreview.statusCode, 200, stalePurchasePreview.payload);
  assert.equal(stalePurchasePreview.json().ready, false);
  assert.equal(stalePurchasePreview.json().blocker.code, 'REPLENISHMENT_SELECTION_CHANGED');
  const staleProductionConversion = await post(planner, `${proposalConversionPath}/production-orders`, {
    lineNumber: changedProductionLine, reason: 'Conferir cenário após mudança',
  });
  assert.equal(staleProductionConversion.statusCode, 409, staleProductionConversion.payload);
  assert.equal(staleProductionConversion.json().code, 'REPLENISHMENT_SELECTION_CHANGED');
  const originalSelectionId = selectionProposal.json().proposal.id;
  const replacementPath = `/api/planning/proposals/${originalSelectionId}/replacement`;
  const replacementInput = { reference: 'REPOSICAO-CENARIO-ATUALIZADO', reason: 'Atualizar sugestões após mudança de política' };
  const replacementKey = randomUUID();
  const replacementResponse = await post(planner, replacementPath, replacementInput, replacementKey);
  assert.equal(replacementResponse.statusCode, 201, replacementResponse.payload);
  const replacement = replacementResponse.json().proposal;
  assert.equal(replacement.status, 'PENDING');
  assert.equal(replacement.plan.selection.replacesProposalId, originalSelectionId);
  assert.deepEqual((await post(planner, replacementPath, replacementInput, replacementKey)).json(), replacementResponse.json());
  const replacedApproval = await post(productionManager, staleProposalPath, { decision: 'approve', reason: 'Revisar proposta anterior' });
  assert.equal(replacedApproval.statusCode, 409, replacedApproval.payload);
  assert.equal(replacedApproval.json().code, 'REPLENISHMENT_ALREADY_REPLACED');
  const replacedProposals = await get('/api/planning/proposals?status=PENDING', planner);
  assert.equal(replacedProposals.proposals.find(row => row.id === originalSelectionId).replacementProposalId, replacement.id);
  const replacedProposalQuery = '?status=PENDING&replacement=REPLACED';
  const replacedProposalList = await get(`/api/planning/proposals${replacedProposalQuery}`, planner);
  assert.equal(replacedProposalList.total, '1');
  assert.deepEqual(replacedProposalList.proposals.map(row => row.id), [originalSelectionId]);
  const currentProposalList = await get('/api/planning/proposals?status=PENDING&replacement=CURRENT', planner);
  assert.ok(currentProposalList.proposals.some(row => row.id === replacement.id));
  assert.ok(currentProposalList.proposals.every(row => !row.replacementProposalId));
  assert.deepEqual(await get(`/api/planning/proposals/export${replacedProposalQuery}`, planner),
    { schemaVersion: 1, filters: { status: 'PENDING', replacement: 'REPLACED' }, ...replacedProposalList });
  const proposalSearch = { reference: replacement.reference.toLowerCase(), sku: replacement.plan.suggestions[0].sku, replacement: 'CURRENT' };
  const proposalSearchQuery = new URLSearchParams(proposalSearch);
  const proposalSearchResult = await get(`/api/planning/proposals?${proposalSearchQuery}`, planner);
  assert.deepEqual(proposalSearchResult.proposals.map(row => row.id), [replacement.id]);
  assert.deepEqual(await get(`/api/planning/proposals/export?${proposalSearchQuery}`, planner), {
    schemaVersion: 1, filters: { status: null, ...proposalSearch }, ...proposalSearchResult,
  });
  const firstSuggestion = replacement.plan.suggestions[0];
  const proposalSuggestionFilters = { ...proposalSearch, suggestionAction: firstSuggestion.action,
    suggestionSchedule: firstSuggestion.late ? 'LATE' : 'ON_TIME' };
  const proposalSuggestionQuery = new URLSearchParams(proposalSuggestionFilters);
  const proposalSuggestionPage = await get(`/api/planning/proposals?${proposalSuggestionQuery}`, planner);
  assert.deepEqual(proposalSuggestionPage.proposals.map(row => row.id), [replacement.id]);
  assert.deepEqual(proposalSuggestionPage.suggestionSummary, [{
    action: firstSuggestion.action, schedule: proposalSuggestionFilters.suggestionSchedule,
    suggestionCount: String(replacement.plan.suggestions.filter(row =>
      row.sku === firstSuggestion.sku && row.action === firstSuggestion.action && row.late === firstSuggestion.late).length), proposalCount: '1',
  }]);
  assert.deepEqual(await get(`/api/planning/proposals/export?${proposalSuggestionQuery}`, planner), {
    schemaVersion: 1, filters: { status: null, ...proposalSuggestionFilters }, ...proposalSuggestionPage,
  });
  const proposalPageQuery = 'status=PENDING&limit=1';
  const proposalFirstPage = await get(`/api/planning/proposals?${proposalPageQuery}`, planner);
  assert.equal(proposalFirstPage.proposals.length, 1);
  assert.ok(proposalFirstPage.nextCursor);
  const proposalSecondQuery = `${proposalPageQuery}&cursor=${proposalFirstPage.nextCursor}`;
  const proposalSecondPage = await get(`/api/planning/proposals?${proposalSecondQuery}`, planner);
  assert.equal(proposalSecondPage.total, proposalFirstPage.total);
  assert.notEqual(proposalSecondPage.proposals[0].id, proposalFirstPage.proposals[0].id);
  assert.deepEqual(await get(`/api/planning/proposals/export?${proposalSecondQuery}`, planner), {
    schemaVersion: 1, filters: { status: 'PENDING', limit: 1, cursor: proposalFirstPage.nextCursor }, ...proposalSecondPage,
  });
  const purchaseSuggestionWindow = '/api/planning/proposals/purchases?dueFrom=2000-01-01&dueTo=2000-01-31&limit=1';
  await get(purchaseSuggestionWindow, planner, 403);
  const purchaseSuggestionPage = await get(purchaseSuggestionWindow, requester);
  assert.deepEqual(purchaseSuggestionPage, { proposals: [], truncated: false, total: '0', nextCursor: null,
    filters: { dueFrom: '2000-01-01', dueTo: '2000-01-31', limit: 1 } });
  assert.deepEqual(await get(purchaseSuggestionWindow.replace('/purchases?', '/purchases/export?'), requester),
    { schemaVersion: 1, ...purchaseSuggestionPage });
  const replacementChainPath = `/api/planning/proposals/${replacement.id}/replacement-chain`;
  await get(replacementChainPath, requester, 403);
  const replacementChain = await get(replacementChainPath, planner);
  assert.deepEqual(replacementChain.proposals.map(row => row.id), [originalSelectionId, replacement.id]);
  assert.equal(replacementChain.proposals[0].replacementProposalId, replacement.id);
  const replacementChainFile = await app.inject({ url: `${replacementChainPath}/export`, headers: { cookie: productionManager } });
  assert.equal(replacementChainFile.statusCode, 200, replacementChainFile.payload);
  assert.equal(replacementChainFile.headers['content-disposition'], 'attachment; filename="historico-reapresentacoes-reposicao.json"');
  assert.deepEqual(replacementChainFile.json(), replacementChain);
  const recordedComparisonPath = `/api/planning/proposals/${originalSelectionId}/replacement-comparison`;
  await get(recordedComparisonPath, requester, 403);
  await get(`/api/planning/proposals/${replacement.id}/replacement-comparison`, planner, 409);
  const recordedComparison = await get(`${recordedComparisonPath}?differenceStatus=CHANGED`, planner);
  assert.equal(recordedComparison.original.id, originalSelectionId);
  assert.equal(recordedComparison.replacement.id, replacement.id);
  const recordedBoxSuggestion = recordedComparison.suggestionDiff.rows.find(row => row.sku === 'CAIXA');
  assert.deepEqual([recordedBoxSuggestion.before.quantity, recordedBoxSuggestion.after.quantity], [17, 27]);
  const recordedComparisonFile = await app.inject({
    url: `${recordedComparisonPath}/export?differenceStatus=CHANGED`, headers: { cookie: planner },
  });
  assert.equal(recordedComparisonFile.statusCode, 200, recordedComparisonFile.payload);
  assert.equal(recordedComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-propostas-reposicao.json"');
  assert.deepEqual(recordedComparisonFile.json().suggestionDiff, recordedComparison.suggestionDiff);
  const batchSelectionPath = '/api/planning/proposals/selection-review';
  const selectionBatchInput = { proposalIds: [originalSelectionId, replacement.id] };
  assert.equal((await post(requester, batchSelectionPath, selectionBatchInput)).statusCode, 403);
  const selectionBatch = await post(productionManager, batchSelectionPath, selectionBatchInput);
  assert.equal(selectionBatch.statusCode, 200, selectionBatch.payload);
  assert.deepEqual(selectionBatch.json().summary, { total: 2, match: 1, changed: 0, unavailable: 1 });
  assert.deepEqual(selectionBatch.json().filters.proposalIds, selectionBatchInput.proposalIds);
  assert.equal(new Date(selectionBatch.json().checkedAt).toISOString(), selectionBatch.json().checkedAt);
  assert.equal(selectionBatch.json().proposals[1].criteria.asOf, materialScenario.asOf);
  assert.deepEqual(selectionBatch.json().proposals.map(row => [row.id, row.selectionStatus, row.reason]),
    [[originalSelectionId, 'UNAVAILABLE', 'PROPOSAL_REPLACED'], [replacement.id, 'MATCH', null]]);
  assert.equal((await post(planner, batchSelectionPath, { proposalIds: [replacement.id, randomUUID()] })).statusCode, 404);
  const policyHistory = await app.inject({ url: policyUrl + '?sku=CAIXA&limit=1', headers: { cookie: planner } });
  assert.equal(policyHistory.statusCode, 200, policyHistory.payload);
  assert.equal(policyHistory.json().policies[0].version, 1);
  const policyRegistryPath = `${policyUrl}/export?sku=CAIXA&limit=1`;
  await get(policyRegistryPath, warehouse, 403);
  const policyRegistryDownload = await app.inject({ url: policyRegistryPath, headers: { cookie: planner } });
  assert.equal(policyRegistryDownload.statusCode, 200, policyRegistryDownload.payload);
  assert.equal(policyRegistryDownload.headers['content-disposition'], 'attachment; filename="politicas-materiais.json"');
  assert.equal(policyRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(policyRegistryDownload.json(), {
    schemaVersion: 1, filters: { sku: 'CAIXA', prefix: null, cursor: null, limit: 1 }, ...policyHistory.json(),
  });
  const materialWindow = 'effectiveFrom=2026-12-20&effectiveTo=2026-12-20';
  const policiesInWindow = await get(`${policyUrl}?sku=CAIXA&limit=1&${materialWindow}`, planner);
  assert.deepEqual(policiesInWindow.policies.map(row => row.version), [1]);
  assert.deepEqual(await get(`${policyRegistryPath}&${materialWindow}`, planner), {
    schemaVersion: 1, filters: { sku: 'CAIXA', prefix: null, cursor: null, limit: 1, effectiveFrom: '2026-12-20', effectiveTo: '2026-12-20' },
    ...policiesInWindow,
  });
  assert.equal((await get(`${policyUrl}?sku=CAIXA&effectiveFrom=2026-12-21&effectiveTo=2026-12-20`, planner, 400)).code, 'INVALID_MATERIAL_POLICY_DATES');
  const comparedPolicy = await app.inject({
    url: policyUrl + '/compare?sku=CAIXA&from=2026-12-19&to=2026-12-20', headers: { cookie: planner },
  });
  assert.equal(comparedPolicy.statusCode, 200, comparedPolicy.payload);
  assert.equal(comparedPolicy.json().from.policy, null);
  assert.equal(comparedPolicy.json().to.policy.version, 1);
  const policyExportPath = `${policyUrl}/compare/export?sku=CAIXA&from=2026-12-19&to=2026-12-20`;
  await get(policyExportPath, warehouse, 403);
  const policyDownload = await app.inject({ url: policyExportPath, headers: { cookie: planner } });
  assert.equal(policyDownload.statusCode, 200, policyDownload.payload);
  assert.equal(policyDownload.headers['content-disposition'], 'attachment; filename="comparacao-politicas-materiais.json"');
  assert.equal(policyDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(policyDownload.json(), { schemaVersion: 1, ...comparedPolicy.json() });
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 103, reserved: 0 });
  const [operator, inspector, qualityManager, qualityOwner, maintenancePlanner, technician] = await Promise.all(
    ['production_operator', 'quality_inspector', 'quality_manager', 'quality_operator', 'maintenance_planner', 'maintenance_technician']
      .map(role => login(`horizonte-sp-${role}`)),
  );
  const productionUrl = '/api/production/orders';
  const routingsUrl = '/api/manufacturing/routings';
  const routingDraft = await post(planner, routingsUrl, {
    sku: 'KIT', steps: [{ description: 'Montar kit', durationMinutes: 12 }, { description: 'Verificar montagem', durationMinutes: 3 }],
  });
  assert.equal(routingDraft.statusCode, 201, routingDraft.payload);
  const routing = routingDraft.json().routing;
  const routingActivation = await post(productionManager, `${routingsUrl}/${routing.id}/actions/activate`, { reason: 'Roteiro validado' });
  assert.equal(routingActivation.statusCode, 200, routingActivation.payload);
  const routingRegistry = await get(`${routingsUrl}?sku=KIT`, planner);
  const routingExportPath = `${routingsUrl}/export?sku=KIT`;
  await get(routingExportPath, requester, 403);
  const routingDownload = await app.inject({ url: routingExportPath, headers: { cookie: planner } });
  assert.equal(routingDownload.statusCode, 200, routingDownload.payload);
  assert.equal(routingDownload.headers['content-disposition'], 'attachment; filename="roteiros-fabricacao.json"');
  assert.equal(routingDownload.headers['cache-control'], 'private, no-store');
  assert.ok(routingRegistry.routings.some(row => row.id === routing.id && row.status === 'ACTIVE'));
  assert.deepEqual(routingDownload.json(), { schemaVersion: 1, filters: { sku: 'KIT' }, ...routingRegistry });
  const routingCutoff = routingActivation.json().routing.activatedAt.slice(0, 10);
  const routingFilters = { sku: 'KIT', status: 'ACTIVE', asOf: routingCutoff };
  const routingQuery = new URLSearchParams(routingFilters);
  const historicalRouting = await get(`${routingsUrl}?${routingQuery}`, planner);
  assert.deepEqual(historicalRouting.routings.map(row => row.id), [routing.id]);
  assert.deepEqual(await get(`${routingsUrl}/export?${routingQuery}`, planner), { schemaVersion: 1, filters: routingFilters, ...historicalRouting });
  const createdOrder = await post(planner, productionUrl, { sku: 'KIT', quantity: 3 });
  assert.equal(createdOrder.statusCode, 201, createdOrder.payload);
  const production = createdOrder.json().order;
  assert.equal(production.routing.id, routing.id);
  assert.deepEqual(production.routing.steps.map(step => step.durationMinutes), [12, 3]);
  const productionAction = `${productionUrl}/${production.id}/actions`;
  assert.deepEqual(production.components, [{ sku: 'CAIXA', quantity: 3 }]);
  const release = await post(productionManager, `${productionAction}/release`, { reason: 'Produção programada' });
  assert.equal(release.statusCode, 200, release.payload);
  const releasedProductionOrders = await get(`${productionUrl}?status=RELEASED`, planner);
  assert.ok(releasedProductionOrders.orders.some(row => row.id === production.id));
  assert.ok(releasedProductionOrders.orders.every(row => row.status === 'RELEASED'));
  assert.ok(!(await get(`${productionUrl}?status=DRAFT`, planner)).orders.some(row => row.id === production.id));
  assert.equal((await get(`${productionUrl}?status=INVALID`, planner, 400)).code, 'INVALID_PRODUCTION_ORDER_STATUS');
  await get(`${productionUrl}?status=RELEASED`, requester, 403);
  const productionRegistryPath = `${productionUrl}/export?status=RELEASED`;
  await get(productionRegistryPath, requester, 403);
  const productionRegistryDownload = await app.inject({ url: productionRegistryPath, headers: { cookie: planner } });
  assert.equal(productionRegistryDownload.statusCode, 200, productionRegistryDownload.payload);
  assert.equal(productionRegistryDownload.headers['content-disposition'], 'attachment; filename="ordens-producao.json"');
  assert.equal(productionRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(productionRegistryDownload.json(), { schemaVersion: 1, filters: { status: 'RELEASED' },
    ...releasedProductionOrders, truncated: false });
  const productionSearch = `?status=RELEASED&orderId=${production.id}&sku=kit&componentSku=caixa`;
  const foundProduction = await get(`${productionUrl}${productionSearch}`, planner);
  assert.deepEqual(foundProduction.orders.map(row => row.id), [production.id]);
  assert.deepEqual(await get(`${productionUrl}/export${productionSearch}`, planner), {
    schemaVersion: 1, filters: { status: 'RELEASED', orderId: production.id, sku: 'KIT', componentSku: 'CAIXA' },
    ...foundProduction, truncated: false,
  });
  const productionPage = await get(`${productionUrl}${productionSearch}&limit=1`, planner);
  assert.deepEqual(productionPage, { ...foundProduction, total: '1', nextCursor: null });
  const productionPageDownload = await get(`${productionUrl}/export${productionSearch}&limit=1`, planner);
  assert.equal(productionPageDownload.filters.limit, 1);
  assert.deepEqual(productionPageDownload.orders, productionPage.orders);
  assert.equal(productionPageDownload.total, productionPage.total);
  const productionCreatedDay = productionPage.orders[0].createdAt.slice(0, 10);
  const productionDateQuery = `${productionSearch}&limit=1&createdFrom=${productionCreatedDay}&createdTo=${productionCreatedDay}`;
  assert.deepEqual(await get(`${productionUrl}${productionDateQuery}`, planner), productionPage);
  const datedProductionDownload = await get(`${productionUrl}/export${productionDateQuery}`, planner);
  assert.deepEqual(datedProductionDownload, { ...productionPageDownload, filters: { ...productionPageDownload.filters,
    createdFrom: productionCreatedDay, createdTo: productionCreatedDay } });
  const invalidProductionDate = await get(`${productionUrl}?createdTo=2001-02-29`, planner, 400);
  assert.equal(invalidProductionDate.code, 'INVALID_PRODUCTION_ORDER_CREATION_RANGE');
  const resourceCreated = await post(productionManager, '/api/planning/resources', { code: 'BANCADA-01', name: 'Bancada de montagem' });
  assert.equal(resourceCreated.statusCode, 201, resourceCreated.payload);
  const productionResourceRegistry = await get('/api/planning/resources', planner);
  const resourceExportPath = '/api/planning/resources/export';
  await get(resourceExportPath, requester, 403);
  const resourceRegistryDownload = await app.inject({ url: resourceExportPath, headers: { cookie: planner } });
  assert.equal(resourceRegistryDownload.statusCode, 200, resourceRegistryDownload.payload);
  assert.equal(resourceRegistryDownload.headers['content-disposition'], 'attachment; filename="recursos-producao.json"');
  assert.equal(resourceRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.ok(productionResourceRegistry.resources.some(row => row.id === resourceCreated.json().resource.id));
  assert.deepEqual(resourceRegistryDownload.json(), { schemaVersion: 1, ...productionResourceRegistry });
  const selectedResources = await get('/api/planning/resources?q=bancada', planner);
  assert.deepEqual(selectedResources.resources.map(resource => resource.id), [resourceCreated.json().resource.id]);
  assert.deepEqual(await get(`${resourceExportPath}?q=bancada`, planner),
    { schemaVersion: 1, filters: { q: 'bancada' }, ...selectedResources });
  await get(`${resourceExportPath}?q=bancada`, requester, 403);
  const agenda = '/api/planning/schedule';
  const slotPayload = { orderId: production.id, resourceId: resourceCreated.json().resource.id, stepSequence: 1,
    startsOn: '2026-12-21', startsAt: '09:00', minutes: 30, reason: 'Reservar bancada para montagem' };
  const scheduledSlot = await post(planner, agenda, slotPayload);
  assert.equal(scheduledSlot.statusCode, 201, scheduledSlot.payload);
  assert.equal(scheduledSlot.json().slot.startsAt, '2026-12-21T12:00:00.000Z');
  const conflictingSlot = await post(planner, agenda, { ...slotPayload, stepSequence: 2, startsAt: '09:15' });
  assert.equal(conflictingSlot.statusCode, 409, conflictingSlot.payload);
  const agendaResponse = await app.inject({ url: agenda + '?from=2026-12-21&to=2026-12-21', headers: { cookie: planner } });
  assert.equal(agendaResponse.statusCode, 200, agendaResponse.payload);
  assert.equal(agendaResponse.json().slots[0].id, scheduledSlot.json().slot.id);
  const agendaQuery = `from=2026-12-21&to=2026-12-21&resourceId=${slotPayload.resourceId}`;
  const scopedAgenda = await get(`${agenda}?${agendaQuery}`, planner);
  const agendaExportPath = `${agenda}/export?${agendaQuery}`;
  await get(agendaExportPath, requester, 403);
  const agendaDownload = await app.inject({ url: agendaExportPath, headers: { cookie: planner } });
  assert.equal(agendaDownload.statusCode, 200, agendaDownload.payload);
  assert.equal(agendaDownload.headers['content-disposition'], 'attachment; filename="agenda-producao.json"');
  assert.equal(agendaDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(agendaDownload.json(), { schemaVersion: 1,
    filters: { from: '2026-12-21', to: '2026-12-21', resourceId: slotPayload.resourceId }, ...scopedAgenda,
  });
  const agendaSummary = await get(`${agenda}?${agendaQuery}&summary=1`, planner);
  assert.deepEqual(agendaSummary.slots, scopedAgenda.slots);
  assert.equal(agendaSummary.summary.reservedMinutes, '30');
  assert.equal(agendaSummary.summary.scheduledCount, '1');
  assert.equal(agendaSummary.summary.resources[0].resourceId, slotPayload.resourceId);
  assert.deepEqual(await get(`${agendaExportPath}&summary=1`, planner), { schemaVersion: 1,
    filters: { from: '2026-12-21', to: '2026-12-21', resourceId: slotPayload.resourceId, summary: '1' }, ...agendaSummary,
  });
  const suggestedSlot = await post(planner, agenda + '/suggestion', {
    orderId: production.id, stepSequence: 2, resourceIds: [slotPayload.resourceId],
    from: '2026-12-21', to: '2026-12-21', dayStartsAt: '09:00', dayEndsAt: '10:00', minutes: 15,
  });
  assert.equal(suggestedSlot.statusCode, 200, suggestedSlot.payload);
  assert.equal(suggestedSlot.json().preview.suggestion.startsAt, '09:30');
  const unchangedAgenda = await app.inject({ url: agenda + '?from=2026-12-21&to=2026-12-21', headers: { cookie: planner } });
  assert.equal(unchangedAgenda.json().slots.length, 1);
  const canceledSlot = await post(planner, agenda + '/' + scheduledSlot.json().slot.id + '/cancel', { reason: 'Replanejar a bancada' });
  assert.equal(canceledSlot.statusCode, 200, canceledSlot.payload);
  assert.equal(canceledSlot.json().slot.status, 'CANCELLED');
  const agendaSlotFilters = { from: '2026-12-21', to: '2026-12-21', resourceId: slotPayload.resourceId,
    orderId: production.id, sku: production.sku, status: 'CANCELLED' };
  const agendaSlotQuery = new URLSearchParams(agendaSlotFilters);
  const cancelledAgendaSlots = await get(`${agenda}?${agendaSlotQuery}`, planner);
  assert.deepEqual(cancelledAgendaSlots.slots.map(slot => slot.id), [scheduledSlot.json().slot.id]);
  assert.deepEqual(await get(`${agenda}/export?${agendaSlotQuery}`, planner), {
    schemaVersion: 1, filters: agendaSlotFilters, ...cancelledAgendaSlots,
  });
  const productionScheduleCutoff = canceledSlot.json().slot.cancelledAt.slice(0, 10);
  const historicalAgendaQuery = `${agendaSlotQuery}&asOf=${productionScheduleCutoff}`;
  const historicalAgenda = await get(`${agenda}?${historicalAgendaQuery}`, planner);
  assert.deepEqual(historicalAgenda, { ...cancelledAgendaSlots, asOf: productionScheduleCutoff });
  assert.deepEqual(await get(`${agenda}/export?${historicalAgendaQuery}`, planner), {
    schemaVersion: 1, filters: { ...agendaSlotFilters, asOf: productionScheduleCutoff }, ...historicalAgenda,
  });
  const agendaPageFilters = { ...agendaSlotFilters, limit: 1, cursor: scheduledSlot.json().slot.id };
  const agendaPageQuery = new URLSearchParams(agendaPageFilters);
  const finalAgendaPage = await get(`${agenda}?${agendaPageQuery}`, planner);
  assert.deepEqual(finalAgendaPage.slots, []);
  assert.equal(finalAgendaPage.truncated, false);
  assert.deepEqual(await get(`${agenda}/export?${agendaPageQuery}`, planner), {
    schemaVersion: 1, filters: agendaPageFilters, ...finalAgendaPage,
  });
  const finalAgendaSummary = await get(`${agenda}?${agendaPageQuery}&summary=1`, planner);
  assert.deepEqual(finalAgendaSummary.slots, []);
  assert.equal(finalAgendaSummary.summary.cancelledCount, '1');
  assert.equal(finalAgendaSummary.summary.reservedMinutes, '0');
  const batchAgenda = await post(planner, agenda + '/simulation', {
    resourceIds: [slotPayload.resourceId], from: '2026-12-21', to: '2026-12-21', dayStartsAt: '09:00', dayEndsAt: '10:00',
    requests: [1, 2].map(stepSequence => ({ orderId: production.id, stepSequence, minutes: 30 })),
  });
  assert.equal(batchAgenda.statusCode, 200, batchAgenda.payload);
  assert.equal(batchAgenda.json().simulation.scheduledCount, 2);
  assert.deepEqual(batchAgenda.json().simulation.results.map(entry => entry.suggestion.startsAt), ['09:00', '09:30']);
  const calendarPath = '/api/planning/resource-calendar';
  const calendarDate = '2026-12-22';
  const closedDay = { resourceId: slotPayload.resourceId, date: calendarDate, status: 'CLOSED', reason: 'Manutenção da bancada' };
  assert.equal((await post(planner, calendarPath, closedDay)).statusCode, 403);
  const calendarClosed = await post(productionManager, calendarPath, closedDay);
  assert.equal(calendarClosed.statusCode, 201, calendarClosed.payload);
  assert.equal((await post(planner, agenda, { ...slotPayload, startsOn: calendarDate })).statusCode, 409);
  const calendarOpen = await post(productionManager, calendarPath, {
    ...closedDay, status: 'OPEN', opensAt: '10:00', closesAt: '12:00', reason: 'Bancada disponível após a manutenção',
  });
  assert.equal(calendarOpen.statusCode, 201, calendarOpen.payload);
  const calendar = await get(`${calendarPath}?resourceId=${slotPayload.resourceId}&from=${calendarDate}&to=${calendarDate}`, planner);
  assert.deepEqual(calendar.days.map(({ revision, opensAt, closesAt }) => [revision, opensAt, closesAt]), [[2, '10:00', '12:00']]);
  const calendarFilters = { resourceId: slotPayload.resourceId, from: calendarDate, to: calendarDate };
  const calendarExportPath = `${calendarPath}/export?${new URLSearchParams(calendarFilters)}`;
  await get(calendarExportPath, requester, 403);
  const calendarDownload = await app.inject({ url: calendarExportPath, headers: { cookie: planner } });
  assert.equal(calendarDownload.statusCode, 200, calendarDownload.payload);
  assert.equal(calendarDownload.headers['content-disposition'], 'attachment; filename="calendario-diario-producao.json"');
  assert.equal(calendarDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(calendarDownload.json(), { schemaVersion: 1, filters: calendarFilters, ...calendar });
  const weeklyCalendarPath = `${calendarPath}/weekly`;
  const weeklyClosure = await post(productionManager, weeklyCalendarPath, {
    resourceId: slotPayload.resourceId, effectiveFrom: '2026-12-01', weekday: 2, status: 'CLOSED', reason: 'Parada semanal da bancada',
  });
  assert.equal(weeklyClosure.statusCode, 201, weeklyClosure.payload);
  const weeklyCalendarQuery = new URLSearchParams({ resourceId: slotPayload.resourceId });
  const weeklyCalendarRegistry = await get(`${weeklyCalendarPath}?${weeklyCalendarQuery}`, planner);
  assert.equal(weeklyCalendarRegistry.rules[0].weekday, 2);
  const weeklyCalendarExportPath = `${weeklyCalendarPath}/export?${weeklyCalendarQuery}`;
  await get(weeklyCalendarExportPath, requester, 403);
  const weeklyCalendarDownload = await app.inject({ url: weeklyCalendarExportPath, headers: { cookie: planner } });
  assert.equal(weeklyCalendarDownload.statusCode, 200, weeklyCalendarDownload.payload);
  assert.equal(weeklyCalendarDownload.headers['content-disposition'], 'attachment; filename="calendario-semanal-producao.json"');
  assert.equal(weeklyCalendarDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(weeklyCalendarDownload.json(), { schemaVersion: 1, filters: { resourceId: slotPayload.resourceId }, ...weeklyCalendarRegistry });
  const weeklyPageQuery = `${weeklyCalendarQuery}&weekday=2&limit=1`;
  const weeklyPage = await get(`${weeklyCalendarPath}?${weeklyPageQuery}`, planner);
  assert.equal(weeklyPage.total, '1');
  assert.deepEqual(weeklyPage.rules, [weeklyCalendarRegistry.rules[0]]);
  assert.deepEqual(await get(`${weeklyCalendarPath}/export?${weeklyPageQuery}`, planner),
    { schemaVersion: 1, filters: { resourceId: slotPayload.resourceId, weekday: 2, limit: 1 }, ...weeklyPage });
  const blockedTuesday = await post(planner, agenda, { ...slotPayload, startsOn: '2026-12-29', startsAt: '10:00' });
  assert.equal(blockedTuesday.statusCode, 409, blockedTuesday.payload);
  const TuesdayOverride = await post(planner, agenda, { ...slotPayload, startsOn: calendarDate, startsAt: '10:00' });
  assert.equal(TuesdayOverride.statusCode, 201, TuesdayOverride.payload);
  assert.equal((await post(planner, `${agenda}/${TuesdayOverride.json().slot.id}/cancel`, { reason: 'Encerrar reserva usada para conferência' })).statusCode, 200);
  const executionUrl = `${productionUrl}/${production.id}/route-execution`;
  const routeWorklist = '/api/production/route-execution/worklist?sku=KIT';
  await get(routeWorklist, requester, 403);
  const routeUnrecorded = await get(`${routeWorklist}&status=NO_RECORDED_TIME`, planner);
  assert.ok(routeUnrecorded.steps.some(row => row.orderId === production.id && row.stepSequence === 1 && row.actualMinutes === '0'));
  const scopedRoute = await get(`${routeWorklist}&orderId=${production.id}&stepSequence=1&status=NO_RECORDED_TIME`, planner);
  const executionQueueExport = `/api/production/route-execution/worklist/export?sku=KIT&orderId=${production.id}&stepSequence=1&status=NO_RECORDED_TIME`;
  await get(executionQueueExport, requester, 403);
  const executionQueueFile = await app.inject({ url: executionQueueExport, headers: { cookie: planner } });
  assert.equal(executionQueueFile.statusCode, 200, executionQueueFile.payload);
  assert.equal(executionQueueFile.headers['content-disposition'], 'attachment; filename="fila-etapas-producao.json"');
  assert.equal(executionQueueFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(executionQueueFile.json(), { schemaVersion: 1,
    filters: { sku: 'KIT', orderId: production.id, stepSequence: 1, status: 'NO_RECORDED_TIME', lifecycleStatus: null, limit: 50 }, ...scopedRoute });
  assert.deepEqual(scopedRoute.steps.map(row => [row.orderId, row.stepSequence]), [[production.id, 1]]);
  assert.deepEqual(await get(`${routeWorklist}&orderId=${production.id}&stepSequence=1&status=NO_RECORDED_TIME&readiness=READY_TO_START`, planner), scopedRoute);
  const routeWaitingQuery = `sku=KIT&orderId=${production.id}&stepSequence=1&minReadyMinutes=0`;
  const readyRouteAge = await get(`/api/production/route-execution/worklist?${routeWaitingQuery}`, planner);
  assert.deepEqual(readyRouteAge.steps.map(row => [row.stepSequence, row.canStart]), [[1, true]]);
  assert.ok(readyRouteAge.steps[0].readySince);
  assert.match(readyRouteAge.steps[0].readyMinutes, /^\d+$/);
  const readyRouteAgeFile = await get(`/api/production/route-execution/worklist/export?${routeWaitingQuery}`, planner);
  assert.equal(readyRouteAgeFile.filters.minReadyMinutes, 0);
  assert.deepEqual(readyRouteAgeFile.timingSummary, readyRouteAge.timingSummary);
  assert.equal(readyRouteAgeFile.steps[0].readySince, readyRouteAge.steps[0].readySince);
  await get(`${routeWorklist}&minReadyMinutes=-1`, planner, 400);
  assert.deepEqual(await get(`${executionQueueExport}&readiness=READY_TO_START`, planner), {
    ...executionQueueFile.json(), filters: { ...executionQueueFile.json().filters, readiness: 'READY_TO_START' },
  });
  const routeTerminalCursor = `${production.id}/1`;
  const routeTerminal = await get(`${routeWorklist}&orderId=${production.id}&stepSequence=1&status=NO_RECORDED_TIME&cursor=${encodeURIComponent(routeTerminalCursor)}`, planner);
  assert.deepEqual(routeTerminal.steps, []);
  assert.equal(routeTerminal.nextCursor, null);
  assert.deepEqual(routeTerminal.timingSummary, scopedRoute.timingSummary);
  assert.equal((await get(`${routeWorklist}&cursor=invalido`, planner, 400)).code, 'INVALID_ROUTE_EXECUTION_WORKLIST_CURSOR');
  assert.deepEqual((await get(`${routeWorklist}&orderId=${randomUUID()}`, planner)).steps, []);
  await get(`${routeWorklist}&stepSequence=0`, planner, 400);
  await get(`${routeWorklist}&orderId=invalida`, planner, 400);
  const executionInput = { stepSequence: 1, actualMinutes: 14, reference: 'TEMPO-01', reason: 'Medição real da montagem' };
  const loggedExecution = await post(operator, executionUrl, executionInput);
  assert.equal(loggedExecution.statusCode, 201, loggedExecution.payload);
  assert.equal(loggedExecution.json().entry.actualMinutes, 14);
  const executionHistory = await app.inject({ url: executionUrl, headers: { cookie: productionManager } });
  assert.equal(executionHistory.statusCode, 200, executionHistory.payload);
  assert.equal(executionHistory.json().steps[0].actualMinutes, '14');
  const routeRecorded = await get(`${routeWorklist}&status=WITH_RECORDED_TIME`, planner);
  assert.ok(routeRecorded.steps.some(row => row.orderId === production.id && row.stepSequence === 1 && row.actualMinutes === '14'));
  const overrunQuery = `sku=KIT&orderId=${production.id}&timingStatus=OVER_PLAN&limit=1`;
  const routeOverrun = await get(`/api/production/route-execution/worklist?${overrunQuery}`, planner);
  assert.deepEqual(routeOverrun.steps.map(row => [row.stepSequence, row.timingStatus, row.varianceMinutes]), [[1, 'OVER_PLAN', '2']]);
  assert.deepEqual(routeOverrun.timingSummary, [
    { timingStatus: 'OVER_PLAN', stepCount: '1', plannedMinutes: '12', actualMinutes: '14', excessMinutes: '2' },
  ]);
  assert.deepEqual(await get(`/api/production/route-execution/worklist/export?${overrunQuery}`, planner), {
    schemaVersion: 1, filters: { sku: 'KIT', orderId: production.id, stepSequence: null, status: null, lifecycleStatus: null, limit: 1,
      timingStatus: 'OVER_PLAN' }, ...routeOverrun,
  });
  const stepActions = `${executionUrl}/steps/1/actions`;
  const stepReason = { reason: 'Execução da etapa conferida pelo operador' };
  assert.equal((await post(planner, `${stepActions}/start`, stepReason)).statusCode, 403);
  assert.equal((await post(operator, `${stepActions}/finish`, stepReason)).statusCode, 409);
  const stepStartKey = randomUUID();
  const stepStarted = await post(operator, `${stepActions}/start`, stepReason, stepStartKey);
  assert.equal(stepStarted.statusCode, 200, stepStarted.payload);
  assert.equal(stepStarted.json().step.lifecycleStatus, 'IN_PROGRESS');
  assert.deepEqual((await post(operator, `${stepActions}/start`, stepReason, stepStartKey)).json(), stepStarted.json());
  const runningRouteQuery = `sku=KIT&orderId=${production.id}&minRunningMinutes=0`;
  const runningRoute = await get(`/api/production/route-execution/worklist?${runningRouteQuery}`, planner);
  assert.deepEqual(runningRoute.steps.map(row => [row.stepSequence, row.lifecycleStatus]), [[1, 'IN_PROGRESS']]);
  assert.equal(new Date(runningRoute.steps[0].startedAt).toISOString(), stepStarted.json().step.startedAt);
  const runningRouteFile = await get(`/api/production/route-execution/worklist/export?${runningRouteQuery}`, planner);
  assert.equal(runningRouteFile.filters.minRunningMinutes, 0);
  assert.equal(runningRouteFile.steps[0].startedAt, runningRoute.steps[0].startedAt);
  const stepFinished = await post(operator, `${stepActions}/finish`, stepReason);
  assert.equal(stepFinished.statusCode, 200, stepFinished.payload);
  assert.equal(stepFinished.json().step.lifecycleStatus, 'FINISHED');
  const updatedRouteExecution = await get(executionUrl, productionManager);
  assert.equal(updatedRouteExecution.steps[0].actualMinutes, '14');
  assert.equal(updatedRouteExecution.steps[0].finishReason, stepReason.reason);
  const routeExecutionExportPath = `${executionUrl}/export`;
  await get(routeExecutionExportPath, requester, 403);
  const routeExecutionDownload = await app.inject({ url: routeExecutionExportPath, headers: { cookie: productionManager } });
  assert.equal(routeExecutionDownload.statusCode, 200, routeExecutionDownload.payload);
  assert.equal(routeExecutionDownload.headers['content-disposition'], 'attachment; filename="historico-execucao-roteiro.json"');
  assert.equal(routeExecutionDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(routeExecutionDownload.json(), { schemaVersion: 1, orderId: production.id, filters: { cursor: null }, ...updatedRouteExecution });
  const capacityResult = await post(planner, '/api/planning/capacity', {
    orderIds: [production.id], shifts: [{ date: '2026-12-20', minutes: 2 }],
  });
  assert.equal(capacityResult.statusCode, 200, capacityResult.payload);
  assert.equal(capacityResult.json().simulation.total.allocatedMinutes, 2);
  assert.equal(capacityResult.json().simulation.total.unscheduledMinutes, 1);
  const reservedCapacity = await post(planner, '/api/planning/capacity', {
    orderIds: [production.id], shifts: [{ date: '2026-12-20', minutes: 2, reservedMinutes: 1 }],
  });
  assert.equal(reservedCapacity.statusCode, 200, reservedCapacity.payload);
  assert.equal(reservedCapacity.json().simulation.total.reservedMinutes, 1);
  assert.equal(reservedCapacity.json().simulation.total.allocatedMinutes, 1);
  assert.equal(reservedCapacity.json().simulation.total.unscheduledMinutes, 2);
  const delayedCapacity = await post(planner, '/api/planning/capacity', {
    orderIds: [production.id], shifts: [{ date: '2026-12-20', minutes: 2 }, { date: '2026-12-21', minutes: 4 }],
    availability: [{ orderId: production.id, earliestDate: '2026-12-21' }],
  });
  assert.equal(delayedCapacity.statusCode, 200, delayedCapacity.payload);
  assert.deepEqual(delayedCapacity.json().simulation.orders[0].allocations, [{ date: '2026-12-21', minutes: 3 }]);
  const forecastPath = '/api/planning/demand-forecast?sku=KIT&throughMonth=2025-11&months=2';
  assert.equal((await app.inject({ url: forecastPath, headers: { cookie: warehouse } })).statusCode, 403);
  const { forecast } = await get(forecastPath, planner);
  assert.equal(forecast.status, 'NO_DATA');
  assert.equal(forecast.forecastQuantity, null);
  assert.deepEqual(forecast.history, [{ month: '2025-10', shippedQuantity: '0' }, { month: '2025-11', shippedQuantity: '0' }]);
  await t.test('a cobertura usa o estoque atual e acompanha os filtros da exportação', async () => {
    const coveragePath = `${forecastPath}&coverage=1`;
    await get(coveragePath, warehouse, 403);
    await get(`${forecastPath}&coverage=0`, planner, 400);
    const response = await app.inject({ url: coveragePath, headers: { cookie: planner } });
    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    const { forecast: { stockCoverage: { observedAt, ...stock }, ...forecastWithCoverage } } = response.json();
    assert.deepEqual(forecastWithCoverage, forecast);
    assert.equal(new Date(observedAt).toISOString(), observedAt);
    assert.equal(stock.status, 'NO_STOCK_POSITION');
    assert.equal(stock.availableQuantity, null);
    assert.equal(stock.shortageQuantity, null);
    const { schemaVersion, forecast: { stockCoverage: { observedAt: exportedAt, ...exportedStock } } } =
      await get(coveragePath.replace('demand-forecast?', 'demand-forecast/export?'), planner);
    assert.equal(schemaVersion, 1);
    assert.ok(exportedAt >= observedAt);
    assert.deepEqual(exportedStock, stock);
  });
  const { forecast: seasonalForecast } = await get('/api/planning/demand-forecast?sku=KIT&throughMonth=2025-11&method=SEASONAL_MONTHLY_SHIPMENTS&years=2', planner);
  assert.equal(seasonalForecast.status, 'INSUFFICIENT_HISTORY');
  assert.equal(seasonalForecast.forecastQuantity, null);
  assert.equal(seasonalForecast.usablePeriods, 0);
  assert.deepEqual(seasonalForecast.history.map(row => row.month).sort(), ['2023-12', '2024-12']);
  const forecastExportPath = '/api/planning/demand-forecast/export?sku=KIT&throughMonth=2025-11&method=SEASONAL_MONTHLY_SHIPMENTS&years=2';
  await get(forecastExportPath, warehouse, 403);
  const forecastDownload = await app.inject({ url: forecastExportPath, headers: { cookie: planner } });
  assert.equal(forecastDownload.statusCode, 200, forecastDownload.payload);
  assert.equal(forecastDownload.headers['content-disposition'], 'attachment; filename="previsao-demanda.json"');
  assert.equal(forecastDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(forecastDownload.json(), { schemaVersion: 1, forecast: seasonalForecast });
  const backtestQuery = '?sku=KIT&throughMonth=2025-11&months=2&evaluationMonths=2';
  const backtestPath = `/api/planning/demand-forecast/backtest${backtestQuery}`;
  await get(backtestPath, warehouse, 403);
  const { backtest } = await get(backtestPath, planner);
  assert.deepEqual(backtest.rows.map(row => row.month).sort(), ['2025-10', '2025-11']);
  assert.ok(backtest.rows.every(row => row.actualQuantity === null && row.absoluteErrorQuantity === null));
  const backtestExportPath = `/api/planning/demand-forecast/backtest/export${backtestQuery}`;
  await get(backtestExportPath, warehouse, 403);
  const backtestExport = await app.inject({ url: backtestExportPath, headers: { cookie: planner } });
  assert.equal(backtestExport.statusCode, 200, backtestExport.payload);
  assert.equal(backtestExport.headers['content-disposition'], 'attachment; filename="avaliacao-previsao-demanda.json"');
  assert.equal(backtestExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(backtestExport.json(), { schemaVersion: 1, backtest });
  const detailedBacktestPath = `${backtestPath}&includeTraining=true`;
  const { backtest: detailedBacktest } = await get(detailedBacktestPath, planner);
  assert.deepEqual(detailedBacktest.rows[1].training, { usablePeriods: 2, totalShippedQuantity: '0',
    history: [{ month: '2025-09', shippedQuantity: '0' }, { month: '2025-10', shippedQuantity: '0' }] });
  assert.deepEqual(await get(`${backtestExportPath}&includeTraining=true`, planner), { schemaVersion: 1, backtest: detailedBacktest });
  const forecastComparisonPath = '/api/planning/demand-forecast/backtest/comparison';
  const forecastComparisonQuery = `${backtestQuery}&years=2`;
  await get(`${forecastComparisonPath}${forecastComparisonQuery}`, warehouse, 403);
  const { comparison: forecastComparison } = await get(`${forecastComparisonPath}${forecastComparisonQuery}`, planner);
  assert.equal(forecastComparison.summary.decision, 'NO_COMMON_MONTHS');
  const forecastMetricsQuery = `${forecastComparisonQuery}&metrics=1`;
  const { comparison: forecastMetrics } = await get(`${forecastComparisonPath}${forecastMetricsQuery}`, planner);
  assert.deepEqual(forecastMetrics.summary, forecastComparison.summary);
  assert.equal(forecastMetrics.relativeErrors.actualVolume, '0');
  assert.equal(forecastMetrics.relativeErrors.rolling.weightedAbsoluteErrorPercent, null);
  assert.deepEqual(await get(`${forecastComparisonPath}/export${forecastMetricsQuery}`, planner), { schemaVersion: 1, comparison: forecastMetrics });
  assert.deepEqual(await get(`${forecastComparisonPath}/export${forecastComparisonQuery}`, planner), {
    schemaVersion: 1, comparison: forecastComparison,
  });
  assert.equal((await post(operator, executionUrl, executionInput)).statusCode, 409);
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 103, reserved: 0 });
  const partialReport = await post(operator, `${productionAction}/report`, {
    reference: 'TURNO-01', quantity: 1, reason: 'Primeiro apontamento do lote', lotCode: 'lote-kit-01',
  });
  assert.equal(partialReport.statusCode, 200, partialReport.payload);
  assert.equal(partialReport.json().order.status, 'RELEASED');
  assert.equal(partialReport.json().order.producedQuantity, 1);
  const lotResponse = await app.inject({ url: '/api/production/lots?sku=KIT&lotCode=LOTE-KIT-01', headers: { cookie: planner } });
  assert.equal(lotResponse.statusCode, 200, lotResponse.payload);
  assert.equal(lotResponse.json().lot.orderId, production.id);
  assert.deepEqual(lotResponse.json().lot.components, [{ sku: 'CAIXA', quantity: 1 }]);
  const partialInspectable = await app.inject({ url: '/api/quality/inspectable-orders', headers: { cookie: inspector } });
  assert.ok(!partialInspectable.json().orders.some(order => order.id === production.id));
  const beforeClosingStages = await get(executionUrl, productionManager);
  assert.deepEqual(beforeClosingStages.completionGate, { required: true, ready: false, pendingStepSequences: [2] });
  const balanceBeforeRejectedCompletion = await stock();
  for (const [action, payload] of [
    ['complete', { reason: 'Etapa final ainda em aberto' }],
    ['report', { quantity: 2, reference: 'APONTAMENTO-PREMATURO', reason: 'Tentativa de encerrar com etapa pendente' }],
    ['loss', { quantity: 2, reference: 'PERDA-PREMATURA', reason: 'Tentativa de encerrar saldo por perda' }],
  ]) {
    const blockedCompletion = await post(operator, `${productionAction}/${action}`, payload);
    assert.equal(blockedCompletion.statusCode, 409, blockedCompletion.payload);
    assert.equal(blockedCompletion.json().code, 'PRODUCTION_ROUTE_STEPS_PENDING');
  }
  assert.deepEqual(await stock(), balanceBeforeRejectedCompletion);
  const inspectionActions = `${executionUrl}/steps/2/actions`;
  const inspectionStarted = await post(operator, `${inspectionActions}/start`, stepReason);
  assert.equal(inspectionStarted.statusCode, 200, inspectionStarted.payload);
  const inspectionTime = await post(operator, executionUrl, {
    stepSequence: 2, actualMinutes: 1, reference: 'TEMPO-02', reason: 'Inspeção concluída em um minuto',
  });
  assert.equal(inspectionTime.statusCode, 201, inspectionTime.payload);
  const inspectionFinished = await post(operator, `${inspectionActions}/finish`, stepReason);
  assert.equal(inspectionFinished.statusCode, 200, inspectionFinished.payload);
  const capacityAfterInspection = await post(planner, '/api/planning/capacity', {
    orderIds: [production.id], shifts: [{ date: '2026-12-20', minutes: 2 }],
  });
  assert.equal(capacityAfterInspection.statusCode, 200, capacityAfterInspection.payload);
  assert.equal(capacityAfterInspection.json().simulation.total.allocatedMinutes, 0);
  assert.equal(capacityAfterInspection.json().simulation.total.unscheduledMinutes, 0);
  const closedStepReservation = await post(planner, agenda, { ...slotPayload, stepSequence: 2 });
  assert.equal(closedStepReservation.statusCode, 409, closedStepReservation.payload);
  assert.equal(closedStepReservation.json().code, 'PRODUCTION_SCHEDULE_STEP_FINISHED');
  assert.deepEqual((await get(executionUrl, productionManager)).completionGate, { required: true, ready: true, pendingStepSequences: [] });
  const completionKey = randomUUID();
  const completion = await post(operator, `${productionAction}/complete`, { reason: 'Lote concluído' }, completionKey);
  assert.equal(completion.statusCode, 200, completion.payload);
  assert.equal(completion.json().order.status, 'COMPLETED');
  assert.deepEqual(completion.json().order.reports.map(report => report.quantity).sort(), [1, 2]);
  const replayCompletion = await post(operator, `${productionAction}/complete`, { reason: 'Lote concluído' }, completionKey);
  assert.equal(replayCompletion.statusCode, 200, replayCompletion.payload);
  const inputCostPath = `${productionUrl}/${production.id}/input-cost-preview`;
  assert.equal((await post(operator, inputCostPath, { currency: 'BRL' })).statusCode, 403);
  const incompleteInputCost = await post(planner, inputCostPath, { currency: 'BRL' });
  assert.equal(incompleteInputCost.statusCode, 200, incompleteInputCost.payload);
  assert.equal(incompleteInputCost.json().totalMinor, null);
  const inputCostScenario = { currency: 'BRL', unitCosts: [{ sku: 'CAIXA', unitCostMinor: '125' }],
    includeMovementTrace: true, includeMovementCost: true };
  const inputCost = await post(productionManager, inputCostPath, inputCostScenario);
  assert.equal(inputCost.statusCode, 200, inputCost.payload);
  assert.equal(inputCost.json().totalMinor, '375');
  assert.deepEqual(inputCost.json().movementTrace.map(row => row.sku), ['CAIXA']);
  assert.equal(inputCost.json().movementTrace[0].origins.reduce((total, row) => total + BigInt(row.issuedQuantity), 0n), 3n);
  assert.deepEqual(inputCost.json().movementCosts.pricedSubtotals,
    { issuedMinor: '375', returnedMinor: '0', netMinor: '375' });
  assert.deepEqual(inputCost.json().comparison, { processedQuantity: '3',
    inputs: [{ sku: 'CAIXA', expectedQuantity: '3', consumedQuantity: '3', varianceQuantity: '0' }],
  });
  const inputCostExportPath = `${inputCostPath}/export`;
  assert.equal((await post(operator, inputCostExportPath, inputCostScenario)).statusCode, 403);
  const inputCostDownload = await post(productionManager, inputCostExportPath, inputCostScenario);
  assert.equal(inputCostDownload.statusCode, 200, inputCostDownload.payload);
  assert.equal(inputCostDownload.headers['content-disposition'], 'attachment; filename="previa-custo-insumos.json"');
  assert.equal(inputCostDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(inputCostDownload.json(), { schemaVersion: 1, assumptions: inputCostScenario, preview: inputCost.json() });
  const varianceInputScenario = { ...inputCostScenario, includeCostVariance: true };
  const varianceInputPreview = await post(productionManager, inputCostPath, varianceInputScenario);
  assert.equal(varianceInputPreview.statusCode, 200, varianceInputPreview.payload);
  assert.deepEqual(varianceInputPreview.json().costVariance, { complete: true,
    inputs: [{ sku: 'CAIXA', unitCostMinor: '125', expectedMinor: '375', consumedMinor: '375', varianceMinor: '0' }],
    pricedSubtotals: { expectedMinor: '375', consumedMinor: '375', varianceMinor: '0' },
  });
  assert.deepEqual((await post(productionManager, inputCostExportPath, varianceInputScenario)).json(), {
    schemaVersion: 1, assumptions: varianceInputScenario, preview: varianceInputPreview.json(),
  });
  const tracedInputScenario = { ...inputCostScenario, includeLotTrace: true };
  const tracedInputPreview = await post(productionManager, inputCostPath, tracedInputScenario);
  assert.equal(tracedInputPreview.statusCode, 200, tracedInputPreview.payload);
  assert.deepEqual(tracedInputPreview.json().lotTrace.map(row => row.sku), ['CAIXA']);
  assert.deepEqual((await post(productionManager, inputCostExportPath, tracedInputScenario)).json(), {
    schemaVersion: 1, assumptions: tracedInputScenario, preview: tracedInputPreview.json(),
  });
  const positions = (await app.inject({ url: '/api/stock', headers: { cookie: warehouse } })).json().positions;
  assert.deepEqual(positions, [{ sku: 'CAIXA', onHand: 100, reserved: 0 }, { sku: 'KIT', onHand: 3, reserved: 0 }]);

  const specificationUrl = '/api/quality/specifications';
  const specificationDraft = await post(inspector, specificationUrl, {
    sku: 'KIT', minSampleQuantity: 2, maxDefectiveQuantity: 0, reason: 'Amostra piloto',
  });
  assert.equal(specificationDraft.statusCode, 201, specificationDraft.payload);
  const specificationId = specificationDraft.json().specification.id;
  const activatedSpecification = await post(qualityManager, `${specificationUrl}/${specificationId}/actions/activate`, {
    reason: 'Critério revisado',
  });
  assert.equal(activatedSpecification.statusCode, 200, activatedSpecification.payload);
  const skuSpecifications = await get(`${specificationUrl}?sku=KIT`, inspector);
  assert.ok(skuSpecifications.specifications.some(row => row.id === specificationId));
  const specificationExportPath = `${specificationUrl}/export?sku=KIT`;
  await get(specificationExportPath, requester, 403);
  const specificationDownload = await app.inject({ url: specificationExportPath, headers: { cookie: inspector } });
  assert.equal(specificationDownload.statusCode, 200, specificationDownload.payload);
  assert.equal(specificationDownload.headers['content-disposition'], 'attachment; filename="especificacoes-qualidade.json"');
  assert.equal(specificationDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(specificationDownload.json(), { schemaVersion: 1, filters: { sku: 'KIT' }, ...skuSpecifications });
  const specificationCutoff = '2000-01-01';
  const historicalSpecifications = await get(`${specificationUrl}?sku=KIT&asOf=${specificationCutoff}`, inspector);
  assert.deepEqual(historicalSpecifications, { specifications: [], truncated: false });
  assert.deepEqual(await get(`${specificationExportPath}&asOf=${specificationCutoff}`, inspector), {
    schemaVersion: 1, filters: { sku: 'KIT', asOf: specificationCutoff }, ...historicalSpecifications,
  });
  await get(`${specificationUrl}?asOf=2024-02-30`, inspector, 400);
  const specificationPageFilters = { sku: 'KIT', status: 'ACTIVE', cursor: specificationId, limit: 1 };
  const specificationPageQuery = new URLSearchParams(specificationPageFilters);
  const specificationPage = await get(`${specificationUrl}?${specificationPageQuery}`, inspector);
  assert.deepEqual(specificationPage, { specifications: [], truncated: false });
  assert.deepEqual(await get(`${specificationUrl}/export?${specificationPageQuery}`, inspector), {
    schemaVersion: 1, filters: specificationPageFilters, ...specificationPage,
  });
  const inspectable = await app.inject({ url: '/api/quality/inspectable-orders', headers: { cookie: inspector } });
  assert.equal(inspectable.statusCode, 200, inspectable.payload);
  assert.equal(inspectable.json().orders.find(order => order.id === production.id).specification.id, specificationId);
  const qualityUrl = '/api/quality/inspections';
  const qualitySamplePreview = await post(inspector, `${qualityUrl}/preview`,
    { productionOrderId: production.id, inspectedQuantity: 3, defectiveQuantity: 1, specificationId });
  assert.equal(qualitySamplePreview.statusCode, 200, qualitySamplePreview.payload);
  assert.equal(qualitySamplePreview.headers['cache-control'], 'private, no-store');
  assert.deepEqual(await get(`${qualityUrl}?productionOrderId=${production.id}&limit=1`, inspector),
    { inspections: [], summary: [], truncated: false, nextCursor: null });
  const inspection = await post(inspector, qualityUrl, { productionOrderId: production.id, inspectedQuantity: 3, defectiveQuantity: 1 });
  assert.equal(inspection.statusCode, 201, inspection.payload);
  const inspected = inspection.json().inspection;
  assert.equal(inspected.result, 'FAIL');
  assert.equal(inspected.specification.id, specificationId);
  const specificationDossierPath = `${specificationUrl}/${specificationId}/dossier`;
  await get(specificationDossierPath, requester, 403);
  const specificationDossier = await get(specificationDossierPath, inspector);
  assert.equal(specificationDossier.specification.id, specificationId);
  assert.equal(specificationDossier.usage.inspectionCount, '1');
  assert.deepEqual(await get(`${specificationDossierPath}?download=1`, inspector), specificationDossier);
  const usageDay = new Date(inspected.inspectedAt).toISOString().slice(0, 10);
  const specificationUsagePath = `${qualityUrl}/specification-usage?inspectedFrom=${usageDay}&inspectedTo=${usageDay}&sku=KIT`;
  await get(specificationUsagePath, requester, 403);
  const specificationUsage = await get(specificationUsagePath, inspector);
  assert.ok(specificationUsage.groups.some(row => row.specificationId === specificationId && row.pendingTreatmentCount === '1'));
  const specificationUsageFile = await app.inject({ url: `${specificationUsagePath}&download=1`, headers: { cookie: inspector } });
  assert.equal(specificationUsageFile.headers['content-disposition'], 'attachment; filename="uso-especificacoes-inspecoes.json"');
  assert.deepEqual(specificationUsageFile.json(), specificationUsage);
  const failedSpecificationUsagePath = `${specificationUsagePath}&result=FAIL&specification=${specificationId.toUpperCase()}`;
  const failedSpecificationUsage = await get(failedSpecificationUsagePath, inspector);
  assert.equal(failedSpecificationUsage.filters.specification, specificationId);
  assert.deepEqual(failedSpecificationUsage.groups, specificationUsage.groups.filter(row => row.specificationId === specificationId));
  assert.deepEqual(await get(`${failedSpecificationUsagePath}&download=1`, inspector), failedSpecificationUsage);
  const specComparisonPath = `${qualityUrl}/${inspected.id}/specification-comparison`;
  await get(specComparisonPath, requester, 403);
  const specComparison = await get(specComparisonPath, inspector);
  assert.equal(specComparison.comparison, 'UNCHANGED');
  assert.equal(specComparison.recorded.specificationId, specificationId);
  assert.equal(specComparison.current.simulatedResult, 'FAIL');
  const specComparisonFile = await app.inject({ url: `${specComparisonPath}?download=1`, headers: { cookie: inspector } });
  assert.equal(specComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-especificacao-inspecao.json"');
  assert.deepEqual(specComparisonFile.json(), specComparison);
  assert.deepEqual(qualitySamplePreview.json().specification, inspected.specification);
  assert.equal(qualitySamplePreview.json().result, inspected.result);
  assert.equal(qualitySamplePreview.json().opensCorrectiveTreatment, true);
  const inspectionQuery = `${qualityUrl}?productionOrderId=${production.id}`;
  const failedInspections = await get(`${inspectionQuery}&result=FAIL`, inspector);
  assert.deepEqual(failedInspections.summary, [{ result: 'FAIL', treatmentStatus: 'OPEN', inspectionCount: '1',
    inspectedQuantity: String(inspected.inspectedQuantity), defectiveQuantity: String(inspected.defectiveQuantity),
    oldestInspectedAt: inspected.inspectedAt }]);
  const qualityPage = await get(`${inspectionQuery}&result=FAIL&limit=1`, inspector);
  assert.deepEqual(qualityPage, { ...failedInspections, truncated: false, nextCursor: null });
  const qualityPageExport = await get(`${qualityUrl}/export?productionOrderId=${production.id}&result=FAIL&limit=1`, inspector);
  assert.deepEqual(qualityPageExport, { schemaVersion: 1, filters: { productionOrderId: production.id, result: 'FAIL', limit: 1 }, ...qualityPage });
  const defectRateQuery = `productionOrderId=${production.id}&minDefectRateBps=3333&maxDefectRateBps=3334&limit=1`;
  const qualityDefectRatePage = await get(`${qualityUrl}?${defectRateQuery}`, inspector);
  assert.deepEqual(qualityDefectRatePage.inspections.map(row => row.id), [inspected.id]);
  assert.deepEqual(await get(`${qualityUrl}/export?${defectRateQuery}`, inspector), {
    schemaVersion: 1, filters: { productionOrderId: production.id, result: null, minDefectRateBps: 3333, maxDefectRateBps: 3334, limit: 1 },
    ...qualityDefectRatePage,
  });
  const sampleCoverageQuery = `productionOrderId=${production.id}&sampleCoverage=ABOVE_MINIMUM&limit=1`;
  const sampleCoveragePage = await get(`${qualityUrl}?${sampleCoverageQuery}`, inspector);
  assert.deepEqual(sampleCoveragePage.inspections.map(row => row.id), [inspected.id]);
  assert.deepEqual(await get(`${qualityUrl}/export?${sampleCoverageQuery}`, inspector), {
    schemaVersion: 1, filters: { productionOrderId: production.id, result: null, sampleCoverage: 'ABOVE_MINIMUM', limit: 1 }, ...sampleCoveragePage,
  });
  const defectExcessQuery = `productionOrderId=${production.id}&minExcessDefects=1&limit=1`;
  const excessQualityPage = await get(`${qualityUrl}?${defectExcessQuery}`, inspector);
  assert.deepEqual(excessQualityPage.inspections.map(row => [row.id, row.excessDefects]), [[inspected.id, '1']]);
  assert.equal(excessQualityPage.summary[0].excessDefects, '1');
  assert.deepEqual(await get(`${qualityUrl}/export?${defectExcessQuery}`, inspector), {
    schemaVersion: 1, filters: { productionOrderId: production.id, result: null, minExcessDefects: 1, limit: 1 }, ...excessQualityPage,
  });
  const recordedQualityQuery = `productionOrderId=${production.id}&result=FAIL&limit=1&specification=${specificationId}`;
  const recordedQualityInspections = await get(`${qualityUrl}?${recordedQualityQuery}`, inspector);
  assert.deepEqual(recordedQualityInspections.inspections.map(row => row.id), [inspected.id]);
  assert.deepEqual(await get(`${qualityUrl}/export?${recordedQualityQuery}`, inspector), { schemaVersion: 1,
    filters: { productionOrderId: production.id, result: 'FAIL', limit: 1, specification: specificationId }, ...recordedQualityInspections });
  assert.deepEqual((await get(`${inspectionQuery}&specification=DEFAULT`, inspector)).inspections, []);
  const pendingQualityQuery = `productionOrderId=${production.id}&result=FAIL&limit=1&pendingDays=0`;
  assert.equal(qualityPage.inspections[0].treatment.pendingDays, 0);
  assert.deepEqual(await get(`${qualityUrl}?${pendingQualityQuery}`, inspector), qualityPage);
  assert.deepEqual(await get(`${qualityUrl}/export?${pendingQualityQuery}`, inspector), {
    ...qualityPageExport, filters: { ...qualityPageExport.filters, pendingDays: 0 },
  });
  assert.equal((await get(`${inspectionQuery}&pendingDays=-1`, inspector, 400)).code, 'INVALID_QUALITY_PENDING_DAYS');
  assert.equal((await get(`${qualityUrl}?cursor=invalid`, inspector, 400)).code, 'INVALID_QUALITY_INSPECTION_CURSOR');
  assert.deepEqual(failedInspections.inspections.map(({ id, result }) => [id, result]), [[inspected.id, 'FAIL']]);
  assert.deepEqual((await get(`${inspectionQuery}&result=PASS`, inspector)).inspections, []);
  assert.equal((await get(`${qualityUrl}?result=OTHER`, inspector, 400)).code, 'INVALID_QUALITY_INSPECTION_RESULT');
  await get(`${qualityUrl}?result=FAIL`, requester, 403);
  const inspectionExport = `${qualityUrl}/export?productionOrderId=${production.id}&result=FAIL`;
  await get(inspectionExport, requester, 403);
  const inspectionDownload = await app.inject({ url: inspectionExport, headers: { cookie: inspector } });
  assert.equal(inspectionDownload.statusCode, 200, inspectionDownload.payload);
  assert.equal(inspectionDownload.headers['content-disposition'], 'attachment; filename="inspecoes-producao.json"');
  assert.equal(inspectionDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(inspectionDownload.json(), { schemaVersion: 1, filters: { productionOrderId: production.id, result: 'FAIL' },
    ...failedInspections, truncated: false });
  const exactQualityDocument = new URLSearchParams({ productionOrderId: production.id, inspectionId: inspected.id, sku: inspected.sku });
  assert.deepEqual(await get(`${qualityUrl}?${exactQualityDocument}`, inspector), failedInspections);
  assert.deepEqual(await get(`${qualityUrl}/export?${exactQualityDocument}`, inspector), {
    schemaVersion: 1, filters: { ...Object.fromEntries(exactQualityDocument), result: null }, ...failedInspections, truncated: false,
  });
  const correctiveUrl = `${qualityUrl}/${inspected.id}/actions`;
  const wrongOwner = await post(qualityManager, `${correctiveUrl}/assign`, { ownerId: 'horizonte-mg-quality_operator', actionPlan: 'Rever montagem' });
  assert.equal(wrongOwner.statusCode, 400);
  const assigned = await post(qualityManager, `${correctiveUrl}/assign`, { ownerId: 'horizonte-sp-quality_operator', actionPlan: 'Rever montagem' });
  assert.equal(assigned.statusCode, 200, assigned.payload);
  const assignmentAgeQuery = `?${exactQualityDocument}&assignedDays=0`;
  const activeAssignment = await get(`${qualityUrl}${assignmentAgeQuery}`, inspector);
  assert.equal(activeAssignment.inspections[0].treatment.assignedDays, 0);
  assert.equal((await get(`${qualityUrl}/export${assignmentAgeQuery}`, inspector)).filters.assignedDays, 0);
  const resolved = await post(qualityOwner, `${correctiveUrl}/resolve`, { resolution: 'Procedimento corrigido e registrado' });
  const treatmentEvidencePath = `${qualityUrl}/${inspected.id}/treatment-evidence`;
  const treatmentEvidence = await get(treatmentEvidencePath, qualityManager);
  assert.equal(treatmentEvidence.status, 'RESOLVED');
  assert.deepEqual(treatmentEvidence.issues, []);
  assert.deepEqual(treatmentEvidence.events.map(event => event.action), ['OPEN', 'ASSIGN', 'RESOLVE']);
  await get(treatmentEvidencePath, requester, 403);
  const treatmentEvidenceFile = await app.inject({ url: `${treatmentEvidencePath}?download=1`, headers: { cookie: qualityManager } });
  assert.equal(treatmentEvidenceFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(treatmentEvidenceFile.json(), treatmentEvidence);
  assert.equal(resolved.statusCode, 200, resolved.payload);
  assert.equal(resolved.json().inspection.treatment.status, 'RESOLVED');
  assert.deepEqual((await get(`${qualityUrl}${assignmentAgeQuery}`, inspector)).inspections, []);
  assert.equal(resolved.json().inspection.treatment.pendingDays, null);
  assert.deepEqual((await get(`${qualityUrl}?${pendingQualityQuery}`, inspector)).inspections, []);
  const inspectionDayUtc = new Date(inspected.inspectedAt).toISOString().slice(0, 10);
  const resolvedInspectionQuery = new URLSearchParams({ productionOrderId: production.id, result: 'FAIL', sku: inspected.sku,
    treatmentStatus: 'RESOLVED', treatmentOwnerId: resolved.json().inspection.treatment.ownerId,
    inspectedFrom: inspectionDayUtc, inspectedTo: inspectionDayUtc });
  const resolvedInspections = await get(`${qualityUrl}?${resolvedInspectionQuery}`, inspector);
  assert.deepEqual(resolvedInspections.inspections.map(row => row.id), [inspected.id]);
  const resolvedInspectionListFile = await get(`${qualityUrl}/export?${resolvedInspectionQuery}`, inspector);
  assert.equal(resolvedInspectionListFile.filters.treatmentStatus, 'RESOLVED');
  assert.equal(resolvedInspectionListFile.filters.sku, inspected.sku);
  assert.equal(resolvedInspectionListFile.filters.treatmentOwnerId, resolved.json().inspection.treatment.ownerId);
  assert.equal(resolvedInspectionListFile.filters.inspectedFrom, inspectionDayUtc);
  assert.equal(resolvedInspectionListFile.filters.inspectedTo, inspectionDayUtc);
  assert.deepEqual(resolvedInspectionListFile.inspections, resolvedInspections.inspections);
  const assignedTreatmentDay = resolved.json().inspection.treatment.assignedAt.slice(0, 10);
  const assignedTreatmentQuery = `${resolvedInspectionQuery}&assignedFrom=${assignedTreatmentDay}&assignedTo=${assignedTreatmentDay}`;
  const assignedTreatmentReport = await get(`${qualityUrl}?${assignedTreatmentQuery}`, inspector);
  assert.deepEqual(assignedTreatmentReport, resolvedInspections);
  const assignedTreatmentFile = await get(`${qualityUrl}/export?${assignedTreatmentQuery}`, inspector);
  assert.deepEqual(assignedTreatmentFile, { ...resolvedInspectionListFile,
    filters: { ...resolvedInspectionListFile.filters, assignedFrom: assignedTreatmentDay, assignedTo: assignedTreatmentDay } });
  const assignmentScopeQuery = `${exactQualityDocument}&assignmentScope=ASSIGNED_ONCE&limit=1`;
  const resolutionHoursQuery = `${exactQualityDocument}&minResolutionHours=0&limit=1`;
  const resolutionHoursPage = await get(`${qualityUrl}?${resolutionHoursQuery}`, inspector);
  assert.deepEqual(resolutionHoursPage.inspections.map(row => row.id), [inspected.id]);
  assert.match(resolutionHoursPage.inspections[0].treatment.resolutionHours, /^\d+$/);
  assert.equal(resolutionHoursPage.summary[0].maxResolutionHours, resolutionHoursPage.inspections[0].treatment.resolutionHours);
  assert.deepEqual(await get(`${qualityUrl}/export?${resolutionHoursQuery}`, inspector), {
    schemaVersion: 1, filters: { ...Object.fromEntries(exactQualityDocument), result: null, minResolutionHours: 0, limit: 1 }, ...resolutionHoursPage,
  });
  const targetQuery = `${exactQualityDocument}&targetResolutionHours=48&resolutionTargetStatus=RESOLVED_ON_TIME&limit=1`;
  const targetPage = await get(`${qualityUrl}?${targetQuery}`, inspector);
  assert.deepEqual(targetPage.inspections.map(row => [row.id, row.treatment.resolutionTargetStatus]), [[inspected.id, 'RESOLVED_ON_TIME']]);
  assert.deepEqual(targetPage.resolutionTargetSummary, {
    pendingOnTimeCount: '0', pendingOverdueCount: '0', resolvedOnTimeCount: '1', resolvedLateCount: '0',
  });
  assert.deepEqual(await get(`${qualityUrl}/export?${targetQuery}`, inspector), {
    schemaVersion: 1, filters: { ...Object.fromEntries(exactQualityDocument), result: null,
      targetResolutionHours: 48, resolutionTargetStatus: 'RESOLVED_ON_TIME', limit: 1 }, ...targetPage,
  });
  const assignmentScopeReport = await get(`${qualityUrl}?${assignmentScopeQuery}`, inspector);
  assert.equal(assignmentScopeReport.inspections[0].treatment.assignmentCount, '1');
  assert.deepEqual(assignmentScopeReport.assignmentSummary, { unassignedCount: '0', assignedOnceCount: '1', reassignedCount: '0' });
  assert.deepEqual(await get(`${qualityUrl}/export?${assignmentScopeQuery}`, inspector), {
    schemaVersion: 1, ...assignmentScopeReport,
    filters: { ...Object.fromEntries(exactQualityDocument), result: null, assignmentScope: 'ASSIGNED_ONCE', limit: 1 },
  });
  const resolutionDay = resolved.json().inspection.treatment.resolvedAt.slice(0, 10);
  const resolutionQuery = new URLSearchParams({ inspectionId: inspected.id, resolvedFrom: resolutionDay, resolvedTo: resolutionDay });
  const resolutionList = await get(`${qualityUrl}?${resolutionQuery}`, inspector);
  assert.deepEqual(resolutionList.inspections.map(row => row.id), [inspected.id]);
  const resolutionFile = await get(`${qualityUrl}/export?${resolutionQuery}`, inspector);
  assert.equal(resolutionFile.filters.resolvedTo, resolutionDay);
  assert.deepEqual(resolutionFile.inspections, resolutionList.inspections);
  const qualityDossierPath = `${qualityUrl}/${inspected.id}/export`;
  await get(qualityDossierPath, requester, 403);
  const qualityDossier = await app.inject({ url: qualityDossierPath, headers: { cookie: inspector } });
  assert.equal(qualityDossier.statusCode, 200, qualityDossier.payload);
  assert.equal(qualityDossier.headers['content-disposition'], 'attachment; filename="dossie-inspecao-producao.json"');
  assert.deepEqual(qualityDossier.json(), { schemaVersion: 1, ...await get(`${qualityUrl}/${inspected.id}`, inspector) });
  assert.deepEqual((await app.inject({ url: '/api/stock', headers: { cookie: warehouse } })).json().positions, positions);

  const asset = await post(maintenancePlanner, '/api/maintenance/assets', { code: 'MONT-01', name: 'Montadora de kits' });
  assert.equal(asset.statusCode, 201, asset.payload);
  const assetRegistry = '/api/maintenance/assets';
  await get(`${assetRegistry}/export`, requester, 403);
  const assetPage = await get(assetRegistry, technician);
  const assetDownload = await app.inject({ url: `${assetRegistry}/export`, headers: { cookie: technician } });
  assert.equal(assetDownload.statusCode, 200, assetDownload.payload);
  assert.equal(assetDownload.headers['content-disposition'], 'attachment; filename="ativos-manutencao.json"');
  assert.equal(assetDownload.headers['cache-control'], 'private, no-store');
  assert.ok(assetPage.assets.some(row => row.code === 'MONT-01'));
  assert.deepEqual(assetDownload.json(), { schemaVersion: 1, filters: { cursor: null }, ...assetPage });
  const selectedMaintenanceAssets = await get(`${assetRegistry}?q=mont-01`, technician);
  assert.deepEqual(selectedMaintenanceAssets.assets.map(row => row.code), ['MONT-01']);
  assert.deepEqual(await get(`${assetRegistry}/export?q=mont-01`, technician),
    { schemaVersion: 1, filters: { cursor: null, q: 'mont-01' }, ...selectedMaintenanceAssets });
  assert.equal((await get(`${assetRegistry}?q=%00`, technician, 400)).code, 'INVALID_MAINTENANCE_ASSET_SEARCH');
  const maintenanceUrl = '/api/maintenance/orders';
  const requested = await post(maintenancePlanner, maintenanceUrl, { assetCode: 'MONT-01', type: 'corrective', summary: 'Inspecionar ferramenta' });
  assert.equal(requested.statusCode, 201, requested.payload);
  const workOrder = `${maintenanceUrl}/${requested.json().order.id}`;
  const requestedOrders = await get(`${maintenanceUrl}?status=REQUESTED&assetCode=MONT-01`, technician);
  assert.ok(requestedOrders.workOrders.some(order => order.id === requested.json().order.id));
  assert.ok(requestedOrders.workOrders.every(order => order.assetCode === 'MONT-01' && order.status === 'REQUESTED'));
  assert.ok(!(await get(`${maintenanceUrl}?status=COMPLETED&assetCode=MONT-01`, technician)).workOrders.some(order => order.id === requested.json().order.id));
  assert.equal((await get(`${maintenanceUrl}?status=INVALID`, technician, 400)).code, 'INVALID_MAINTENANCE_ORDER_STATUS');
  await get(`${maintenanceUrl}?status=REQUESTED`, requester, 403);
  const ordersRegistryPath = `${maintenanceUrl}/export?status=REQUESTED&assetCode=MONT-01`;
  await get(ordersRegistryPath, requester, 403);
  const ordersRegistryFile = await app.inject({ url: ordersRegistryPath, headers: { cookie: technician } });
  assert.equal(ordersRegistryFile.statusCode, 200, ordersRegistryFile.payload);
  assert.equal(ordersRegistryFile.headers['content-disposition'], 'attachment; filename="ordens-manutencao.json"');
  assert.equal(ordersRegistryFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(ordersRegistryFile.json(), { schemaVersion: 1, filters: { assetCode: 'MONT-01', status: 'REQUESTED', cursor: null }, ...requestedOrders });
  const partsUrl = `${workOrder}/parts`;
  const reservedPart = await post(maintenancePlanner, partsUrl, { sku: 'CAIXA', quantity: 1, reason: 'Peça para o ajuste' });
  assert.equal(reservedPart.statusCode, 201, reservedPart.payload);
  const sparePart = await post(maintenancePlanner, partsUrl, { sku: 'CAIXA', quantity: 1, reason: 'Peça sobressalente' });
  assert.equal(sparePart.statusCode, 201, sparePart.payload);
  assert.equal((await stock()).reserved, 2);
  const started = await post(technician, `${workOrder}/actions/start`, { downtime: true });
  const maintenanceWorklistPath = `${maintenanceUrl}/worklist?type=corrective&priority=ACTIVE_DOWNTIME&assetCode=MONT-01`;
  await get(maintenanceWorklistPath, requester, 403);
  const activeMaintenanceWorklist = await get(maintenanceWorklistPath, technician);
  const downtimePath = '/api/maintenance/downtime?from=2000-01-01&to=2000-01-01&observedAt=2000-01-02T00:00:00.000Z';
  await get(downtimePath, requester, 403);
  const downtime = await get(downtimePath, technician);
  assert.equal(downtime.totalSeconds, '0');
  const downtimeDownload = await app.inject({ url: `${downtimePath}&download=1`, headers: { cookie: technician } });
  assert.equal(downtimeDownload.statusCode, 200, downtimeDownload.payload);
  assert.equal(downtimeDownload.headers['content-disposition'], 'attachment; filename="indisponibilidade-manutencao.json"');
  assert.equal(downtimeDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(downtimeDownload.json(), { schemaVersion: 1, ...downtime });
  const filteredDowntimePath = `${downtimePath}&status=COMPLETED&minDurationMinutes=60`;
  const filteredDowntime = await get(filteredDowntimePath, technician);
  assert.deepEqual(filteredDowntime, { ...downtime, filters: { ...downtime.filters, status: 'COMPLETED', minDurationMinutes: 60 } });
  assert.deepEqual(await get(`${filteredDowntimePath}&download=1`, technician), { schemaVersion: 1, ...filteredDowntime });
  assert.ok(activeMaintenanceWorklist.workOrders.some(row => `${maintenanceUrl}/${row.id}` === workOrder && row.priority === 'ACTIVE_DOWNTIME'));
  const maintenanceWorklistExportPath = `${maintenanceUrl}/worklist/export?type=corrective&priority=ACTIVE_DOWNTIME&assetCode=MONT-01`;
  await get(maintenanceWorklistExportPath, requester, 403);
  const maintenanceWorklistDownload = await app.inject({ url: maintenanceWorklistExportPath, headers: { cookie: technician } });
  assert.equal(maintenanceWorklistDownload.statusCode, 200, maintenanceWorklistDownload.payload);
  assert.equal(maintenanceWorklistDownload.headers['content-disposition'], 'attachment; filename="fila-ordens-manutencao.json"');
  assert.equal(maintenanceWorklistDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(maintenanceWorklistDownload.json(), { schemaVersion: 1, ...activeMaintenanceWorklist });
  const maintenanceRequestedDay = activeMaintenanceWorklist.workOrders.find(row => `${maintenanceUrl}/${row.id}` === workOrder).requestedAt.slice(0, 10);
  const maintenanceRequestDates = { requestedFrom: maintenanceRequestedDay, requestedTo: maintenanceRequestedDay };
  const maintenanceRequestQuery = new URLSearchParams(maintenanceRequestDates);
  const maintenanceRequestedPage = await get(`${maintenanceWorklistPath}&${maintenanceRequestQuery}`, technician);
  assert.ok(maintenanceRequestedPage.workOrders.some(row => `${maintenanceUrl}/${row.id}` === workOrder));
  assert.ok(maintenanceRequestedPage.workOrders.every(row => row.requestedAt.slice(0, 10) === maintenanceRequestedDay));
  assert.deepEqual(await get(`${maintenanceWorklistExportPath}&${maintenanceRequestQuery}`, technician),
    { schemaVersion: 1, ...maintenanceRequestedPage, filters: maintenanceRequestDates });
  const maintenanceNoDeadlineQuery = 'limit=1&deadlineStatus=NO_DEADLINE&assetCode=MONT-01&priority=ACTIVE_DOWNTIME';
  const maintenanceNoDeadline = await get(`${maintenanceUrl}/worklist?${maintenanceNoDeadlineQuery}`, technician);
  assert.deepEqual(maintenanceNoDeadline.workOrders.map(row => [row.id, row.deadlineStatus, row.dueAt]),
    [[requested.json().order.id, 'NO_DEADLINE', null]]);
  assert.ok(maintenanceNoDeadline.summary.every(row => row.noDeadlineCount === row.orderCount));
  assert.deepEqual(await get(`${maintenanceUrl}/worklist/export?${maintenanceNoDeadlineQuery}`, technician),
    { schemaVersion: 1, ...maintenanceNoDeadline });
  const maintenanceOverdue = await get(`${maintenanceUrl}/worklist?${maintenanceNoDeadlineQuery}&minOverdueHours=0`, technician);
  assert.deepEqual(maintenanceOverdue, { workOrders: [], summary: [], nextCursor: null });
  assert.deepEqual(await get(`${maintenanceUrl}/worklist/export?${maintenanceNoDeadlineQuery}&minOverdueHours=0`, technician),
    { schemaVersion: 1, ...maintenanceOverdue, filters: { minOverdueHours: 0 } });
  await get(`${maintenanceUrl}/worklist?minOverdueHours=-1`, technician, 400);
  await get(`${workOrder}/export`, requester, 403);
  const maintenanceDossier = await app.inject({ url: `${workOrder}/export`, headers: { cookie: technician } });
  assert.equal(maintenanceDossier.statusCode, 200, maintenanceDossier.payload);
  assert.equal(maintenanceDossier.headers['content-disposition'], 'attachment; filename="dossie-ordem-manutencao.json"');
  assert.equal(maintenanceDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(maintenanceDossier.json(), { schemaVersion: 1, ...await get(workOrder, technician) });
  assert.equal(started.statusCode, 200, started.payload);
  const consumedPart = await post(technician, `${partsUrl}/${reservedPart.json().part.id}/actions/consume`, { reason: 'Peça utilizada' });
  assert.equal(consumedPart.statusCode, 200, consumedPart.payload);
  assert.equal(consumedPart.json().part.status, 'CONSUMED');
  const maintenancePartsRegistry = await get(partsUrl, technician);
  const maintenancePartsExportPath = `${partsUrl}/export`;
  await get(maintenancePartsExportPath, requester, 403);
  const maintenancePartsDownload = await app.inject({ url: maintenancePartsExportPath, headers: { cookie: technician } });
  assert.equal(maintenancePartsDownload.statusCode, 200, maintenancePartsDownload.payload);
  assert.equal(maintenancePartsDownload.headers['content-disposition'], 'attachment; filename="historico-pecas-manutencao.json"');
  assert.equal(maintenancePartsDownload.headers['cache-control'], 'private, no-store');
  assert.ok(maintenancePartsRegistry.parts.some(row => row.id === consumedPart.json().part.id && row.status === 'CONSUMED'));
  assert.deepEqual(maintenancePartsDownload.json(), { schemaVersion: 1, orderId: requested.json().order.id, ...maintenancePartsRegistry });
  const consumedMaintenanceParts = await get(`${partsUrl}?status=CONSUMED`, technician);
  assert.deepEqual(consumedMaintenanceParts.parts.map(row => row.id), [consumedPart.json().part.id]);
  assert.deepEqual(await get(`${maintenancePartsExportPath}?status=CONSUMED`, technician),
    { schemaVersion: 1, orderId: requested.json().order.id, filters: { status: 'CONSUMED' }, ...consumedMaintenanceParts });
  assert.equal((await get(`${partsUrl}?status=INVALID`, technician, 400)).code, 'INVALID_MAINTENANCE_PART_STATUS');
  const maintenanceCostPath = `${workOrder}/part-cost-evidence`;
  await get(maintenanceCostPath, requester, 403);
  const chargedPiece = (await get(maintenanceCostPath, maintenancePlanner)).rows.find(row => row.sku === 'CAIXA');
  assert.equal(chargedPiece.netQuantity, '1');
  assert.equal(chargedPiece.status, 'NO_COST_BASIS');
  const movementTracePath = `${maintenanceCostPath}/movements`;
  const movementTrace = await get(`${movementTracePath}?sku=CAIXA`, technician);
  assert.deepEqual(movementTrace.operations.map(row => [row.sourceId, row.status]), [[consumedPart.json().part.id, 'MATCHED']]);
  const reservationEvidencePath = `${maintenanceCostPath}/reservations`;
  await get(reservationEvidencePath, requester, 403);
  const reservationEvidence = await get(reservationEvidencePath, technician);
  assert.deepEqual(reservationEvidence.rows, [{
    sku: 'CAIXA', originalQuantity: '2', openQuantity: '1', releasedQuantity: '0', consumedQuantity: '1', reservationMismatches: '0',
  }]);
  const reservationFile = await app.inject({ url: `${reservationEvidencePath}?download=1`, headers: { cookie: technician } });
  assert.equal(reservationFile.headers['content-disposition'], 'attachment; filename="conferencia-reservas-manutencao.json"');
  assert.deepEqual(reservationFile.json(), reservationEvidence);
  const traceWithReservations = await get(`${movementTracePath}?sku=CAIXA&scope=with-reservations`, technician);
  assert.equal(traceWithReservations.scope, 'with-reservations');
  assert.equal(traceWithReservations.operations.filter(row => row.sourceType === 'maintenance_part_reserve' && row.status === 'MATCHED').length, 2);
  const movementTraceExport = `${movementTracePath}/export?sku=CAIXA`;
  await get(movementTraceExport, requester, 403);
  const movementTraceFile = await app.inject({ url: movementTraceExport, headers: { cookie: technician } });
  assert.equal(movementTraceFile.statusCode, 200, movementTraceFile.payload);
  assert.equal(movementTraceFile.headers['content-disposition'], 'attachment; filename="rastreio-movimentos-pecas.json"');
  assert.equal(movementTraceFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(movementTraceFile.json(), { schemaVersion: 1, cursor: null, ...movementTrace });
  const matchedMovementTrace = await get(`${movementTracePath}?sku=CAIXA&status=MATCHED`, technician);
  assert.deepEqual(matchedMovementTrace.operations, movementTrace.operations);
  assert.deepEqual(matchedMovementTrace.summary, { MATCHED: '1', MISSING: '0', MULTIPLE: '0', MISMATCH: '0' });
  assert.equal(matchedMovementTrace.filteredCount, '1');
  assert.deepEqual(await get(`${movementTraceExport}&status=MATCHED`, technician), {
    schemaVersion: 1, cursor: null, ...matchedMovementTrace,
  });
  const postingPreviewPath = `${workOrder}/part-posting-preview`;
  assert.equal((await get(postingPreviewPath, technician)).accountingPeriod.status, 'ORDER_NOT_COMPLETED');
  const finished = await post(technician, `${workOrder}/actions/finish`, { reason: 'Ferramenta liberada após inspeção' });
  assert.ok(!(await get(maintenanceWorklistPath, technician)).workOrders.some(row => `${maintenanceUrl}/${row.id}` === workOrder));
  assert.equal(finished.statusCode, 200, finished.payload);
  const completedMaintenanceQuery = 'assetCode=MONT-01&completionStatus=NO_DEADLINE';
  const completedMaintenance = await get(`${maintenanceUrl}?${completedMaintenanceQuery}`, technician);
  assert.deepEqual(completedMaintenance.workOrders.map(order => [order.id, order.completionStatus]), [[requested.json().order.id, 'NO_DEADLINE']]);
  assert.equal(completedMaintenance.total, '1');
  assert.deepEqual(await get(`${maintenanceUrl}/export?${completedMaintenanceQuery}`, technician), { schemaVersion: 1,
    filters: { assetCode: 'MONT-01', cursor: null, status: null, completionStatus: 'NO_DEADLINE' }, ...completedMaintenance });
  const releaseEvidencePath = `${maintenanceCostPath}/releases`;
  await get(releaseEvidencePath, requester, 403);
  const releaseEvidence = await get(releaseEvidencePath, technician);
  assert.deepEqual(releaseEvidence.rows.map(row => [row.sku, row.releasedQuantity, row.orderCloseMovementQuantity, row.status]),
    [['CAIXA', '1', '1', 'MATCHED']]);
  const releaseEvidenceFile = await app.inject({ url: `${releaseEvidencePath}?download=1`, headers: { cookie: technician } });
  assert.equal(releaseEvidenceFile.headers['content-disposition'], 'attachment; filename="conferencia-liberacoes-manutencao.json"');
  assert.deepEqual(releaseEvidenceFile.json(), releaseEvidence);
  const partCostBasisPath = `${workOrder}/part-cost-basis`;
  const costBasisRequest = await post(maintenancePlanner, partCostBasisPath, { sku: 'CAIXA', currency: 'BRL', unitCostMinor: '1234',
    evidenceReference: 'CUSTO-PECA-01', reason: 'Valor unitário documentado para a peça consumida' });
  assert.equal(costBasisRequest.statusCode, 201, costBasisRequest.payload);
  const costBasisId = costBasisRequest.json().entry.id;
  const costQueuePath = '/api/maintenance/part-cost-basis';
  await get(costQueuePath, warehouse, 403);
  assert.ok((await get(costQueuePath, controller)).entries.some(row => row.id === costBasisId));
  const approvedPartCost = await post(controller, `${partCostBasisPath}/${costBasisId}/review`, {
    decision: 'approve', reason: 'Quantidade consumida e base unitária conferidas',
  });
  assert.equal(approvedPartCost.statusCode, 200, approvedPartCost.payload);
  assert.equal(approvedPartCost.json().entry.costMinor, '1234');
  assert.ok(!(await get(costQueuePath, controller)).entries.some(row => row.id === costBasisId));
  const approvedBasisQueue = await get(`${costQueuePath}?status=APPROVED`, controller);
  assert.ok(approvedBasisQueue.entries.some(row => row.id === costBasisId));
  assert.ok(approvedBasisQueue.entries.every(row => row.status === 'APPROVED'));
  const basisQueueExport = `${costQueuePath}/export?status=APPROVED`;
  await get(basisQueueExport, warehouse, 403);
  const basisQueueFile = await app.inject({ url: basisQueueExport, headers: { cookie: controller } });
  assert.equal(basisQueueFile.statusCode, 200, basisQueueFile.payload);
  assert.equal(basisQueueFile.headers['content-disposition'], 'attachment; filename="fila-bases-custo-pecas-manutencao.json"');
  assert.equal(basisQueueFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(basisQueueFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedBasisQueue });
  const basisQueueScope = { status: 'APPROVED', orderId: approvedPartCost.json().entry.orderId, sku: 'CAIXA', currency: 'BRL' };
  const basisNextQuery = new URLSearchParams({ ...basisQueueScope, cursor: costBasisId, limit: '1' });
  const basisNextPage = await get(`${costQueuePath}?${basisNextQuery}`, controller);
  assert.deepEqual(basisNextPage.entries, []);
  assert.deepEqual(await get(`${costQueuePath}/export?${basisNextQuery}`, controller), {
    schemaVersion: 1, filters: { ...basisQueueScope, cursor: costBasisId, limit: 1 }, ...basisNextPage,
  });
  assert.equal((await get(`${costQueuePath}?status=INVALID`, controller, 400)).code, 'MAINTENANCE_PART_BASIS_INVALID_STATUS');
  await get(`${costQueuePath}?status=ALL`, warehouse, 403);
  assert.equal((await get(partCostBasisPath, technician)).entries.find(row => row.id === costBasisId).basisStatus, 'CURRENT');
  await get(postingPreviewPath, requester, 403);
  const postingPreview = await get(postingPreviewPath, controller);
  assert.deepEqual(postingPreview.accountingPeriod, { date: localDay.format(new Date(finished.json().order.finishedAt)),
    period: date, timeZone: 'America/Sao_Paulo', status: 'OPEN' });
  const postingCandidate = postingPreview.rows.find(row => row.sku === 'CAIXA');
  assert.equal(postingCandidate.status, 'MAPPING_REQUIRED');
  assert.equal(postingCandidate.candidateLines.length, 2);
  assert.ok(postingCandidate.candidateLines.every(row => row.amountMinor === '1234'));
  const localAccountingManager = await login('horizonte-sp-accounting_manager');
  const maintenanceExpense = await post(localAccountingManager, accountsUrl, { code: 'MAINTENANCE_EXPENSE', name: 'Despesa de manutenção',
    type: 'EXPENSE', postable: true, reason: 'Conta interna para a prévia de peças' });
  assert.equal(maintenanceExpense.statusCode, 201, maintenanceExpense.payload);
  const adjustmentRulesPath = '/api/stock/inventory-adjustment-rules';
  await get(adjustmentRulesPath, warehouse, 403);
  const proposedAdjustmentRule = await post(localAccountingManager, adjustmentRulesPath, {
    direction: 'SHORTAGE', debitAccount: 'MAINTENANCE_EXPENSE', creditAccount: 'INVENTORY', reason: 'Contas da falta no piloto',
  });
  assert.equal(proposedAdjustmentRule.statusCode, 201, proposedAdjustmentRule.payload);
  const adjustmentRuleId = proposedAdjustmentRule.json().rule.id;
  const adjustmentRuleReview = await post(controller, `${adjustmentRulesPath}/${adjustmentRuleId}/review`, {
    decision: 'approve', reason: 'Contas da falta conferidas',
  });
  assert.equal(adjustmentRuleReview.statusCode, 200, adjustmentRuleReview.payload);
  assert.deepEqual((await get(`${adjustmentRulesPath}?direction=SHORTAGE&status=APPROVED`, controller)).rules.map(row => row.id),
    [adjustmentRuleId]);
  const configuredAdjustment = (await get(adjustmentReviewPath, controller)).adjustments.find(row => row.countId === count.id);
  assert.equal(configuredAdjustment.postingReadiness.rule.id, adjustmentRuleId);
  assert.ok(!configuredAdjustment.postingReadiness.blockers.includes('POSTING_RULE_REQUIRED'));
  assert.ok(configuredAdjustment.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
  const basisPath = `/api/stock/inventory-adjustments/${count.id}/valuation-bases`;
  const basisInput = { receiptSource: { purchaseId: secondPurchase, receiptId: 'R-100' }, reason: 'Custo unitário conferido' };
  assert.equal((await post(controller, basisPath, basisInput)).statusCode, 403);
  const proposedBasis = await post(localAccountingManager, basisPath, basisInput);
  assert.equal(proposedBasis.statusCode, 201, proposedBasis.payload);
  const basisId = proposedBasis.json().basis.id;
  assert.deepEqual(proposedBasis.json().basis.receiptSource,
    { ...basisInput.receiptSource, entryId: costSources.references[0].entryId });
  const reviewedBasis = await post(controller, `${basisPath}/${basisId}/review`, { decision: 'approve', reason: 'Documento verificado' });
  assert.equal(reviewedBasis.statusCode, 200, reviewedBasis.payload);
  const basisDossierPath = `${basisPath}/${basisId}/export`;
  await get(basisDossierPath, warehouse, 403);
  await get(basisDossierPath, remoteController, 404);
  const basisDownload = await app.inject({ url: basisDossierPath, headers: { cookie: controller } });
  assert.equal(basisDownload.statusCode, 200, basisDownload.payload);
  assert.equal(basisDownload.headers['content-disposition'], 'attachment; filename="dossie-base-valoracao.json"');
  assert.equal(basisDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(basisDownload.json(), { schemaVersion: 1,
    basis: { ...reviewedBasis.json().basis, receiptSourceStatus: 'CONFIRMED_REFERENCE' },
    currentTrace: { status: 'TRACE_CONFIRMED', movementId: reviewedBasis.json().basis.movementId, movementConfirmed: true } });
  assert.deepEqual((await get(basisPath, controller)).bases.map(row => [row.id, row.status, row.valueDeltaMinor, row.receiptSourceStatus]),
    [[basisId, 'APPROVED', '-2400', 'CONFIRMED_REFERENCE']]);
  const basisWithdrawalPath = `${basisPath}/${basisId}/withdrawals`;
  assert.equal((await post(warehouse, basisWithdrawalPath, { reason: 'Referência em revisão' })).statusCode, 403);
  const validSourceWithdrawal = await post(localAccountingManager, basisWithdrawalPath, { reason: 'Referência em revisão' });
  assert.equal(validSourceWithdrawal.statusCode, 409, validSourceWithdrawal.payload);
  assert.equal(validSourceWithdrawal.json().code, 'INVENTORY_ADJUSTMENT_BASIS_SOURCE_STILL_VALID');
  const documentedAdjustment = (await get(adjustmentReviewPath, controller)).adjustments.find(row => row.countId === count.id);
  assert.equal(documentedAdjustment.valuationStatus, 'DOCUMENTED_COST_BASIS');
  assert.equal(documentedAdjustment.postingReadiness.valuationBasis.id, basisId);
  assert.ok(documentedAdjustment.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
  const inventoryPostingPreviewPath = `/api/stock/inventory-adjustments/${count.id}/posting-preview`;
  await get(inventoryPostingPreviewPath, warehouse, 403);
  const inventoryPostingPreview = await get(inventoryPostingPreviewPath, controller);
  assert.equal(inventoryPostingPreview.mode, 'SCENARIO');
  assert.equal(inventoryPostingPreview.status, 'BLOCKED');
  assert.deepEqual(inventoryPostingPreview.lines, [
    { account: 'MAINTENANCE_EXPENSE', debitMinor: '2400', creditMinor: '0' },
    { account: 'INVENTORY', debitMinor: '0', creditMinor: '2400' },
  ]);
  const valuationReconciliationPath = `/api/stock/inventory-adjustments/${count.id}/valuation-reconciliations`;
  const valuationDeclaration = { valuationReference: 'VALORACAO-DECLARADA-01', movementId: documentedAdjustment.postingReadiness.valuationBasis.movementId,
    currency: 'BRL', quantityDelta: '-2', valueDeltaMinor: '-2400', reason: 'Referência do movimento conferido' };
  await get(valuationReconciliationPath, warehouse, 403);
  const divergentReconciliation = await post(localAccountingManager, valuationReconciliationPath,
    { ...valuationDeclaration, valuationReference: 'VALORACAO-A-CORRIGIR', valueDeltaMinor: '-2399' });
  assert.equal(divergentReconciliation.statusCode, 201, divergentReconciliation.payload);
  const divergentValuationId = divergentReconciliation.json().reconciliation.id;
  const rejectedValuation = await post(controller, `${valuationReconciliationPath}/${divergentValuationId}/review`,
    { decision: 'reject', reason: 'Corrigir o valor informado' });
  assert.equal(rejectedValuation.statusCode, 200, rejectedValuation.payload);
  const proposedReconciliation = await post(localAccountingManager, valuationReconciliationPath,
    { ...valuationDeclaration, supersedesId: divergentValuationId });
  assert.equal(proposedReconciliation.statusCode, 201, proposedReconciliation.payload);
  const valuationReconciliationId = proposedReconciliation.json().reconciliation.id;
  assert.equal(proposedReconciliation.json().reconciliation.supersedesId, divergentValuationId);
  assert.equal((await get(`${valuationReconciliationPath}/${divergentValuationId}/export`, controller))
    .reconciliation.supersededById, valuationReconciliationId);
  const valuationDecision = await post(controller, `${valuationReconciliationPath}/${valuationReconciliationId}/review`,
    { decision: 'approve', reason: 'Referência e valores conferidos' });
  assert.equal(valuationDecision.statusCode, 200, valuationDecision.payload);
  assert.deepEqual((await get(valuationReconciliationPath, controller)).reconciliations.map(row => [row.id, row.status, row.mismatches]),
    [[valuationReconciliationId, 'APPROVED', []], [divergentValuationId, 'REJECTED', ['AMOUNT']]]);
  const reconciledPostingPreview = await get(inventoryPostingPreviewPath, controller);
  assert.equal(reconciledPostingPreview.adjustment.postingReadiness.valuationReconciliation.id, valuationReconciliationId);
  assert.deepEqual(reconciledPostingPreview.adjustment.postingReadiness.ledgerAmount,
    { status: 'WITHIN_LIMIT', amountMinor: '2400', maxLineAmountMinor: '9007199254740991' });
  assert.equal(reconciledPostingPreview.status, 'BLOCKED');
  const inventoryPostingEvidencePath = `/api/stock/inventory-adjustments/${count.id}/posting-evidence`;
  const documentedPostingEvidence = await get(inventoryPostingEvidencePath, controller);
  assert.equal(documentedPostingEvidence.status, 'DOCUMENTARY_READY');
  assert.equal(documentedPostingEvidence.officialValuation, 'PENDING');
  assert.deepEqual(documentedPostingEvidence.blockers, []);
  assert.equal(documentedPostingEvidence.basis.receiptSourceStatus, 'CONFIRMED_REFERENCE');
  assert.equal(documentedPostingEvidence.reconciliation.id, valuationReconciliationId);
  assert.deepEqual(documentedPostingEvidence.postingDraft, {
    period: reconciledPostingPreview.period, currency: 'BRL', amountMinor: '2400', lines: [
      { account: documentedPostingEvidence.rule.debitAccount, debitMinor: '2400', creditMinor: '0' },
      { account: documentedPostingEvidence.rule.creditAccount, debitMinor: '0', creditMinor: '2400' },
    ],
  });
  const inventoryPostingEvidenceFile = await app.inject({ url: `${inventoryPostingEvidencePath}?download=1`, headers: { cookie: controller } });
  assert.equal(inventoryPostingEvidenceFile.headers['content-disposition'], 'attachment; filename="prontidao-documental-ajuste.json"');
  assert.deepEqual(inventoryPostingEvidenceFile.json(), documentedPostingEvidence);
  await get(inventoryPostingEvidencePath, warehouse, 403);
  await get(inventoryPostingEvidencePath, remoteController, 404);
  const postingEvidenceRecordsPath = `${inventoryPostingEvidencePath}/records`;
  const postingEvidenceInput = { reason: 'Documentação interna conferida' };
  assert.equal((await post(localAccountingManager, postingEvidenceRecordsPath, postingEvidenceInput)).statusCode, 403);
  const postingEvidenceRecordResponse = await post(controller, postingEvidenceRecordsPath, postingEvidenceInput);
  assert.equal(postingEvidenceRecordResponse.statusCode, 201, postingEvidenceRecordResponse.payload);
  const postingEvidenceRecord = postingEvidenceRecordResponse.json();
  assert.deepEqual(postingEvidenceRecord.report, documentedPostingEvidence);
  const evidenceRecords = await get(postingEvidenceRecordsPath, controller);
  assert.deepEqual(evidenceRecords.records.map(row => row.id), [postingEvidenceRecord.id]);
  assert.equal(evidenceRecords.nextCursor, null);
  assert.equal(evidenceRecords.records[0].report, undefined);
  assert.equal(evidenceRecords.records[0].validity, undefined);
  assert.equal(evidenceRecords.validitySummary, undefined);
  const evidenceValidityPath = `${postingEvidenceRecordsPath}?validity=1`;
  await get(evidenceValidityPath, warehouse, 403);
  await get(evidenceValidityPath, remoteController, 404);
  assert.equal((await get(`${postingEvidenceRecordsPath}?validity=0`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_EVIDENCE_VALIDITY');
  const evidenceRecordPath = `${postingEvidenceRecordsPath}/${postingEvidenceRecord.id}`;
  const evidenceRecordFile = await app.inject({ url: `${evidenceRecordPath}?download=1`, headers: { cookie: controller } });
  assert.equal(evidenceRecordFile.statusCode, 200, evidenceRecordFile.payload);
  assert.equal(evidenceRecordFile.headers['content-disposition'], 'attachment; filename="registro-documental-ajuste.json"');
  assert.equal(evidenceRecordFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(evidenceRecordFile.json(), postingEvidenceRecord);
  assert.deepEqual(await get(evidenceRecordPath, localAccountingManager), postingEvidenceRecord);
  await get(evidenceRecordPath, warehouse, 403);
  await get(evidenceRecordPath, remoteController, 404);
  await get(`${postingEvidenceRecordsPath}/id-invalido`, controller, 404);
  await get(`/api/stock/inventory-adjustments/${randomUUID()}/posting-evidence/records/${postingEvidenceRecord.id}`, controller, 404);
  const evidenceRecordComparisonPath = `${evidenceRecordPath}/comparison`;
  const evidenceRecordComparison = await get(evidenceRecordComparisonPath, controller);
  assert.deepEqual(evidenceRecordComparison.changedFields, []);
  assert.equal(evidenceRecordComparison.status, 'CURRENT');
  assert.deepEqual(evidenceRecordComparison.documentChanges, []);
  assert.deepEqual(evidenceRecordComparison.blockerChanges, { added: [], removed: [] });
  assert.deepEqual(evidenceRecordComparison.draftComparison, {
    recordedAvailable: true, currentAvailable: true, amountDeltaMinor: '0', accountChanges: [],
  });
  assert.deepEqual(await get(`${evidenceRecordComparisonPath}?download=1`, controller), evidenceRecordComparison);
  const evidenceReadinessPath = `${evidenceRecordComparisonPath}?reviewReadiness=1`;
  const availableEvidenceReview = await get(evidenceReadinessPath, localAccountingManager);
  assert.deepEqual(availableEvidenceReview.reviewReadiness, { approveBlockedBy: null, rejectBlockedBy: null });
  assert.deepEqual(await get(`${evidenceReadinessPath}&download=1`, localAccountingManager), availableEvidenceReview);
  assert.deepEqual((await get(evidenceReadinessPath, controller)).reviewReadiness, {
    approveBlockedBy: 'INVENTORY_POSTING_EVIDENCE_REVIEW_ACCESS_DENIED',
    rejectBlockedBy: 'INVENTORY_POSTING_EVIDENCE_REVIEW_ACCESS_DENIED',
  });
  await get(evidenceRecordComparisonPath, remoteController, 404);
  const historicalEvidenceId = randomUUID();
  await pool.query(`INSERT INTO erp_inventory_posting_evidence_record (id, count_id, report, reason, recorded_by)
    SELECT $1, count_id, report - 'postingDraft', reason, recorded_by
    FROM erp_inventory_posting_evidence_record WHERE id = $2`, [historicalEvidenceId, postingEvidenceRecord.id]);
  const historicalEvidencePath = `${postingEvidenceRecordsPath}/${historicalEvidenceId}/comparison`;
  const historicalEvidence = await get(historicalEvidencePath, controller);
  assert.deepEqual((await get(`${historicalEvidencePath}?reviewReadiness=1`, localAccountingManager)).reviewReadiness, {
    approveBlockedBy: 'INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED', rejectBlockedBy: 'INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED',
  });
  assert.equal(historicalEvidence.status, 'CURRENT');
  assert.equal(historicalEvidence.recorded.report.postingDraft, undefined);
  assert.deepEqual(historicalEvidence.current.postingDraft, documentedPostingEvidence.postingDraft);
  assert.deepEqual(historicalEvidence.draftComparison, {
    recordedAvailable: false, currentAvailable: true, amountDeltaMinor: null, accountChanges: [],
  });
  const evidenceValidity = await get(evidenceValidityPath, controller);
  assert.deepEqual(evidenceValidity.validitySummary, { current: 2, outdated: 0 });
  assert.deepEqual(evidenceValidity.records.find(row => row.id === postingEvidenceRecord.id),
    { ...evidenceRecords.records[0], validity: 'CURRENT', hasPostingDraft: true });
  const legacyValidity = evidenceValidity.records.find(row => row.id === historicalEvidenceId);
  assert.equal(legacyValidity.validity, 'CURRENT');
  assert.equal(legacyValidity.hasPostingDraft, false);
  const evidenceValidityFile = await app.inject({ url: `${evidenceValidityPath}&download=1`, headers: { cookie: controller } });
  assert.equal(evidenceValidityFile.headers['content-disposition'], 'attachment; filename="historico-documental-ajuste.json"');
  assert.equal(evidenceValidityFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(evidenceValidityFile.json(), evidenceValidity);
  const validityAfterLast = await get(`${evidenceValidityPath}&cursor=${evidenceValidity.records.at(-1).id}`, controller);
  assert.deepEqual(validityAfterLast, { schemaVersion: 1, records: [], nextCursor: null, validitySummary: { current: 0, outdated: 0 } });
  const evidenceReviewPath = `${evidenceRecordPath}/review`;
  const evidenceReviewInput = { decision: 'approve', reason: 'Partidas e documentação conferidas' };
  const inventoryPostingDraftQueue = '/api/stock/inventory-adjustments/posting-drafts';
  const pendingDraftQuery = '?sku=CAIXA&decision=PENDING&validity=1';
  const pendingDrafts = await get(`${inventoryPostingDraftQueue}${pendingDraftQuery}`, localAccountingManager);
  assert.deepEqual(pendingDrafts.summary, { pending: '1', approved: '0', rejected: '0' });
  assert.deepEqual(pendingDrafts.records.map(row => [row.id, row.decision, row.validity]),
    [[postingEvidenceRecord.id, 'PENDING', 'CURRENT']]);
  assert.equal(pendingDrafts.records[0].draft.amountMinor, documentedPostingEvidence.postingDraft.amountMinor);
  assert.equal(pendingDrafts.records[0].report, undefined);
  const ageDraftPath = `${inventoryPostingDraftQueue}${pendingDraftQuery}&minPendingDays=0`;
  const freshDrafts = await get(ageDraftPath, localAccountingManager);
  assert.deepEqual(freshDrafts.summary, { ...pendingDrafts.summary, pendingAtMinimumAge: '1' });
  assert.deepEqual(freshDrafts.records, [{ ...pendingDrafts.records[0], pendingDays: 0 }]);
  assert.equal(freshDrafts.filters.minPendingDays, 0);
  assert.deepEqual(await get(`${ageDraftPath}&download=1`, controller), freshDrafts);
  const olderDrafts = await get(`${inventoryPostingDraftQueue}${pendingDraftQuery}&minPendingDays=1`, localAccountingManager);
  assert.deepEqual(olderDrafts.summary, { ...pendingDrafts.summary, pendingAtMinimumAge: '0' });
  assert.deepEqual(olderDrafts.records, []);
  assert.equal((await get(`${inventoryPostingDraftQueue}?decision=APPROVED&minPendingDays=0`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_PENDING_AGE');
  assert.deepEqual((await get(inventoryPostingDraftQueue, accountingManager)).records, []);
  await get(inventoryPostingDraftQueue, warehouse, 403);
  await get(`${inventoryPostingDraftQueue}?validity=1&limit=11`, controller, 400);
  assert.equal((await post(controller, evidenceReviewPath, evidenceReviewInput)).statusCode, 403);
  assert.equal((await post(accountingManager, evidenceReviewPath, evidenceReviewInput)).statusCode, 404);
  assert.equal((await post(localAccountingManager, evidenceReviewPath, { ...evidenceReviewInput, decision: 'post' })).statusCode, 400);
  assert.equal((await post(localAccountingManager, `${postingEvidenceRecordsPath}/${historicalEvidenceId}/review`, evidenceReviewInput)).json().code,
    'INVENTORY_POSTING_EVIDENCE_DRAFT_REQUIRED');
  await assert.rejects(pool.query(`INSERT INTO erp_inventory_posting_evidence_review (evidence_id, decision, reason, reviewed_by)
    VALUES ($1, 'APPROVED', $2, $3)`, [postingEvidenceRecord.id, evidenceReviewInput.reason, postingEvidenceRecord.recordedBy]),
  { code: '23514' });
  const evidencePeriod = ['horizonte', `${documentedPostingEvidence.period}-01`];
  await pool.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = $1 AND period = $2", evidencePeriod);
  try {
    const outdated = await get(evidenceRecordComparisonPath, controller);
    assert.deepEqual((await get(evidenceReadinessPath, localAccountingManager)).reviewReadiness,
      { approveBlockedBy: 'INVENTORY_POSTING_EVIDENCE_OUTDATED', rejectBlockedBy: null });
    assert.equal(outdated.status, 'OUTDATED');
    assert.equal(outdated.current.periodStatus, 'CLOSED');
    assert.ok(outdated.changedFields.includes('periodStatus'));
    assert.ok(outdated.changedFields.includes('postingDraft'));
    assert.equal(outdated.current.postingDraft, undefined);
    assert.deepEqual(outdated.documentChanges.find(change => change.field === 'periodStatus'),
      { field: 'periodStatus', recorded: 'OPEN', current: 'CLOSED' });
    assert.deepEqual(outdated.blockerChanges, { added: outdated.current.blockers, removed: [] });
    assert.ok(outdated.blockerChanges.added.includes('ACCOUNTING_PERIOD_CLOSED'));
    assert.deepEqual(outdated.draftComparison, {
      recordedAvailable: true, currentAvailable: false, amountDeltaMinor: null, accountChanges: [],
    });
    assert.equal((await get(historicalEvidencePath, controller)).status, 'OUTDATED');
    const outdatedValidity = await get(evidenceValidityPath, controller);
    assert.deepEqual(outdatedValidity.validitySummary, { current: 0, outdated: 2 });
    assert.ok(outdatedValidity.records.every(row => row.validity === 'OUTDATED'));
    const outdatedDrafts = await get(`${inventoryPostingDraftQueue}${pendingDraftQuery}`, localAccountingManager);
    assert.equal(outdatedDrafts.records[0].validity, 'OUTDATED');
    assert.deepEqual(await get(evidenceRecordPath, controller), postingEvidenceRecord);
    assert.equal((await post(localAccountingManager, evidenceReviewPath, evidenceReviewInput)).json().code,
      'INVENTORY_POSTING_EVIDENCE_OUTDATED');
  } finally {
    await pool.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = $1 AND period = $2", evidencePeriod);
  }
  const evidenceJournalTotal = async () => (await pool.query(
    "SELECT count(*)::text AS total FROM erp_ledger_entry WHERE company_id = 'horizonte' AND branch_id = 'horizonte-sp'",
  )).rows[0].total;
  const beforeEvidenceReview = await evidenceJournalTotal();
  const evidenceReviewKeys = [randomUUID(), randomUUID()];
  const evidenceReviewAttempts = await Promise.all(evidenceReviewKeys.map(key =>
    post(localAccountingManager, evidenceReviewPath, evidenceReviewInput, key)));
  assert.deepEqual(evidenceReviewAttempts.map(response => response.statusCode).sort(), [200, 409]);
  const successfulReviewIndex = evidenceReviewAttempts.findIndex(response => response.statusCode === 200);
  const reviewedEvidence = evidenceReviewAttempts[successfulReviewIndex].json();
  assert.deepEqual(reviewedEvidence.report, postingEvidenceRecord.report);
  assert.equal(reviewedEvidence.review.decision, 'APPROVED');
  assert.equal(reviewedEvidence.review.reviewedBy, 'horizonte-sp-accounting_manager');
  assert.equal(reviewedEvidence.review.reason, evidenceReviewInput.reason);
  assert.deepEqual((await post(localAccountingManager, evidenceReviewPath, evidenceReviewInput,
    evidenceReviewKeys[successfulReviewIndex])).json(), reviewedEvidence);
  assert.deepEqual(await get(`${evidenceRecordPath}?download=1`, controller), reviewedEvidence);
  assert.deepEqual((await get(evidenceValidityPath, controller)).records.find(row => row.id === postingEvidenceRecord.id).review,
    reviewedEvidence.review);
  const approvedTotalsPath = `${inventoryPostingDraftQueue}?period=${documentedPostingEvidence.period}&sku=CAIXA&latest=1&validity=1`;
  const draftTotalsRow = { currency: documentedPostingEvidence.postingDraft.currency, currentCount: 1,
    currentMinor: documentedPostingEvidence.postingDraft.amountMinor, outdatedCount: 0, outdatedMinor: '0' };
  const liveDraftTotals = await get(approvedTotalsPath, controller);
  assert.deepEqual(liveDraftTotals.approvedDraftTotals, [draftTotalsRow]);
  assert.deepEqual(await get(`${approvedTotalsPath}&download=1`, controller), liveDraftTotals);
  const triagePath = `${inventoryPostingDraftQueue}?sku=CAIXA&validity=1&changedField=periodStatus&limit=1`;
  const emptyTriage = await get(triagePath, controller);
  assert.deepEqual(emptyTriage.records, []);
  assert.deepEqual(emptyTriage.changeSummary, { examined: 1, matched: 0, byField: [] });
  await pool.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = $1 AND period = $2", evidencePeriod);
  try {
    assert.deepEqual((await get(approvedTotalsPath, controller)).approvedDraftTotals, [{ ...draftTotalsRow,
      currentCount: 0, currentMinor: '0', outdatedCount: 1, outdatedMinor: draftTotalsRow.currentMinor }]);
    const triage = await get(triagePath, controller);
    assert.equal(triage.filters.changedField, 'periodStatus');
    assert.equal(triage.records[0].id, postingEvidenceRecord.id);
    assert.equal(triage.records[0].validity, 'OUTDATED');
    assert.ok(triage.records[0].changedFields.includes('periodStatus'));
    assert.deepEqual(triage.changeSummary.byField.find(row => row.field === 'periodStatus'), { field: 'periodStatus', count: 1 });
    assert.deepEqual(await get(`${triagePath}&download=1`, controller), triage);
  } finally {
    await pool.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = $1 AND period = $2", evidencePeriod);
  }
  const secondEvidence = (await post(controller, postingEvidenceRecordsPath, postingEvidenceInput)).json();
  const rejectedEvidence = await post(localAccountingManager, `${postingEvidenceRecordsPath}/${secondEvidence.id}/review`,
    { decision: 'reject', reason: 'A revisão requer documentação complementar' });
  assert.equal(rejectedEvidence.statusCode, 200, rejectedEvidence.payload);
  assert.equal(rejectedEvidence.json().review.decision, 'REJECTED');
  const firstDraftPage = await get(`${inventoryPostingDraftQueue}?sku=CAIXA&limit=1`, controller);
  assert.deepEqual(firstDraftPage.summary, { pending: '0', approved: '1', rejected: '1' });
  assert.equal(firstDraftPage.records[0].decision, 'REJECTED');
  assert.equal(firstDraftPage.nextCursor, secondEvidence.id);
  const nextDraftPage = await get(`${inventoryPostingDraftQueue}?sku=CAIXA&limit=1&cursor=${firstDraftPage.nextCursor}`, controller);
  assert.equal(nextDraftPage.records[0].id, postingEvidenceRecord.id);
  assert.equal(nextDraftPage.nextCursor, null);
  const emptyFirstTriagePage = await get(triagePath, controller);
  assert.deepEqual(emptyFirstTriagePage.records, []);
  assert.equal(emptyFirstTriagePage.nextCursor, secondEvidence.id);
  const emptyLastTriagePage = await get(`${triagePath}&cursor=${emptyFirstTriagePage.nextCursor}`, controller);
  assert.deepEqual(emptyLastTriagePage.records, []);
  assert.equal(emptyLastTriagePage.changeSummary.examined, 1);
  assert.equal(emptyLastTriagePage.nextCursor, null);
  const detailedDrafts = await get(`${inventoryPostingDraftQueue}?sku=CAIXA&validity=1&validityDetails=1`, controller);
  assert.deepEqual(detailedDrafts.records.map(row => row.changedFields), [[], []]);
  assert.deepEqual(detailedDrafts.changeSummary, { examined: 2, matched: 2, byField: [] });
  assert.equal((await get(`${inventoryPostingDraftQueue}?validity=1&changedField=sku`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_CHANGED_FIELD');
  assert.equal((await get(`${inventoryPostingDraftQueue}?validityDetails=1`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_VALIDITY_DETAILS');
  const approvedDraftPath = `${inventoryPostingDraftQueue}?decision=APPROVED&validity=1`;
  const approvedDrafts = await get(approvedDraftPath, controller);
  assert.deepEqual(approvedDrafts.summary, firstDraftPage.summary);
  assert.deepEqual(approvedDrafts.records[0].review, reviewedEvidence.review);
  assert.deepEqual(await get(`${approvedDraftPath}&download=1`, controller), approvedDrafts);
  await get(`${approvedDraftPath}&cursor=${secondEvidence.id}`, controller, 404);
  const latestDraftPath = `${inventoryPostingDraftQueue}?sku=CAIXA&period=${documentedPostingEvidence.period}&latest=1&validity=1`;
  const latestDraft = await get(latestDraftPath, controller);
  assert.deepEqual(latestDraft.summary, { pending: '0', approved: '0', rejected: '1' });
  assert.deepEqual(latestDraft.records.map(row => row.id), [secondEvidence.id]);
  assert.deepEqual(latestDraft.approvedDraftTotals, []);
  assert.equal(latestDraft.filters.period, documentedPostingEvidence.period);
  assert.equal(latestDraft.filters.latest, '1');
  assert.deepEqual(await get(`${latestDraftPath}&download=1`, controller), latestDraft);
  assert.deepEqual((await get(`${latestDraftPath}&decision=APPROVED`, controller)).records, []);
  await get(`${latestDraftPath}&cursor=${postingEvidenceRecord.id}`, controller, 404);
  assert.deepEqual((await get(`${inventoryPostingDraftQueue}?period=2000-01&latest=1`, controller)).records, []);
  assert.equal((await get(`${inventoryPostingDraftQueue}?period=2026-13`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_PERIOD');
  assert.equal((await get(`${inventoryPostingDraftQueue}?latest=0`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_LATEST');
  const historicalDraftPath = `${postingEvidenceRecordsPath}/comparison`;
  const draftComparisonQuery = `?from=${postingEvidenceRecord.id}&to=${secondEvidence.id}`;
  const draftComparison = await get(`${historicalDraftPath}${draftComparisonQuery}`, controller);
  assert.deepEqual(draftComparison, { schemaVersion: 1, countId: count.id, from: reviewedEvidence, to: rejectedEvidence.json(),
    changedFields: [], amountDeltaMinor: '0', accountChanges: [] });
  const draftComparisonDownload = await app.inject({
    url: `${historicalDraftPath}${draftComparisonQuery}&download=1`, headers: { cookie: controller },
  });
  assert.equal(draftComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-historica-minutas.json"');
  assert.equal(draftComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(draftComparisonDownload.json(), draftComparison);
  await get(`${historicalDraftPath}${draftComparisonQuery}`, remoteController, 404);
  await get(`${historicalDraftPath}${draftComparisonQuery}`, warehouse, 403);
  await get(`${historicalDraftPath}?from=${postingEvidenceRecord.id}&to=${postingEvidenceRecord.id}`, controller, 400);
  await get(`${historicalDraftPath}?from=${postingEvidenceRecord.id}&to=${randomUUID()}`, controller, 404);
  await get(`${historicalDraftPath}?from=${postingEvidenceRecord.id}&to=${historicalEvidenceId}`, controller, 409);
  const originalDraft = postingEvidenceRecord.report.postingDraft;
  const exactDelta = 9007199254740993n;
  const adjustedAmount = String(BigInt(originalDraft.amountMinor) + exactDelta);
  const amendedLines = originalDraft.lines.map(line => ({
    account: line.debitMinor === '0' ? 'AJUSTE-TESTE-NOVO' : line.account,
    debitMinor: line.debitMinor === '0' ? '0' : adjustedAmount,
    creditMinor: line.creditMinor === '0' ? '0' : adjustedAmount,
  }));
  async function insertComparableDraft(currency) {
    const evidenceId = randomUUID();
    await pool.query(`INSERT INTO erp_inventory_posting_evidence_record (id, count_id, report, reason, recorded_by)
      VALUES ($1, $2, $3, 'Retrato sintético de comparação', $4)`, [evidenceId, count.id, {
      ...postingEvidenceRecord.report, postingDraft: { ...originalDraft, currency, amountMinor: adjustedAmount, lines: amendedLines },
    }, postingEvidenceRecord.recordedBy]);
    return evidenceId;
  }
  const amendedDraftId = await insertComparableDraft(originalDraft.currency);
  const amendedDraft = await get(`${historicalDraftPath}?from=${postingEvidenceRecord.id}&to=${amendedDraftId}`, controller);
  assert.deepEqual(amendedDraft.changedFields, ['postingDraft']);
  assert.equal(amendedDraft.amountDeltaMinor, String(exactDelta));
  assert.equal(amendedDraft.accountChanges.length, 3);
  assert.ok(amendedDraft.accountChanges.some(row => row.debitDeltaMinor === String(exactDelta)));
  assert.ok(amendedDraft.accountChanges.some(row => row.from === null && row.creditDeltaMinor === adjustedAmount));
  assert.ok(amendedDraft.accountChanges.some(row => row.to === null && row.creditDeltaMinor === `-${originalDraft.amountMinor}`));
  const amendedVsCurrent = await get(`${postingEvidenceRecordsPath}/${amendedDraftId}/comparison`, controller);
  assert.equal(amendedVsCurrent.draftComparison.amountDeltaMinor, String(-exactDelta));
  assert.equal(amendedVsCurrent.draftComparison.accountChanges.length, 3);
  const foreignDraftId = await insertComparableDraft('USD');
  const foreignDraft = await get(`${historicalDraftPath}?from=${postingEvidenceRecord.id}&to=${foreignDraftId}`, controller);
  assert.equal(foreignDraft.amountDeltaMinor, null);
  assert.ok(foreignDraft.accountChanges.every(row => row.debitDeltaMinor === null && row.creditDeltaMinor === null));
  const amountDraftPath = `${inventoryPostingDraftQueue}?sku=CAIXA&period=${originalDraft.period}&amountSummary=1&limit=1`;
  const currencyDraftTotals = [
    { currency: originalDraft.currency, decision: 'APPROVED', draftCount: '1', amountMinor: originalDraft.amountMinor },
    { currency: originalDraft.currency, decision: 'PENDING', draftCount: '1', amountMinor: adjustedAmount },
    { currency: originalDraft.currency, decision: 'REJECTED', draftCount: '1', amountMinor: originalDraft.amountMinor },
    { currency: 'USD', decision: 'PENDING', draftCount: '1', amountMinor: adjustedAmount },
  ];
  const firstAmountDraftPage = await get(amountDraftPath, controller);
  assert.equal(firstAmountDraftPage.filters.amountSummary, '1');
  assert.deepEqual(firstAmountDraftPage.draftAmountTotals, currencyDraftTotals);
  assert.deepEqual((await get(`${amountDraftPath}&cursor=${firstAmountDraftPage.nextCursor}`, controller)).draftAmountTotals,
    currencyDraftTotals);
  assert.deepEqual((await get(`${amountDraftPath}&decision=PENDING&minPendingDays=3650`, controller)).draftAmountTotals, currencyDraftTotals);
  const draftCurrencyFilter = `${amountDraftPath}&currency=${originalDraft.currency}`;
  const domesticDrafts = await get(draftCurrencyFilter, controller);
  assert.deepEqual(domesticDrafts.draftAmountTotals, currencyDraftTotals.slice(0, -1));
  assert.deepEqual((await get(`${draftCurrencyFilter}&cursor=${domesticDrafts.nextCursor}`, controller)).draftAmountTotals,
    domesticDrafts.draftAmountTotals);
  const exactDraftPath = `${draftCurrencyFilter}&minAmountMinor=${adjustedAmount}&maxAmountMinor=${adjustedAmount}`;
  const exactDrafts = await get(exactDraftPath, controller);
  assert.deepEqual(exactDrafts.records.map(row => row.id), [amendedDraftId]);
  assert.deepEqual(exactDrafts.draftAmountTotals, [currencyDraftTotals[1]]);
  assert.equal(exactDrafts.filters.minAmountMinor, adjustedAmount);
  assert.equal(exactDrafts.filters.maxAmountMinor, adjustedAmount);
  assert.equal(exactDrafts.nextCursor, null);
  assert.deepEqual(await get(`${exactDraftPath}&download=1`, controller), exactDrafts);
  assert.deepEqual((await get(`${draftCurrencyFilter}&minAmountMinor=${BigInt(adjustedAmount) + 1n}`, controller)).records, []);
  assert.deepEqual((await get(`${exactDraftPath}&latest=1`, controller)).draftAmountTotals, []);
  assert.equal((await get(`${amountDraftPath}&minAmountMinor=1`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_AMOUNT_RANGE');
  const latestAmountDrafts = await get(`${amountDraftPath}&latest=1`, controller);
  assert.deepEqual(latestAmountDrafts.draftAmountTotals, [currencyDraftTotals.at(-1)]);
  assert.deepEqual(await get(`${amountDraftPath}&latest=1&download=1`, controller), latestAmountDrafts);
  assert.deepEqual((await get(amountDraftPath, remoteController)).draftAmountTotals, []);
  assert.equal((await get(`${inventoryPostingDraftQueue}?amountSummary=0`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_AMOUNT_SUMMARY');
  const pastDraftId = randomUUID();
  const pastDraftReport = { ...postingEvidenceRecord.report, postingDraft: { ...originalDraft, period: '2004-01' } };
  await pool.query(`INSERT INTO erp_inventory_posting_evidence_record (id, count_id, report, reason, recorded_by, recorded_at)
    VALUES ($1, $2, $3, 'Minuta para verificar o corte histórico', $4, '2004-01-01T00:00:00Z')`,
  [pastDraftId, count.id, pastDraftReport, postingEvidenceRecord.recordedBy]);
  await pool.query(`INSERT INTO erp_inventory_posting_evidence_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
    VALUES ($1, 'APPROVED', 'Parecer para verificar o corte histórico', 'horizonte-sp-accounting_manager', '2004-01-03T00:00:00Z')`, [pastDraftId]);
  const pastDraftPath = `${inventoryPostingDraftQueue}?period=2004-01&latest=1&asOf=2004-01-02`;
  const pastDraft = await get(`${pastDraftPath}&minPendingDays=1`, controller);
  assert.deepEqual(pastDraft.summary, { pending: '1', approved: '0', rejected: '0', pendingAtMinimumAge: '1' });
  assert.deepEqual(pastDraft.records.map(row => [row.id, row.decision, row.review, row.pendingDays]), [[pastDraftId, 'PENDING', null, 1]]);
  assert.deepEqual(await get(`${pastDraftPath}&minPendingDays=1&download=1`, controller), pastDraft);
  const afterPastReview = await get(pastDraftPath.replace('2004-01-02', '2004-01-03'), controller);
  assert.equal(afterPastReview.records[0].review.decision, 'APPROVED');
  assert.deepEqual(afterPastReview.summary, { pending: '0', approved: '1', rejected: '0' });
  const reviewDateQuery = '&reviewedFrom=2004-01-03&reviewedTo=2004-01-03';
  const reviewedDraftPath = `${pastDraftPath.replace('2004-01-02', '2004-01-03')}${reviewDateQuery}`;
  const reviewedInventoryDraft = await get(reviewedDraftPath, controller);
  assert.equal(reviewedInventoryDraft.filters.reviewedFrom, '2004-01-03');
  assert.equal(reviewedInventoryDraft.filters.reviewedTo, '2004-01-03');
  assert.deepEqual(reviewedInventoryDraft.records, afterPastReview.records);
  assert.deepEqual((await get(`${pastDraftPath}${reviewDateQuery}`, controller)).records, []);
  assert.deepEqual(await get(`${reviewedDraftPath}&download=1`, controller), reviewedInventoryDraft);
  const historicalAmountDrafts = await get(`${pastDraftPath}&amountSummary=1`, controller);
  assert.deepEqual(historicalAmountDrafts.draftAmountTotals, [{ currency: originalDraft.currency,
    decision: 'PENDING', draftCount: '1', amountMinor: originalDraft.amountMinor }]);
  assert.equal((await get(`${inventoryPostingDraftQueue}?asOf=2004-02-30`, controller, 400)).code,
    'INVALID_INVENTORY_POSTING_DRAFT_CUTOFF');
  assert.equal(await evidenceJournalTotal(), beforeEvidenceReview);
  await assert.rejects(pool.query('DELETE FROM erp_inventory_posting_evidence_review WHERE evidence_id = $1',
    [postingEvidenceRecord.id]), { code: 'P0001' });
  await assert.rejects(pool.query('DELETE FROM erp_inventory_posting_evidence_record WHERE id = $1', [postingEvidenceRecord.id]), { code: 'P0001' });
  const adjustmentStepQuery = new URLSearchParams({ countId: count.id, reviewStep: 'AWAIT_OFFICIAL_VALUATION', limit: '1' });
  const adjustmentStep = await get(`/api/stock/inventory-adjustments?${adjustmentStepQuery}`, controller);
  assert.deepEqual(adjustmentStep.adjustments.map(({ countId, reviewStep }) => [countId, reviewStep]), [[count.id, 'AWAIT_OFFICIAL_VALUATION']]);
  assert.deepEqual(adjustmentStep.workflow, [{ reviewStep: 'AWAIT_OFFICIAL_VALUATION', count: '1' }]);
  assert.deepEqual(await get(`/api/stock/inventory-adjustments/export?${adjustmentStepQuery}`, controller),
    { schemaVersion: 1, ...adjustmentStep });
  const valuationQueuePath = '/api/stock/inventory-adjustments/valuation-reconciliations';
  const valuationQueueQuery = '?sku=CAIXA&status=APPROVED&comparison=MATCHED&limit=1&direction=SHORTAGE&currency=brl&reference=declarada-01';
  await get(valuationQueuePath, warehouse, 403);
  const valuationQueue = await get(`${valuationQueuePath}${valuationQueueQuery}`, controller);
  assert.equal(valuationQueue.filters.reference, 'declarada-01');
  const createdDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(proposedReconciliation.json().reconciliation.createdAt));
  const queueByDate = await get(`${valuationQueuePath}${valuationQueueQuery}&createdFrom=${createdDay}&createdTo=${createdDay}&reviewAsOf=${createdDay}`, controller);
  assert.equal(queueByDate.filters.createdFrom, createdDay);
  assert.equal(queueByDate.filters.createdTo, createdDay);
  assert.equal(queueByDate.timeZone, 'America/Sao_Paulo');
  assert.equal(queueByDate.filters.reviewAsOf, createdDay);
  assert.deepEqual(queueByDate.pendingAging, { asOf: createdDay, timeZone: 'America/Sao_Paulo',
    days0To2: '0', days3To7: '0', days8OrMore: '0', createdAfter: '0' });
  assert.deepEqual(queueByDate.reconciliations, valuationQueue.reconciliations);
  const valuationReviewDay = localDay.format(new Date(valuationDecision.json().reconciliation.reviewedAt));
  const valuationReviewQuery = `${valuationQueueQuery}&reviewedFrom=${valuationReviewDay}&reviewedTo=${valuationReviewDay}`;
  const valuationByReview = await get(`${valuationQueuePath}${valuationReviewQuery}`, controller);
  assert.deepEqual(valuationByReview.reconciliations, valuationQueue.reconciliations);
  assert.equal(valuationByReview.filters.reviewedFrom, valuationReviewDay);
  assert.equal(valuationByReview.timeZone, 'America/Sao_Paulo');
  assert.deepEqual(await get(`${valuationQueuePath}/export${valuationReviewQuery}`, controller), { schemaVersion: 1, ...valuationByReview });
  const queueByBandQuery = `${valuationQueueQuery}&reviewAsOf=${createdDay}&reviewAgeBand=DAYS_0_TO_2`;
  const queueByBand = await get(`${valuationQueuePath}${queueByBandQuery}`, controller);
  assert.equal(queueByBand.filters.reviewAgeBand, 'DAYS_0_TO_2');
  assert.deepEqual(queueByBand.reconciliations, []);
  assert.deepEqual(await get(`${valuationQueuePath}/export${queueByBandQuery}`, controller), { schemaVersion: 1, ...queueByBand });
  assert.equal(valuationQueue.filters.direction, 'SHORTAGE');
  assert.equal(valuationQueue.filters.currency, 'BRL');
  assert.deepEqual(valuationQueue.reconciliations.map(row => [row.id, row.sku, row.status, row.mismatches]),
    [[valuationReconciliationId, 'CAIXA', 'APPROVED', []]]);
  const noValuationMismatches = { MOVEMENT: '0', CURRENCY: '0', QUANTITY: '0', AMOUNT: '0' };
  assert.deepEqual(valuationQueue.summary, { total: '1', matched: '1', mismatched: '0', byMismatch: noValuationMismatches,
    traceConfirmed: '1', traceUnconfirmed: '0' });
  assert.deepEqual(valuationQueue.totalsByCurrency, [{ currency: 'BRL', reconciliationCount: '1', basisCount: '1',
    shortageMinor: '2400', surplusMinor: '0' }]);
  assert.deepEqual(valuationQueue.varianceByCurrency, [{ currency: 'BRL', sameCurrencyCount: '1', differentCurrencyCount: '0',
    aboveDocumentedMinor: '0', belowDocumentedMinor: '0', netMinor: '0' }]);
  assert.equal(valuationQueue.reconciliations[0].amountVarianceMinor, '0');
  assert.deepEqual(valuationQueue.reconciliations[0].currentTrace, { status: 'TRACE_CONFIRMED', movementConfirmed: true });
  assert.deepEqual(valuationQueue.reconciliations[0].declared, valuationQueue.reconciliations[0].documented);
  assert.equal(typeof valuationQueue.reconciliations[0].documented.valueDeltaMinor, 'string');
  assert.deepEqual((await get(`${valuationQueuePath}?sku=CAIXA&comparison=MISMATCHED`, controller)).summary,
    { total: '1', matched: '0', mismatched: '1', byMismatch: { ...noValuationMismatches, AMOUNT: '1' },
      traceConfirmed: '1', traceUnconfirmed: '0' });
  assert.deepEqual((await get(`${valuationQueuePath}?sku=CAIXA&trace=UNCONFIRMED`, controller)).reconciliations, []);
  assert.equal((await get(`${valuationQueuePath}?sku=CAIXA&trace=CONFIRMED`, controller)).reconciliations[0].id, valuationReconciliationId);
  assert.deepEqual((await get(`${valuationQueuePath}?mismatch=AMOUNT`, controller)).reconciliations.map(row => row.id),
    [divergentValuationId]);
  assert.deepEqual((await get(`${valuationQueuePath}?sku=CAIXA&direction=SURPLUS`, controller)).reconciliations, []);
  assert.equal((await get(`${valuationQueuePath}?mismatch=UNKNOWN`, controller, 400)).code,
    'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_MISMATCH');
  const valuationQueueDownload = await app.inject({ url: `${valuationQueuePath}/export${valuationQueueQuery}`, headers: { cookie: controller } });
  assert.equal(valuationQueueDownload.statusCode, 200, valuationQueueDownload.payload);
  assert.equal(valuationQueueDownload.headers['content-disposition'], 'attachment; filename="fila-conferencias-valoracao.json"');
  assert.deepEqual(valuationQueueDownload.json(), { schemaVersion: 1, ...valuationQueue });
  const valuationDossierPath = `${valuationReconciliationPath}/${valuationReconciliationId}/export`;
  await get(valuationDossierPath, warehouse, 403);
  const valuationDossierFile = await app.inject({ url: valuationDossierPath, headers: { cookie: controller } });
  assert.equal(valuationDossierFile.statusCode, 200, valuationDossierFile.payload);
  assert.equal(valuationDossierFile.headers['content-disposition'], 'attachment; filename="dossie-conferencia-valoracao.json"');
  assert.equal(valuationDossierFile.json().reconciliation.id, valuationReconciliationId);
  assert.equal(valuationDossierFile.json().valuationBasis.id, basisId);
  assert.equal(valuationDossierFile.json().currentTrace.movementConfirmed, true);
  assert.equal(valuationDossierFile.json().postingReadiness.status, 'BLOCKED');
  assert.equal(valuationDossierFile.json().comparison.length, 4);
  assert.ok(valuationDossierFile.json().comparison.every(row => row.matches));
  const mappingPath = '/api/maintenance/part-account-mappings';
  await get(mappingPath, warehouse, 403);
  const proposedMapping = await post(localAccountingManager, mappingPath, { currency: 'BRL', debitAccount: 'MAINTENANCE_EXPENSE',
    creditAccount: 'INVENTORY', reason: 'Classificação contábil interna de consumo de manutenção' });
  assert.equal(proposedMapping.statusCode, 201, proposedMapping.payload);
  const mappingId = proposedMapping.json().mapping.id;
  const confirmedMapping = await post(controller, `${mappingPath}/${mappingId}/review`, { decision: 'approve', reason: 'Contas vigentes conferidas' });
  assert.equal(confirmedMapping.statusCode, 200, confirmedMapping.payload);
  const approvedPartMappings = await get(`${mappingPath}?status=APPROVED`, controller);
  assert.ok(approvedPartMappings.mappings.some(row => row.id === mappingId));
  assert.ok(approvedPartMappings.mappings.every(row => row.status === 'APPROVED'));
  const partMappingExport = `${mappingPath}/export?status=APPROVED`;
  await get(partMappingExport, requester, 403);
  const partMappingFile = await app.inject({ url: partMappingExport, headers: { cookie: controller } });
  assert.equal(partMappingFile.statusCode, 200, partMappingFile.payload);
  assert.equal(partMappingFile.headers['content-disposition'], 'attachment; filename="contas-pecas-manutencao.json"');
  assert.equal(partMappingFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(partMappingFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedPartMappings });
  const mappingPageQuery = 'status=APPROVED&currency=BRL&limit=1';
  const mappingPage = await get(`${mappingPath}?${mappingPageQuery}`, controller);
  assert.equal(mappingPage.mappings.length, 1);
  assert.equal(mappingPage.mappings[0].currency, 'BRL');
  assert.ok(BigInt(mappingPage.filteredCount) >= 1n);
  const mappingPageFile = await get(`${mappingPath}/export?${mappingPageQuery}`, controller);
  assert.equal(mappingPageFile.filters.currency, 'BRL');
  assert.deepEqual(mappingPageFile.mappings, mappingPage.mappings);
  assert.ok(!(await get(`${mappingPath}?status=PENDING`, localAccountingManager)).mappings.some(row => row.id === mappingId));
  assert.equal((await get(`${mappingPath}?status=INVALID`, controller, 400)).code, 'MAINTENANCE_PART_MAPPING_INVALID_STATUS');
  await get(`${mappingPath}?status=APPROVED`, warehouse, 403);
  const mappedPosting = (await get(postingPreviewPath, controller)).rows.find(row => row.sku === 'CAIXA');
  assert.equal(mappedPosting.status, 'MAPPED');
  assert.deepEqual(mappedPosting.candidateLines.map(({ side, account }) => [side, account]),
    [['DEBIT', 'MAINTENANCE_EXPENSE'], ['CREDIT', 'INVENTORY']]);
  const partPostingDraftPath = `${workOrder}/part-posting-drafts`;
  const maintenanceLedgerCount = async () => (await pool.query(
    "SELECT count(*)::text AS count FROM erp_ledger_entry WHERE company_id = 'horizonte' AND branch_id = 'horizonte-sp'",
  )).rows[0].count;
  const ledgerBeforeMaintenanceDraft = await maintenanceLedgerCount();
  await get(partPostingDraftPath, requester, 403);
  const draftPartPosting = await post(maintenancePlanner, partPostingDraftPath, { sku: 'CAIXA', reason: 'Preparar conferência da partida de manutenção' });
  assert.equal(draftPartPosting.statusCode, 201, draftPartPosting.payload);
  const draftPartPostingId = draftPartPosting.json().draft.id;
  assert.equal(draftPartPosting.json().draft.snapshot.accountingPeriod.period, date);
  assert.equal(draftPartPosting.json().draft.snapshot.row.netQuantity, '1');
  assert.deepEqual(draftPartPosting.json().draft.snapshot.row.candidateLines, mappedPosting.candidateLines);
  const postingDraftQueue = await get('/api/maintenance/part-posting-drafts', controller);
  assert.ok(postingDraftQueue.drafts.some(row => row.id === draftPartPostingId && row.status === 'PENDING'));
  const postingDraftHistory = await get(partPostingDraftPath, maintenancePlanner);
  assert.equal(postingDraftHistory.drafts.find(row => row.id === draftPartPostingId).current, true);
  const selectedPartPostingPath = `${partPostingDraftPath}?draftId=${draftPartPostingId}`;
  const maintenanceReadinessExportPath = `${partPostingDraftPath}/posting-readiness/export?draftId=${draftPartPostingId}`;
  const { selectedDraft: validPartPosting } = await get(selectedPartPostingPath, controller);
  assert.equal(validPartPosting.id, draftPartPostingId);
  assert.equal(validPartPosting.current, true);
  await get(maintenanceReadinessExportPath, controller, 409);
  const confirmedPartPosting = await post(controller, `${partPostingDraftPath}/${draftPartPostingId}/review`, {
    decision: 'approve', reason: 'Competência, contas e valor conferidos de forma independente',
  });
  assert.equal(confirmedPartPosting.statusCode, 200, confirmedPartPosting.payload);
  assert.equal(confirmedPartPosting.json().draft.status, 'APPROVED');
  const postingDraftQueuePath = '/api/maintenance/part-posting-drafts';
  const approvedPostingDrafts = await get(`${postingDraftQueuePath}?status=APPROVED`, controller);
  assert.ok(approvedPostingDrafts.drafts.some(row => row.id === draftPartPostingId));
  assert.ok(approvedPostingDrafts.drafts.every(row => row.status === 'APPROVED'));
  assert.ok(!(await get(postingDraftQueuePath, controller)).drafts.some(row => row.id === draftPartPostingId));
  assert.equal((await get(`${postingDraftQueuePath}?status=INVALID`, controller, 400)).code, 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_STATUS');
  await get(`${postingDraftQueuePath}?status=APPROVED`, maintenancePlanner, 403);
  const postingQueueExport = `${postingDraftQueuePath}/export?status=APPROVED`;
  await get(postingQueueExport, maintenancePlanner, 403);
  const postingQueueFile = await app.inject({ url: postingQueueExport, headers: { cookie: controller } });
  assert.equal(postingQueueFile.statusCode, 200, postingQueueFile.payload);
  assert.equal(postingQueueFile.headers['content-disposition'], 'attachment; filename="fila-propostas-partidas-pecas.json"');
  assert.equal(postingQueueFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(postingQueueFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedPostingDrafts });
  const postingQueueDraft = confirmedPartPosting.json().draft;
  const postingQueueFilters = { status: 'APPROVED', orderId: postingQueueDraft.orderId, sku: postingQueueDraft.sku,
    period: postingQueueDraft.snapshot.accountingPeriod.date.slice(0, 7) };
  const postingQueueQuery = new URLSearchParams(postingQueueFilters);
  const filteredPostingQueue = await get(`${postingDraftQueuePath}?${postingQueueQuery}`, controller);
  assert.deepEqual(filteredPostingQueue.drafts.map(row => row.id), [draftPartPostingId]);
  assert.deepEqual(await get(`${postingDraftQueuePath}/export?${postingQueueQuery}`, controller), {
    schemaVersion: 1, filters: postingQueueFilters, ...filteredPostingQueue,
  });
  const laterPostingDrafts = await get(`${postingDraftQueuePath}?${postingQueueQuery}&limit=1&cursor=${draftPartPostingId}`, controller);
  assert.deepEqual(laterPostingDrafts, { drafts: [], filteredCount: '1', nextCursor: null, truncated: false });
  const { selectedDraft: approvedPartPosting, currentEvidence: approvedPartEvidence, postingReadiness: approvedReadiness } =
    await get(selectedPartPostingPath, controller);
  assert.equal(approvedReadiness.status, 'BLOCKED');
  assert.equal(approvedReadiness.costSource.inventoryValuationId, null);
  assert.deepEqual(approvedReadiness.blockers, ['NO_INVENTORY_VALUATION_LINK']);
  const maintenanceReadinessDownload = await app.inject({ url: maintenanceReadinessExportPath, headers: { cookie: controller } });
  assert.equal(maintenanceReadinessDownload.statusCode, 200, maintenanceReadinessDownload.payload);
  assert.equal(maintenanceReadinessDownload.headers['content-disposition'], 'attachment; filename="prontidao-contabil-pecas.json"');
  assert.equal(maintenanceReadinessDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(maintenanceReadinessDownload.json(), {
    schemaVersion: 1, selectedDraft: approvedPartPosting, currentEvidence: approvedPartEvidence, postingReadiness: approvedReadiness,
  });
  const valuationComparisonPath = `${partPostingDraftPath}/${draftPartPostingId}/valuation-comparison`;
  const { row: approvedPartRow, accountingPeriod: approvedPartPeriod } = approvedPartPosting.snapshot;
  const valuation = {
    companyId: 'horizonte', branchId: 'horizonte-sp', orderId: approvedPartPosting.orderId, sku: 'CAIXA', currency: 'BRL',
    period: approvedPartPeriod.period, netQuantity: approvedPartRow.netQuantity, costMinor: approvedPartRow.basis.costMinor,
    basisEvidenceReference: approvedPartRow.basis.evidenceReference, valuationReference: 'CENARIO-VALORACAO-01', validFrom: approvedPartPeriod.date,
  };
  assert.equal((await post(requester, valuationComparisonPath, { valuation })).statusCode, 403);
  const valuationComparison = await post(controller, valuationComparisonPath, { valuation });
  assert.equal(valuationComparison.statusCode, 200, valuationComparison.payload);
  assert.equal(valuationComparison.headers['cache-control'], 'private, no-store');
  assert.equal(valuationComparison.json().status, 'MATCHED');
  assert.deepEqual(valuationComparison.json().postingReadiness, approvedReadiness);
  const divergentValuation = await post(controller, valuationComparisonPath, { valuation: { ...valuation, costMinor: '0' } });
  assert.equal(divergentValuation.statusCode, 200, divergentValuation.payload);
  assert.deepEqual(divergentValuation.json().differences, ['costMinor']);
  const declaredMaintenanceValuationPath = `${partPostingDraftPath}/${draftPartPostingId}/valuation-declarations`;
  await get(declaredMaintenanceValuationPath, requester, 403);
  const declaredMaintenanceValuationResult = await post(maintenancePlanner, declaredMaintenanceValuationPath, {
    ...valuation, valuationReference: 'DOCUMENTO-VALORACAO-01', reason: 'Registro da referência de almoxarifado',
  });
  assert.equal(declaredMaintenanceValuationResult.statusCode, 201, declaredMaintenanceValuationResult.payload);
  const declaredMaintenanceValuation = declaredMaintenanceValuationResult.json().declaration;
  assert.equal(declaredMaintenanceValuation.status, 'PENDING');
  const reviewedMaintenanceValuationResult = await post(controller, `${declaredMaintenanceValuationPath}/${declaredMaintenanceValuation.id}/review`,
    { decision: 'approve', reason: 'Conferência documental independente' });
  assert.equal(reviewedMaintenanceValuationResult.statusCode, 200, reviewedMaintenanceValuationResult.payload);
  const declaredMaintenanceReport = await get(declaredMaintenanceValuationPath, controller);
  assert.deepEqual(declaredMaintenanceReport.declarations, [reviewedMaintenanceValuationResult.json().declaration]);
  assert.equal(declaredMaintenanceReport.declarations[0].status, 'APPROVED');
  const declaredPostingQueueQuery = `${postingQueueQuery}&valuationStatus=APPROVED&limit=1`;
  const declaredPostingQueue = await get(`${postingDraftQueuePath}?${declaredPostingQueueQuery}`, controller);
  assert.equal(declaredPostingQueue.filteredCount, '1');
  assert.deepEqual(declaredPostingQueue.drafts.map(row => [row.id, row.valuationStatus]), [[draftPartPostingId, 'APPROVED']]);
  assert.deepEqual(await get(`${postingDraftQueuePath}/export?${declaredPostingQueueQuery}`, controller), {
    schemaVersion: 1, filters: { ...postingQueueFilters, valuationStatus: 'APPROVED', limit: 1 }, ...declaredPostingQueue,
  });
  assert.deepEqual(declaredMaintenanceReport.postingReadiness, approvedReadiness);
  assert.deepEqual(await get(`${declaredMaintenanceValuationPath}/export`, maintenancePlanner), declaredMaintenanceReport);
  assert.equal(await maintenanceLedgerCount(), ledgerBeforeMaintenanceDraft);
  const maintenanceHistory = await app.inject({ url: workOrder, headers: { cookie: maintenancePlanner } });
  assert.equal(maintenanceHistory.statusCode, 200, maintenanceHistory.payload);
  assert.equal(maintenanceHistory.json().order.status, 'COMPLETED');
  assert.equal(maintenanceHistory.json().order.history.length, 3);
  const parts = await app.inject({ url: partsUrl, headers: { cookie: maintenancePlanner } });
  assert.equal(parts.statusCode, 200, parts.payload);
  assert.equal(parts.json().parts.find(part => part.id === sparePart.json().part.id).status, 'RELEASED');
  assert.deepEqual(await stock(), { sku: 'CAIXA', onHand: 99, reserved: 0 });

  const [projectManager, projectMember, crmAgent, crmManager] = await Promise.all(
    ['project_manager', 'project_member', 'crm_agent', 'crm_manager'].map(role => login(`horizonte-sp-${role}`)),
  );
  const projectRes = await post(projectManager, '/api/projects', { name: 'Implantação piloto', budgetMinor: 50000, dueDate: '2026-12-30' });
  assert.equal(projectRes.statusCode, 201, projectRes.payload);
  const projectUrl = `/api/projects/${projectRes.json().project.id}`;
  const milestone = await post(projectManager, `${projectUrl}/milestones`, { name: 'Aceite', dueDate: '2026-12-29' });
  assert.equal(milestone.statusCode, 201, milestone.payload);
  const time = await post(projectMember, `${projectUrl}/time`, { milestoneId: milestone.json().milestone.id,
    workDate: '2026-12-18', minutes: 95, description: 'Revisão de vendas' });
  assert.equal(time.statusCode, 201, time.payload);
  const approvedTime = await post(projectManager, `${projectUrl}/time/${time.json().entry.id}/actions/approve`, { reason: 'Atividade conferida' });
  assert.equal(approvedTime.statusCode, 200, approvedTime.payload);
  const projectList = await app.inject({ url: '/api/projects', headers: { cookie: projectMember } });
  assert.equal(projectList.json().projects[0].approvedMinutes, '95');
  const projectId = projectRes.json().project.id;
  const projectByName = await get(`/api/projects?${new URLSearchParams({ q: 'IMPLANTAÇÃO' })}`, projectMember);
  assert.deepEqual(projectByName.projects.map(row => row.id), [projectId]);
  const portfolioExportPath = `/api/projects/export?${new URLSearchParams({ q: 'IMPLANTAÇÃO' })}`;
  await get(portfolioExportPath, requester, 403);
  const portfolioFile = await app.inject({ url: portfolioExportPath, headers: { cookie: projectMember } });
  assert.equal(portfolioFile.statusCode, 200, portfolioFile.payload);
  assert.equal(portfolioFile.headers['content-disposition'], 'attachment; filename="carteira-projetos.json"');
  assert.equal(portfolioFile.headers['cache-control'], 'private, no-store');
  const portfolio = projectByName.projects.map(({ id, name, budgetMinor, currency, dueDate, approvedMinutes }) =>
    ({ id, name, budgetMinor, currency, dueDate, approvedMinutes }));
  assert.deepEqual(portfolioFile.json(), { schemaVersion: 1, filters: { q: 'IMPLANTAÇÃO' }, projects: portfolio, truncated: false });
  assert.deepEqual(await get(`/api/projects?q=${projectId}`, projectMember), projectByName);
  assert.deepEqual(await get('/api/projects?q=nao-ha-esse-projeto', projectMember), { projects: [] });
  await get(`/api/projects?q=${projectId}`, requester, 403);
  const laborCostPath = `${projectUrl}/labor-costs`;
  const requestedCost = await post(projectManager, laborCostPath, { period: '2026-12', hourlyRateMinor: '6000', reason: 'Tarifa interna da implantação' });
  assert.equal(requestedCost.statusCode, 201, requestedCost.payload);
  assert.equal(requestedCost.json().cost.approvedMinutes, '95');
  assert.equal(requestedCost.json().cost.costMinor, '9500');
  const reviewedProjectCost = await post(controller, `${laborCostPath}/${requestedCost.json().cost.id}/review`, {
    decision: 'approve', reason: 'Minutos aprovados e tarifa conferidos',
  });
  assert.equal(reviewedProjectCost.statusCode, 200, reviewedProjectCost.payload);
  assert.equal((await get(laborCostPath, controller)).costs[0].status, 'APPROVED');
  const approvedLaborCosts = await get(`${laborCostPath}?status=APPROVED`, projectManager);
  assert.ok(approvedLaborCosts.costs.some(row => row.id === requestedCost.json().cost.id));
  assert.ok(approvedLaborCosts.costs.every(row => row.status === 'APPROVED'));
  const laborCostExportPath = `${laborCostPath}/export?status=APPROVED`;
  await get(laborCostExportPath, projectMember, 403);
  const laborCostDownload = await app.inject({ url: laborCostExportPath, headers: { cookie: projectManager } });
  assert.equal(laborCostDownload.statusCode, 200, laborCostDownload.payload);
  assert.equal(laborCostDownload.headers['content-disposition'], 'attachment; filename="apuracoes-mao-de-obra-projeto.json"');
  assert.equal(laborCostDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(laborCostDownload.json(), { schemaVersion: 1, projectId: projectRes.json().project.id,
    filters: { status: 'APPROVED' }, ...approvedLaborCosts,
  });
  assert.deepEqual((await get(`${laborCostPath}?status=PENDING`, controller)).costs, []);
  assert.equal((await get(`${laborCostPath}?status=INVALID`, controller, 400)).code, 'PROJECT_LABOR_COST_INVALID_STATUS');
  await get(`${laborCostPath}?status=APPROVED`, projectMember, 403);
  const laborCostsInPeriod = await get(`${laborCostPath}?status=APPROVED&period=2026-12`, projectManager);
  assert.deepEqual(laborCostsInPeriod.costs, approvedLaborCosts.costs);
  assert.deepEqual((await get(`${laborCostPath}?status=APPROVED&period=2026-11`, projectManager)).costs, []);
  assert.deepEqual(await get(`${laborCostExportPath}&period=2026-12`, projectManager),
    { ...(await get(laborCostExportPath, projectManager)), filters: { status: 'APPROVED', period: '2026-12' } });
  assert.equal((await get(`${laborCostPath}?period=2026-13`, controller, 400)).code, 'PROJECT_LABOR_COST_INVALID_PERIOD');
  const laborCostRangeQuery = 'status=APPROVED&periodFrom=2026-11&periodTo=2026-12';
  const laborCostRange = await get(`${laborCostPath}?${laborCostRangeQuery}`, controller);
  assert.deepEqual(laborCostRange.costs, approvedLaborCosts.costs);
  assert.deepEqual(laborCostRange.summary, [{ currency: requestedCost.json().cost.currency, status: 'APPROVED', count: '1',
    approvedMinutes: '95', costMinor: '9500' }]);
  assert.deepEqual(await get(`${laborCostPath}/export?${laborCostRangeQuery}`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id,
    filters: { status: 'APPROVED', periodFrom: '2026-11', periodTo: '2026-12' }, ...laborCostRange,
  });
  const afterApprovedCost = `status=APPROVED&period=2026-12&cursor=${requestedCost.json().cost.id}`;
  assert.deepEqual(await get(`${laborCostPath}?${afterApprovedCost}`, controller), { costs: [], truncated: false, nextCursor: null });
  assert.deepEqual((await get(`${laborCostPath}/export?${afterApprovedCost}`, controller)).filters,
    { status: 'APPROVED', period: '2026-12', cursor: requestedCost.json().cost.id });
  assert.equal((await get(`${laborCostPath}/export?cursor=invalid`, controller, 400)).code, 'PROJECT_LABOR_COST_INVALID_CURSOR');
  const indirectCostPath = `${projectUrl}/indirect-costs`;
  const indirectCost = await post(projectManager, indirectCostPath, { period: '2026-12', currency: 'BRL', amountMinor: '9007199254740993',
    evidenceReference: 'DOC-INDIRETO-01', reason: 'Rateio documentado da infraestrutura' });
  assert.equal(indirectCost.statusCode, 201, indirectCost.payload);
  assert.equal(indirectCost.json().cost.status, 'PENDING');
  const indirectPreviewPath = `${indirectCostPath}/${indirectCost.json().cost.id}/posting-preview`;
  const indirectPostingAccounts = { debitAccount: 'PURCHASE_PRICE_VARIANCE', creditAccount: 'ACCOUNTS_PAYABLE' };
  const managerIndirectPreview = await post(projectManager, indirectPreviewPath, indirectPostingAccounts);
  assert.equal(managerIndirectPreview.statusCode, 403, managerIndirectPreview.payload);
  const pendingIndirectPreview = await post(controller, indirectPreviewPath, indirectPostingAccounts);
  assert.equal(pendingIndirectPreview.statusCode, 409, pendingIndirectPreview.payload);
  assert.equal(pendingIndirectPreview.json().code, 'PROJECT_INDIRECT_COST_NOT_APPROVED');
  assert.deepEqual((await get(indirectCostPath, controller)).approvedTotals, []);
  assert.deepEqual((await get(`${indirectCostPath}?period=2026-12&status=PENDING`, controller)).costs.map(row => row.id), [indirectCost.json().cost.id]);
  const approvedIndirectCost = await post(controller, `${indirectCostPath}/${indirectCost.json().cost.id}/review`, {
    decision: 'approve', reason: 'Composição e documento conferidos',
  });
  assert.equal(approvedIndirectCost.statusCode, 200, approvedIndirectCost.payload);
  assert.deepEqual((await get(`${indirectCostPath}?period=2026-12`, controller)).approvedTotals,
    [{ currency: 'BRL', amountMinor: '9007199254740993' }]);
  const pendingIndirectCosts = await get(`${indirectCostPath}?period=2026-12&status=PENDING`, controller);
  assert.deepEqual(pendingIndirectCosts.costs, []);
  assert.deepEqual(pendingIndirectCosts.approvedTotals, [{ currency: 'BRL', amountMinor: '9007199254740993' }]);
  await get(`${indirectCostPath}?status=INVALID`, controller, 400);
  const indirectCostExportPath = `${indirectCostPath}/export?period=2026-12&status=PENDING`;
  await get(indirectCostExportPath, requester, 403);
  const indirectCostDownload = await app.inject({ url: indirectCostExportPath, headers: { cookie: controller } });
  assert.equal(indirectCostDownload.statusCode, 200, indirectCostDownload.payload);
  assert.equal(indirectCostDownload.headers['content-disposition'], 'attachment; filename="custos-indiretos-projeto.json"');
  assert.equal(indirectCostDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(indirectCostDownload.json(), { schemaVersion: 1, projectId: projectRes.json().project.id, ...pendingIndirectCosts,
    filters: { period: '2026-12', status: 'PENDING', limit: 100 } });
  const indirectRangeQuery = 'period=2026-11&toPeriod=2027-01&status=APPROVED';
  const indirectCostRange = await get(`${indirectCostPath}?${indirectRangeQuery}`, controller);
  assert.deepEqual(indirectCostRange.costs.map(row => row.id), [indirectCost.json().cost.id]);
  assert.deepEqual(indirectCostRange.approvedTotals, pendingIndirectCosts.approvedTotals);
  const indirectCostPageQuery = `${indirectRangeQuery}&limit=1`;
  const indirectCostPage = await get(`${indirectCostPath}?${indirectCostPageQuery}`, controller);
  assert.deepEqual(indirectCostPage, { ...indirectCostRange, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${indirectCostPath}/export?${indirectCostPageQuery}`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id, ...indirectCostPage,
    filters: { period: '2026-11', toPeriod: '2027-01', status: 'APPROVED', limit: 1 },
  });
  assert.deepEqual(await get(`${indirectCostPath}/export?${indirectRangeQuery}`, controller),
    { schemaVersion: 1, projectId: projectRes.json().project.id, ...indirectCostRange,
      filters: { period: '2026-11', toPeriod: '2027-01', status: 'APPROVED', limit: 100 } });
  assert.equal((await get(`${indirectCostPath}?period=2027-01&toPeriod=2026-12`, controller, 400)).code, 'PROJECT_INDIRECT_COST_INVALID_PERIOD');
  const projectContractPath = `${projectUrl}/contract`;
  const customerResponse = await post(masterData, '/api/catalog/partners', {
    name: 'Cliente de teste para CRM', taxCountry: 'PT', taxId: '500000050', kind: 'customer',
  });
  assert.equal(customerResponse.statusCode, 201, customerResponse.payload);
  const customerId = customerResponse.json().partner.id;
  assert.deepEqual((await get('/api/catalog/customers?search=CRM', projectManager)).customers,
    [{ id: customerId, name: 'Cliente de teste para CRM' }]);
  const createdProjectContract = await post(projectManager, projectContractPath, {
    reference: 'ACORDO-PILOTO-01', agreedMinor: '20000', reason: 'Valor do contrato de implantação',
  });
  assert.equal(createdProjectContract.statusCode, 201, createdProjectContract.payload);
  assert.equal(createdProjectContract.json().contract.customer, null);
  const linkCustomerPath = `${projectContractPath}/customer`;
  const linkCustomerInput = { customerId, reason: 'Tomador confirmado para o contrato interno' };
  assert.equal((await post(controller, linkCustomerPath, linkCustomerInput)).statusCode, 403);
  const linkedProjectCustomer = await post(projectManager, linkCustomerPath, linkCustomerInput);
  assert.equal(linkedProjectCustomer.statusCode, 200, linkedProjectCustomer.payload);
  assert.equal(linkedProjectCustomer.json().contract.customer.id, customerId);
  assert.equal(linkedProjectCustomer.json().contract.customerAmendment.reason, linkCustomerInput.reason);
  assert.equal((await post(projectManager, linkCustomerPath, linkCustomerInput)).statusCode, 409);
  const projectMeasurementPath = `${projectContractPath}/measurements`;
  const requestedMeasurement = await post(projectManager, projectMeasurementPath, {
    milestoneId: milestone.json().milestone.id, reference: 'MED-PILOTO-01', measuredOn: '2026-12-20', amountMinor: '12500',
    evidenceReference: 'ACEITE-PARCIAL-01', reason: 'Entrega parcial conferida',
  });
  assert.equal(requestedMeasurement.statusCode, 201, requestedMeasurement.payload);
  const measuredDelivery = await post(controller, `${projectMeasurementPath}/${requestedMeasurement.json().measurement.id}/review`, {
    decision: 'approve', reason: 'Marco e evidência verificados',
  });
  assert.equal(measuredDelivery.statusCode, 200, measuredDelivery.payload);
  const projectContractRegistry = await get(projectContractPath, controller);
  const contractExportPath = `${projectContractPath}/export`;
  await get(contractExportPath, projectMember, 403);
  const contractDownload = await app.inject({ url: contractExportPath, headers: { cookie: controller } });
  assert.equal(contractDownload.statusCode, 200, contractDownload.payload);
  assert.equal(contractDownload.headers['content-disposition'], 'attachment; filename="contrato-e-medicoes-projeto.json"');
  assert.equal(contractDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(contractDownload.json(), { schemaVersion: 1, projectId: projectRes.json().project.id, ...projectContractRegistry });
  assert.equal(projectContractRegistry.contract.approvedMinor, '12500');
  assert.equal(projectContractRegistry.contract.availableMinor, '7500');
  const approvedContractQuery = '?status=APPROVED&limit=1';
  const approvedContract = await get(`${projectContractPath}${approvedContractQuery}`, controller);
  assert.equal(approvedContract.total, '1');
  assert.equal(approvedContract.measurements[0].status, 'APPROVED');
  assert.equal(approvedContract.contract.availableMinor, '7500');
  assert.deepEqual(await get(`${contractExportPath}${approvedContractQuery}`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED', limit: 1 }, ...approvedContract,
  });
  const contractCutoff = measuredDelivery.json().measurement.reviewedAt.slice(0, 10);
  const historicalContractQuery = `${approvedContractQuery}&asOf=${contractCutoff}`;
  assert.deepEqual(await get(`${projectContractPath}${historicalContractQuery}`, controller), { ...approvedContract, asOf: contractCutoff });
  assert.deepEqual(await get(`${contractExportPath}${historicalContractQuery}`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED', limit: 1, asOf: contractCutoff },
    ...approvedContract, asOf: contractCutoff,
  });
  const prematureContract = await get(`${projectContractPath}?asOf=2000-01-01`, controller);
  assert.equal(prematureContract.contract, null);
  assert.equal(prematureContract.total, '0');
  const individualMeasurementPath = `${projectMeasurementPath}/${requestedMeasurement.json().measurement.id}/export`;
  const measurementDownload = await app.inject({ url: individualMeasurementPath, headers: { cookie: controller } });
  assert.equal(measurementDownload.statusCode, 200, measurementDownload.payload);
  assert.equal(measurementDownload.headers['content-disposition'], 'attachment; filename="dossie-medicao-projeto.json"');
  assert.equal(measurementDownload.headers['cache-control'], 'private, no-store');
  assert.equal(measurementDownload.json().measurement.evidenceReference, 'ACEITE-PARCIAL-01');
  assert.equal(measurementDownload.json().measurement.reviewReason, 'Marco e evidência verificados');
  assert.equal(measurementDownload.json().milestone.id, milestone.json().milestone.id);
  assert.equal(measurementDownload.json().contract.id, projectContractRegistry.contract.id);
  assert.deepEqual(measurementDownload.json().billings, []);
  await get(individualMeasurementPath, projectMember, 403);
  await get(`${projectMeasurementPath}/${randomUUID()}/export`, controller, 404);
  const projectBillingPath = `${projectUrl}/billing`;
  const billingMeasurementId = requestedMeasurement.json().measurement.id;
  const projectDeadlinesPath = '/api/projects/milestone-deadlines?days=90';
  await get(projectDeadlinesPath, projectMember, 403);
  const portfolioDeadlines = await get(projectDeadlinesPath, controller);
  const portfolioDeadline = portfolioDeadlines.milestones.find(row => row.id === milestone.json().milestone.id);
  assert.equal(portfolioDeadline.dueOn, '2026-12-29');
  assert.equal(String(portfolioDeadline.measurementCounts.approved), '1');
  assert.equal(portfolioDeadline.acceptanceStatus, 'OPEN');
  const projectDeadlineSummary = report => report.projectSummary.find(row => row.projectId === projectRes.json().project.id);
  assert.equal(projectDeadlineSummary(portfolioDeadlines).open, '1');
  const milestoneAcceptancePath = `${projectUrl}/milestones/${milestone.json().milestone.id}/acceptances`;
  await get(milestoneAcceptancePath, projectMember, 403);
  const availableAcceptance = await get(milestoneAcceptancePath, projectManager);
  assert.ok(availableAcceptance.eligibleMeasurements.some(row => row.id === billingMeasurementId));
  const requestedAcceptance = await post(projectManager, milestoneAcceptancePath, { measurementId: billingMeasurementId,
    evidenceReference: 'ACEITE-FORMAL-01', reason: 'Solicitar aceite formal da entrega documentada' });
  assert.equal(requestedAcceptance.statusCode, 201, requestedAcceptance.payload);
  const awaitingPortfolio = await get(`${projectDeadlinesPath}&acceptance=PENDING`, controller);
  assert.equal(projectDeadlineSummary(awaitingPortfolio).awaitingAcceptance, '1');
  assert.equal(projectDeadlineSummary(awaitingPortfolio).accepted, '0');
  const acceptanceId = requestedAcceptance.json().acceptance.id;
  const approvalPath = `${milestoneAcceptancePath}/${acceptanceId}/review`;
  const approveMilestone = { decision: 'approve', reason: 'Entrega e evidência verificadas pelo revisor' };
  assert.equal((await post(projectManager, approvalPath, approveMilestone)).statusCode, 403);
  const approvedAcceptance = await post(controller, approvalPath, approveMilestone);
  assert.equal(approvedAcceptance.statusCode, 200, approvedAcceptance.payload);
  const milestoneAcceptanceDossierPath = `${milestoneAcceptancePath}/${acceptanceId}/export`;
  const milestoneAcceptanceDossierFile = await app.inject({ url: milestoneAcceptanceDossierPath, headers: { cookie: projectManager } });
  assert.equal(milestoneAcceptanceDossierFile.statusCode, 200, milestoneAcceptanceDossierFile.payload);
  assert.equal(milestoneAcceptanceDossierFile.headers['content-disposition'], 'attachment; filename="dossie-aceite-marco.json"');
  assert.equal(milestoneAcceptanceDossierFile.headers['cache-control'], 'private, no-store');
  const milestoneAcceptanceDossier = milestoneAcceptanceDossierFile.json();
  assert.equal(milestoneAcceptanceDossier.schemaVersion, 1);
  assert.deepEqual(milestoneAcceptanceDossier.acceptance, approvedAcceptance.json().acceptance);
  assert.equal(milestoneAcceptanceDossier.milestone.id, milestone.json().milestone.id);
  assert.equal(milestoneAcceptanceDossier.measurement.id, billingMeasurementId);
  assert.equal(milestoneAcceptanceDossier.measurement.amountMinor, requestedMeasurement.json().measurement.amountMinor);
  await get(milestoneAcceptanceDossierPath, projectMember, 403);
  await get(milestoneAcceptanceDossierPath, remoteController, 404);
  assert.equal((await get(milestoneAcceptancePath, projectManager)).status, 'APPROVED');
  const acceptedPortfolio = await get(`${projectDeadlinesPath}&acceptance=APPROVED`, controller);
  assert.ok(acceptedPortfolio.milestones.some(row => row.id === milestone.json().milestone.id && row.acceptanceStatus === 'APPROVED'));
  assert.equal(projectDeadlineSummary(acceptedPortfolio).accepted, '1');
  const scopedDeadlines = await get(`${projectDeadlinesPath}&acceptance=APPROVED&projectId=${projectRes.json().project.id}`, controller);
  assert.deepEqual(scopedDeadlines.milestones.map(row => row.id), [milestone.json().milestone.id]);
  assert.deepEqual(scopedDeadlines.projectSummary.map(row => row.projectId), [projectRes.json().project.id]);
  const beyondMilestone = encodeURIComponent(`${portfolioDeadline.dueOn}|${portfolioDeadline.id}`);
  const nextDeadlines = await get(`${projectDeadlinesPath}&acceptance=APPROVED&projectId=${projectRes.json().project.id}&limit=1&cursor=${beyondMilestone}`, controller);
  assert.deepEqual(nextDeadlines.milestones, []);
  assert.equal(nextDeadlines.nextCursor, null);
  assert.deepEqual(nextDeadlines.projectSummary, scopedDeadlines.projectSummary);
  const projectDeadlinesExportPath = `/api/projects/milestone-deadlines/export?days=90&acceptance=APPROVED&projectId=${projectRes.json().project.id}`;
  await get(projectDeadlinesExportPath, projectMember, 403);
  const projectDeadlinesDownload = await app.inject({ url: projectDeadlinesExportPath, headers: { cookie: controller } });
  assert.equal(projectDeadlinesDownload.statusCode, 200, projectDeadlinesDownload.payload);
  assert.equal(projectDeadlinesDownload.headers['content-disposition'], 'attachment; filename="fila-marcos-projetos.json"');
  assert.equal(projectDeadlinesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(projectDeadlinesDownload.json(), { schemaVersion: 1, ...scopedDeadlines, filters: {
    days: 90, status: 'ALL', acceptance: 'APPROVED', projectId: projectRes.json().project.id,
  } });
  const timingQuery = '&acceptanceTiming=ALL';
  const acceptedTiming = await get(`${projectDeadlinesPath}&acceptance=APPROVED&projectId=${projectRes.json().project.id}${timingQuery}`, controller);
  assert.equal(acceptedTiming.milestones[0].id, milestone.json().milestone.id);
  assert.ok(['ON_TIME', 'LATE'].includes(acceptedTiming.milestones[0].acceptanceTiming));
  assert.deepEqual(await get(`${projectDeadlinesExportPath}${timingQuery}`, controller), {
    schemaVersion: 1, ...acceptedTiming,
    filters: { ...projectDeadlinesDownload.json().filters, acceptanceTiming: 'ALL' },
  });
  const withApprovedEvidence = '&approvedEvidence=WITH_APPROVED';
  const milestoneAgeQuery = '&minOverdueDays=1';
  const milestoneAge = await get(`${projectDeadlinesPath}&acceptance=APPROVED&projectId=${projectRes.json().project.id}${milestoneAgeQuery}`, controller);
  assert.deepEqual(milestoneAge.milestones, []);
  assert.deepEqual(await get(`${projectDeadlinesExportPath}${milestoneAgeQuery}`, controller), { schemaVersion: 1, ...milestoneAge,
    filters: { ...projectDeadlinesDownload.json().filters, minOverdueDays: 1 } });
  assert.deepEqual(await get(`${projectDeadlinesPath}&acceptance=APPROVED&projectId=${projectRes.json().project.id}${withApprovedEvidence}`, controller), scopedDeadlines);
  assert.deepEqual(await get(`${projectDeadlinesExportPath}${withApprovedEvidence}`, controller), {
    schemaVersion: 1, ...scopedDeadlines, filters: { ...projectDeadlinesDownload.json().filters, approvedEvidence: 'WITH_APPROVED' },
  });
  const milestoneSearchFilters = { milestoneId: milestone.json().milestone.id, milestoneName: milestone.json().milestone.name.toUpperCase() };
  const milestoneSearchQuery = new URLSearchParams(milestoneSearchFilters);
  assert.deepEqual(await get(`${projectDeadlinesPath}&acceptance=APPROVED&${milestoneSearchQuery}`, controller), scopedDeadlines);
  assert.deepEqual(await get(`${projectDeadlinesExportPath}&${milestoneSearchQuery}`, controller), {
    schemaVersion: 1, ...scopedDeadlines, filters: { ...projectDeadlinesDownload.json().filters, ...milestoneSearchFilters },
  });
  const projectSearchPath = '/api/projects/milestone-deadlines/projects';
  await get(`${projectSearchPath}?q=piloto`, projectMember, 403);
  const matchingProjects = await get(`${projectSearchPath}?q=PILOTO`, controller);
  assert.ok(matchingProjects.projects.some(row => row.id === projectRes.json().project.id && row.name === 'Implantação piloto'));
  assert.deepEqual(await get(`${projectSearchPath}?q=${projectRes.json().project.id}`, controller), {
    projects: [{ id: projectRes.json().project.id, name: 'Implantação piloto' }], truncated: false,
  });
  const unmatchedDeadlines = await get(`${projectDeadlinesPath}&projectId=${randomUUID()}`, controller);
  assert.deepEqual([unmatchedDeadlines.milestones, unmatchedDeadlines.projectSummary], [[], []]);
  await get(`${projectDeadlinesPath}&projectId=invalido`, controller, 400);
  assert.ok((await get(projectBillingPath, projectManager)).eligibleMeasurements.some(row => row.id === billingMeasurementId));
  const preparedBilling = await post(projectManager, projectBillingPath, {
    measurementId: billingMeasurementId, reference: 'COBRANCA-PILOTO-01', reason: 'Preparação a partir da medição aprovada',
  });
  assert.equal(preparedBilling.statusCode, 201, preparedBilling.payload);
  assert.equal(preparedBilling.json().draft.amountMinor, '12500');
  assert.deepEqual((await get(individualMeasurementPath, controller)).billings, [
    { id: preparedBilling.json().draft.id, reference: preparedBilling.json().draft.reference, status: 'PENDING' },
  ]);
  const pendingBilling = await get(`${projectBillingPath}?status=PENDING`, projectManager);
  assert.deepEqual(pendingBilling.drafts.map(row => row.id), [preparedBilling.json().draft.id]);
  const billingReadinessPath = `${projectBillingPath}/${preparedBilling.json().draft.id}/readiness`;
  await get(billingReadinessPath, controller, 409);
  const reviewedProjectBilling = await post(controller, `${projectBillingPath}/${preparedBilling.json().draft.id}/review`, {
    decision: 'approve', reason: 'Medição e valor comercial verificados',
  });
  assert.equal(reviewedProjectBilling.statusCode, 200, reviewedProjectBilling.payload);
  const approvedBilling = await get(`${projectBillingPath}?status=APPROVED`, controller);
  assert.deepEqual(approvedBilling.drafts.map(row => row.id), [preparedBilling.json().draft.id]);
  await get(`${billingReadinessPath}/export`, projectMember, 403);
  const billingReadiness = await get(billingReadinessPath, controller);
  assert.equal(billingReadiness.measurement.amountMinor, '12500');
  assert.equal(billingReadiness.contract.customer.id, customerId);
  assert.equal(billingReadiness.contract.customerAmendment.reason, linkCustomerInput.reason);
  assert.deepEqual(billingReadiness.readiness.fiscal.blockers.map(row => row.code),
    ['FISCAL_OPERATION_NOT_LINKED']);
  const readinessDownload = await app.inject({ url: `${billingReadinessPath}/export`, headers: { cookie: controller } });
  assert.equal(readinessDownload.statusCode, 200, readinessDownload.payload);
  assert.equal(readinessDownload.headers['content-disposition'], 'attachment; filename="prontidao-cobranca-projeto.json"');
  assert.deepEqual(readinessDownload.json(), billingReadiness);
  const fiscalQueuePath = '/api/projects/billing/fiscal-queue';
  const fiscalQueueQuery = '?period=2026-12&customerStatus=ACTIVE&limit=1';
  await get(fiscalQueuePath, projectManager, 403);
  const fiscalQueue = await get(`${fiscalQueuePath}${fiscalQueueQuery}`, controller);
  assert.deepEqual(fiscalQueue.rows, [{
    id: preparedBilling.json().draft.id, projectId: projectRes.json().project.id, reference: 'COBRANCA-PILOTO-01',
    period: '2026-12', customerStatus: 'ACTIVE', fiscalReferenceStatus: 'MISSING', fiscalReferenceDeclaredOn: null,
    fiscalBlockerCodes: ['FISCAL_OPERATION_NOT_LINKED'],
  }]);
  assert.deepEqual(fiscalQueue.summary, {
    total: '1', groups: [{ customerStatus: 'ACTIVE', fiscalReferenceStatus: 'MISSING', count: '1' }],
  });
  const fiscalQueueByProject = await get(`${fiscalQueuePath}${fiscalQueueQuery}&projectId=${projectRes.json().project.id}`, controller);
  assert.deepEqual(fiscalQueueByProject.rows, fiscalQueue.rows);
  assert.deepEqual(fiscalQueueByProject.summary, fiscalQueue.summary);
  assert.equal(fiscalQueueByProject.filters.projectId, projectRes.json().project.id);
  assert.deepEqual((await get(`${fiscalQueuePath}?projectId=${randomUUID()}`, controller)).summary, { total: '0', groups: [] });
  assert.deepEqual((await get(`${fiscalQueuePath}?period=2026-12&customerStatus=MISSING`, controller)).rows, []);
  const fiscalQueueDownload = await app.inject({ url: `${fiscalQueuePath}/export${fiscalQueueQuery}`, headers: { cookie: controller } });
  assert.equal(fiscalQueueDownload.statusCode, 200, fiscalQueueDownload.payload);
  assert.equal(fiscalQueueDownload.headers['content-disposition'], 'attachment; filename="fila-fiscal-cobrancas-projetos.json"');
  assert.deepEqual(fiscalQueueDownload.json(), { schemaVersion: 1, ...fiscalQueue });
  const billingQueueLookup = new URLSearchParams({ billingId: preparedBilling.json().draft.id.toUpperCase(), reference: 'piloto-01' });
  const locatedBillingQueue = await get(`${fiscalQueuePath}?${billingQueueLookup}`, controller);
  assert.deepEqual(locatedBillingQueue.rows, fiscalQueue.rows);
  assert.deepEqual(locatedBillingQueue.summary, fiscalQueue.summary);
  assert.equal(locatedBillingQueue.filters.billingId, preparedBilling.json().draft.id);
  assert.equal(locatedBillingQueue.filters.reference, 'piloto-01');
  assert.deepEqual(await get(`${fiscalQueuePath}/export?${billingQueueLookup}`, controller), { schemaVersion: 1, ...locatedBillingQueue });
  const fiscalReferencePath = `${projectBillingPath}/${preparedBilling.json().draft.id}/fiscal-references`;
  const referenceDeclaration = { reference: 'OPERACAO-INTERNA-PROJETO-01', reason: 'Referência declarada para conferência' };
  assert.equal((await post(projectMember, fiscalReferencePath, referenceDeclaration)).statusCode, 403);
  const rejectedFiscalReference = await post(projectManager, fiscalReferencePath,
    { ...referenceDeclaration, reference: 'REFERENCIA-FISCAL-RESERVADA' });
  assert.equal(rejectedFiscalReference.statusCode, 201, rejectedFiscalReference.payload);
  const rejectedFiscalReferenceId = rejectedFiscalReference.json().reference.id;
  const rejectedFiscalReview = await post(controller, `${fiscalReferencePath}/${rejectedFiscalReferenceId}/review`,
    { decision: 'reject', reason: 'PARECER-FISCAL-RESERVADO' });
  assert.equal(rejectedFiscalReview.statusCode, 200, rejectedFiscalReview.payload);
  const proposedFiscalReference = await post(projectManager, fiscalReferencePath, referenceDeclaration);
  assert.equal(proposedFiscalReference.statusCode, 201, proposedFiscalReference.payload);
  const fiscalReferenceId = proposedFiscalReference.json().reference.id;
  const pendingReviewQuery = `${fiscalQueueQuery}&minPendingReviewDays=0`;
  await get(`${fiscalQueuePath}${pendingReviewQuery}`, projectManager, 403);
  const pendingFiscalTiming = await get(`${fiscalQueuePath}${pendingReviewQuery}`, controller);
  assert.equal(pendingFiscalTiming.filters.minPendingReviewDays, 0);
  assert.equal(pendingFiscalTiming.rows[0].fiscalReferenceStatus, 'PENDING');
  assert.equal(pendingFiscalTiming.rows[0].pendingReviewDays, pendingFiscalTiming.summary.maxPendingReviewDays);
  assert.equal(pendingFiscalTiming.rows[0].reviewDurationDays, null);
  const pendingTimingDownload = await get(`${fiscalQueuePath}/export${pendingReviewQuery}`, controller);
  assert.equal(pendingTimingDownload.schemaVersion, 1);
  assert.equal(pendingTimingDownload.filters.reviewTiming, '1');
  assert.equal(pendingTimingDownload.rows[0].id, pendingFiscalTiming.rows[0].id);
  assert.equal(pendingTimingDownload.rows[0].pendingReviewDays, pendingTimingDownload.summary.maxPendingReviewDays);
  const reviewedFiscalReference = await post(controller, `${fiscalReferencePath}/${fiscalReferenceId}/review`,
    { decision: 'approve', reason: 'Referência conferida pela controladoria' });
  assert.equal(reviewedFiscalReference.statusCode, 200, reviewedFiscalReference.payload);
  const linkedBillingReadiness = await get(billingReadinessPath, controller);
  assert.equal(linkedBillingReadiness.fiscalReference.id, fiscalReferenceId);
  assert.equal(linkedBillingReadiness.readiness.fiscal.status, 'BLOCKED');
  const serviceEvidencePath = `${projectBillingPath}/${preparedBilling.json().draft.id}/service-evidence`;
  await get(serviceEvidencePath, projectManager, 403);
  const serviceEvidence = await get(serviceEvidencePath, controller);
  assert.equal(serviceEvidence.status, 'SERVICE_DRAFT_NOT_FOUND');
  assert.equal(serviceEvidence.reference, referenceDeclaration.reference);
  const serviceEvidenceFile = await app.inject({ url: `${serviceEvidencePath}/export`, headers: { cookie: controller } });
  assert.equal(serviceEvidenceFile.statusCode, 200, serviceEvidenceFile.payload);
  assert.equal(serviceEvidenceFile.headers['content-disposition'], 'attachment; filename="conferencia-servico-cobranca-projeto.json"');
  assert.deepEqual(serviceEvidenceFile.json(), serviceEvidence);
  const fiscalReferenceQuery = '?status=APPROVED&limit=1';
  await get(`${fiscalReferencePath}${fiscalReferenceQuery}`, projectMember, 403);
  const fiscalReferenceHistory = await get(`${fiscalReferencePath}${fiscalReferenceQuery}`, projectManager);
  assert.deepEqual(fiscalReferenceHistory.references.map(row => [row.id, row.status]), [[fiscalReferenceId, 'APPROVED']]);
  assert.deepEqual((await get(`${fiscalReferencePath}?status=REJECTED`, controller)).references.map(row => row.id),
    [rejectedFiscalReferenceId]);
  const fiscalReferenceHistoryFile = await app.inject({
    url: `${fiscalReferencePath}/export${fiscalReferenceQuery}`, headers: { cookie: controller },
  });
  assert.equal(fiscalReferenceHistoryFile.statusCode, 200, fiscalReferenceHistoryFile.payload);
  assert.equal(fiscalReferenceHistoryFile.headers['content-disposition'], 'attachment; filename="historico-referencias-fiscais-projeto.json"');
  assert.deepEqual(fiscalReferenceHistoryFile.json(), { schemaVersion: 1, ...fiscalReferenceHistory });
  assert.deepEqual((await get(`${fiscalQueuePath}${fiscalQueueQuery}`, controller)).rows[0].fiscalBlockerCodes,
    ['FISCAL_OPERATION_INTEGRATION_REQUIRED']);
  const approvedReferenceQueue = await get(`${fiscalQueuePath}${fiscalQueueQuery}&fiscalReferenceStatus=APPROVED`, controller);
  assert.equal(approvedReferenceQueue.rows[0].fiscalReferenceStatus, 'APPROVED');
  const declaredOn = new Date(linkedBillingReadiness.fiscalReference.createdAt).toISOString().slice(0, 10);
  assert.equal(approvedReferenceQueue.rows[0].fiscalReferenceDeclaredOn, declaredOn);
  const fiscalQueueOnDate = await get(`${fiscalQueuePath}${fiscalQueueQuery}&fiscalReferenceFrom=${declaredOn}&fiscalReferenceTo=${declaredOn}`, controller);
  assert.deepEqual(fiscalQueueOnDate.rows, approvedReferenceQueue.rows);
  assert.deepEqual((await get(`${fiscalQueuePath}${fiscalQueueQuery}&fiscalReferenceTo=2000-01-01`, controller)).rows, []);
  assert.deepEqual(approvedReferenceQueue.summary, {
    total: '1', groups: [{ customerStatus: 'ACTIVE', fiscalReferenceStatus: 'APPROVED', count: '1' }],
  });
  assert.deepEqual((await get(`${fiscalQueuePath}${fiscalQueueQuery}&fiscalReferenceStatus=MISSING`, controller)).rows, []);
  const billingPostingPath = `${projectBillingPath}/${preparedBilling.json().draft.id}/posting-preview`;
  const postingInput = { period: date, debitAccount: 'ACCOUNTS_RECEIVABLE', creditAccount: 'SALES' };
  assert.equal((await post(projectManager, billingPostingPath, postingInput)).statusCode, 403);
  const billingPosting = await post(controller, billingPostingPath, postingInput);
  assert.equal(billingPosting.statusCode, 200, billingPosting.payload);
  assert.equal(billingPosting.json().status, 'BLOCKED');
  assert.deepEqual(billingPosting.json().lines, [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '12500', creditMinor: '0' },
    { account: 'SALES', debitMinor: '0', creditMinor: '12500' },
  ]);
  const billingExportPath = `${projectBillingPath}/export?status=APPROVED`;
  await get(billingExportPath, projectMember, 403);
  const billingDownload = await app.inject({ url: billingExportPath, headers: { cookie: controller } });
  assert.equal(billingDownload.statusCode, 200, billingDownload.payload);
  assert.equal(billingDownload.headers['content-disposition'], 'attachment; filename="preparacoes-cobranca-projeto.json"');
  assert.equal(billingDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(billingDownload.json(), {
    schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED' }, ...approvedBilling,
  });
  assert.deepEqual((await get(`${projectBillingPath}?status=PENDING`, controller)).drafts, []);
  const billingForPeriod = await get(`${projectBillingPath}?status=APPROVED&period=2026-12`, controller);
  assert.deepEqual(billingForPeriod, approvedBilling);
  const projectBillingPage = await get(`${projectBillingPath}?status=APPROVED&period=2026-12&limit=1`, controller);
  assert.equal(projectBillingPage.draftCount, '1');
  assert.equal(projectBillingPage.nextCursor, null);
  assert.deepEqual(projectBillingPage.drafts, approvedBilling.drafts);
  const projectBillingFilters = { status: 'APPROVED', measurementId: billingMeasurementId, reference: 'cobranca-piloto' };
  const projectBillingFilterQuery = new URLSearchParams({ ...projectBillingFilters, limit: '1' });
  const scopedProjectBilling = await get(`${projectBillingPath}?${projectBillingFilterQuery}`, controller);
  assert.equal(scopedProjectBilling.draftCount, '1');
  assert.deepEqual(scopedProjectBilling.drafts, approvedBilling.drafts);
  assert.deepEqual(scopedProjectBilling.eligibleMeasurements, approvedBilling.eligibleMeasurements);
  assert.deepEqual(await get(`${projectBillingPath}/export?${projectBillingFilterQuery}`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id, filters: { ...projectBillingFilters, limit: 1 }, ...scopedProjectBilling,
  });
  assert.deepEqual(await get(`${billingExportPath}&period=2026-12&limit=1`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED', period: '2026-12', limit: 1 }, ...projectBillingPage,
  });
  assert.deepEqual((await get(`${projectBillingPath}?status=APPROVED&period=2026-11`, controller)).drafts, []);
  assert.deepEqual(await get(`${billingExportPath}&period=2026-12`, controller),
    { schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED', period: '2026-12' }, ...billingForPeriod });
  assert.equal((await get(`${projectBillingPath}?period=2026-13`, controller, 400)).code, 'PROJECT_BILLING_INVALID_PERIOD');
  await get(`${projectBillingPath}?status=INVALID`, projectManager, 400);
  assert.equal((await get(projectBillingPath, projectManager)).eligibleMeasurements.length, 0);
  const financialOverviewPath = `${projectUrl}/financial-overview`;
  await get(financialOverviewPath, projectMember, 403);
  const financialOverview = await get(`${financialOverviewPath}?period=2026-12`, controller);
  const financialBRL = financialOverview.currencies.find(row => row.currency === 'BRL');
  assert.equal(financialBRL.laborMinor, '9500');
  assert.equal(financialBRL.indirectMinor, '9007199254740993');
  assert.equal(financialBRL.billingApprovedMinor, '12500');
  const expectedCost = 9500n + 9007199254740993n;
  assert.equal(financialOverview.budget.approvedCostMinor, expectedCost.toString());
  assert.equal(financialOverview.budget.remainingMinor, (50000n - expectedCost).toString());
  const financialExportPath = `${financialOverviewPath}/export?period=2026-12`;
  await get(financialExportPath, projectMember, 403);
  const financialExport = await app.inject({ url: financialExportPath, headers: { cookie: controller } });
  assert.equal(financialExport.statusCode, 200, financialExport.payload);
  assert.equal(financialExport.headers['content-disposition'], 'attachment; filename="execucao-financeira-projeto.json"');
  assert.equal(financialExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(financialExport.json(), { schemaVersion: 1, projectId: projectRes.json().project.id, ...financialOverview });
  const projectFinancialRange = '?period=2026-12&toPeriod=2027-01';
  const rangeFinancialOverview = await get(`${financialOverviewPath}${projectFinancialRange}`, controller);
  assert.equal(rangeFinancialOverview.toPeriod, '2027-01');
  assert.deepEqual(rangeFinancialOverview.budget, financialOverview.budget);
  assert.deepEqual(await get(`${financialOverviewPath}/export${projectFinancialRange}`, controller),
    { schemaVersion: 1, projectId: projectRes.json().project.id, ...rangeFinancialOverview });
  const monthlyFinancialQuery = '?period=2026-12&byPeriod=1';
  const monthlyFinancialOverview = await get(`${financialOverviewPath}${monthlyFinancialQuery}`, controller);
  assert.deepEqual(monthlyFinancialOverview, {
    ...financialOverview, periods: financialOverview.currencies.map(row => ({ ...row, period: '2026-12' })),
  });
  assert.deepEqual(await get(`${financialOverviewPath}/export${monthlyFinancialQuery}`, controller),
    { schemaVersion: 1, projectId: projectRes.json().project.id, ...monthlyFinancialOverview });
  const projectOverviewCutoff = new Date().toISOString().slice(0, 10);
  const historicalFinancialQuery = `${monthlyFinancialQuery}&asOf=${projectOverviewCutoff}`;
  const historicalFinancial = await get(`${financialOverviewPath}${historicalFinancialQuery}`, controller);
  assert.deepEqual(historicalFinancial, { ...monthlyFinancialOverview, asOf: projectOverviewCutoff });
  assert.deepEqual(await get(`${financialOverviewPath}/export${historicalFinancialQuery}`, controller),
    { schemaVersion: 1, projectId: projectRes.json().project.id, ...historicalFinancial });
  await get(`${financialOverviewPath}?asOf=2000-01-01`, controller, 404);
  const projectPostingCoveragePath = `${financialOverviewPath}/indirect-postings?period=2026-12&status=NO_PROPOSAL`;
  await get(projectPostingCoveragePath, projectMember, 403);
  const projectPostingCoverage = await get(projectPostingCoveragePath, projectManager);
  assert.deepEqual(projectPostingCoverage.costs.map(row => [row.costId, row.status, row.amountMinor]),
    [[indirectCost.json().cost.id, 'NO_PROPOSAL', '9007199254740993']]);
  const projectPostingCoverageDownload = await app.inject({ url: `${projectPostingCoveragePath}&download=1`, headers: { cookie: controller } });
  assert.equal(projectPostingCoverageDownload.statusCode, 200, projectPostingCoverageDownload.payload);
  assert.equal(projectPostingCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-contabil-custos-indiretos.json"');
  assert.deepEqual(projectPostingCoverageDownload.json(), projectPostingCoverage);
  const unsettledPostingPath = `${financialOverviewPath}/indirect-postings?period=2026-12&toPeriod=2027-01&status=UNRESOLVED&evidenceReference=DOC-INDIRETO-01`;
  const unsettledPosting = await get(unsettledPostingPath, controller);
  assert.deepEqual(unsettledPosting.costs.map(row => row.costId), [indirectCost.json().cost.id]);
  assert.equal(unsettledPosting.filters.evidenceReference, 'DOC-INDIRETO-01');
  assert.equal(unsettledPosting.nextCursor, null);
  assert.deepEqual(await get(`${unsettledPostingPath}&download=1`, controller), unsettledPosting);
  const projectBudgetRevisionsPath = `${projectUrl}/budget-revisions`;
  await get(projectBudgetRevisionsPath, projectMember, 403);
  const originalBudget = (await get(projectBudgetRevisionsPath, projectManager)).budget;
  assert.equal(originalBudget.amountMinor, '50000');
  assert.equal(originalBudget.originalAmountMinor, '50000');
  const budgetChange = await post(projectManager, projectBudgetRevisionsPath, { amountMinor: '65000',
    evidenceReference: 'REVISAO-ORC-01', reason: 'Ampliação de escopo documentada' });
  assert.equal(budgetChange.statusCode, 201, budgetChange.payload);
  const budgetRevision = budgetChange.json().revision;
  assert.equal(budgetRevision.previousAmountMinor, '50000');
  assert.equal(budgetRevision.proposedAmountMinor, '65000');
  const approvedBudgetChange = await post(controller, `${projectBudgetRevisionsPath}/${budgetRevision.id}/review`, {
    decision: 'approve', reason: 'Novo limite conferido pela controladoria',
  });
  assert.equal(approvedBudgetChange.statusCode, 200, approvedBudgetChange.payload);
  assert.equal((await get(financialOverviewPath, controller)).budget.remainingMinor, (65000n - expectedCost).toString());
  const projectBudgetRegistry = await get(projectBudgetRevisionsPath, controller);
  assert.equal(projectBudgetRegistry.budget.originalAmountMinor, '50000');
  const budgetRevisionExportPath = `${projectBudgetRevisionsPath}/export`;
  await get(budgetRevisionExportPath, projectMember, 403);
  const budgetRevisionDownload = await app.inject({ url: budgetRevisionExportPath, headers: { cookie: controller } });
  assert.equal(budgetRevisionDownload.statusCode, 200, budgetRevisionDownload.payload);
  assert.equal(budgetRevisionDownload.headers['content-disposition'], 'attachment; filename="revisoes-orcamento-projeto.json"');
  assert.equal(budgetRevisionDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(budgetRevisionDownload.json(), { schemaVersion: 1, projectId: projectRes.json().project.id, ...projectBudgetRegistry });
  const approvedRevisions = await get(`${projectBudgetRevisionsPath}?status=APPROVED`, controller);
  assert.deepEqual(approvedRevisions.revisions.map(row => row.id), [budgetRevision.id]);
  const pendingRevisions = await get(`${projectBudgetRevisionsPath}?status=PENDING`, controller);
  assert.deepEqual(pendingRevisions.revisions, []);
  assert.deepEqual(pendingRevisions.budget, projectBudgetRegistry.budget);
  assert.deepEqual(await get(`${budgetRevisionExportPath}?status=APPROVED`, controller),
    { schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED' }, ...approvedRevisions });
  const budgetAfterRevision = `?status=APPROVED&limit=1&cursor=${budgetRevision.id}`;
  const nextBudgetRevisionPage = await get(`${projectBudgetRevisionsPath}${budgetAfterRevision}`, controller);
  assert.deepEqual(nextBudgetRevisionPage, { budget: projectBudgetRegistry.budget, revisions: [], truncated: false, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${budgetRevisionExportPath}${budgetAfterRevision}`, controller), {
    schemaVersion: 1, projectId: projectRes.json().project.id, filters: { status: 'APPROVED', limit: 1, cursor: budgetRevision.id }, ...nextBudgetRevisionPage,
  });
  assert.equal((await get(`${projectBudgetRevisionsPath}?status=INVALID`, controller, 400)).code, 'PROJECT_BUDGET_REVISION_INVALID_STATUS');

  const found = await app.inject({ url: '/api/catalog/customers?search=CRM', headers: { cookie: crmAgent } });
  assert.equal(found.statusCode, 200, found.payload);
  assert.equal(found.json().customers[0].id, customerId);
  const linkedSale = await post(seller, '/api/sales', { items: saleInput.items, customerId,
    customer: 'Nome livre divergente', customerPartner: { id: randomUUID() } });
  assert.equal(linkedSale.statusCode, 201, linkedSale.payload);
  assert.equal(linkedSale.json().order.customerPartner.id, customerId);
  assert.equal(linkedSale.json().order.customer, 'Cliente de teste para CRM');
  const crmBase = '/api/crm/opportunities';
  const createdOpportunity = await post(crmAgent, crmBase, { partnerId: customerId, title: 'Venda do piloto' });
  assert.equal(createdOpportunity.statusCode, 201, createdOpportunity.payload);
  const opportunity = `${crmBase}/${createdOpportunity.json().opportunity.id}`;
  const quotationDraft = await post(crmAgent, '/api/crm/quotations', {
    opportunityId: createdOpportunity.json().opportunity.id,
    lines: [{ sku: 'KIT', quantity: 2, unitPriceMinor: '1500' }],
    reason: 'Precificar venda do piloto',
  });
  assert.equal(quotationDraft.statusCode, 201, quotationDraft.payload);
  assert.equal(quotationDraft.json().quotation.totalMinor, '3000');
  const quotationActions = '/api/crm/quotations/' + quotationDraft.json().quotation.id + '/actions';
  const submittedQuote = await post(crmAgent, quotationActions + '/submit', {
    version: quotationDraft.json().quotation.version, reason: 'Enviar preços para aprovação',
  });
  assert.equal(submittedQuote.statusCode, 200, submittedQuote.payload);
  const approvedQuote = await post(crmManager, quotationActions + '/approve', {
    version: submittedQuote.json().quotation.version, reason: 'Conferência comercial concluída',
  });
  assert.equal(approvedQuote.statusCode, 200, approvedQuote.payload);
  assert.equal(approvedQuote.json().quotation.status, 'APPROVED');
  const quotationRegistryPath = '/api/crm/quotations';
  const approvedQuotes = await get(`${quotationRegistryPath}?status=APPROVED&opportunityId=${createdOpportunity.json().opportunity.id}`, crmManager);
  assert.ok(approvedQuotes.quotations.some(row => row.id === approvedQuote.json().quotation.id));
  assert.ok(approvedQuotes.quotations.every(row => row.status === 'APPROVED'));
  assert.ok(!(await get(`${quotationRegistryPath}?status=DRAFT`, crmAgent)).quotations.some(row => row.id === approvedQuote.json().quotation.id));
  assert.equal((await get(`${quotationRegistryPath}?status=INVALID`, crmAgent, 400)).code, 'CRM_QUOTATION_INVALID_STATUS');
  await get(`${quotationRegistryPath}?status=APPROVED`, requester, 403);
  const quotationOpportunity = createdOpportunity.json().opportunity.id;
  const quotationExportPath = `${quotationRegistryPath}/export?status=APPROVED&opportunityId=${quotationOpportunity}`;
  await get(quotationExportPath, requester, 403);
  const quotationDownload = await app.inject({ url: quotationExportPath, headers: { cookie: crmManager } });
  assert.equal(quotationDownload.statusCode, 200, quotationDownload.payload);
  assert.equal(quotationDownload.headers['content-disposition'], 'attachment; filename="cotacoes-comerciais.json"');
  assert.equal(quotationDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(quotationDownload.json(), { schemaVersion: 1, filters: { status: 'APPROVED', opportunityId: quotationOpportunity },
    ...approvedQuotes });
  const revisionDossierPath = `${quotationRegistryPath}/${approvedQuote.json().quotation.id}/revisions/1/export`;
  await get(revisionDossierPath, requester, 403);
  const revisionDossier = await app.inject({ url: revisionDossierPath, headers: { cookie: crmManager } });
  assert.equal(revisionDossier.statusCode, 200, revisionDossier.payload);
  assert.equal(revisionDossier.headers['content-disposition'], 'attachment; filename="dossie-revisao-cotacao.json"');
  assert.equal(revisionDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(revisionDossier.json().snapshot, approvedQuote.json().quotation.revisions[0]);
  assert.deepEqual(revisionDossier.json().history, approvedQuote.json().quotation.history);
  for (const action of ['qualify', 'propose']) {
    const advanced = await post(crmAgent, `${opportunity}/actions/${action}`, { reason: 'Registro comercial' });
    assert.equal(advanced.statusCode, 200, advanced.payload);
  }
  const won = await post(crmManager, `${opportunity}/actions/win`, { reason: 'Cliente confirmou a proposta' });
  assert.equal(won.statusCode, 200, won.payload);
  const eligible = await app.inject({ url: `${opportunity}/eligible-sales`, headers: { cookie: crmManager } });
  assert.deepEqual(eligible.json().orders.map(order => order.id), [linkedSale.json().order.id]);
  const attached = await post(crmManager, `${opportunity}/actions/link`, { reason: 'Conferência da identidade do cliente', salesOrderId: linkedSale.json().order.id });
  assert.equal(attached.statusCode, 200, attached.payload);
  assert.equal(attached.json().opportunity.salesOrderId, linkedSale.json().order.id);
  const wonOpportunity = attached.json().opportunity.id;
  const wonOpportunities = await get(`${crmBase}?status=WON`, crmAgent);
  assert.ok(wonOpportunities.opportunities.some(row => row.id === wonOpportunity));
  assert.ok(wonOpportunities.opportunities.every(row => row.status === 'WON'));
  const openOpportunities = await get(`${crmBase}?status=OPEN`, crmAgent);
  assert.ok(openOpportunities.opportunities.every(row => row.status === 'OPEN'));
  assert.equal((await get(`${crmBase}?status=APPROVED`, crmAgent, 400)).code, 'INVALID_CRM_OPPORTUNITY_STATUS');
  await get(`${crmBase}?status=WON`, controller, 403);
  const crmExportPath = `${crmBase}/export?status=WON`;
  await get(crmExportPath, controller, 403);
  const crmDownload = await app.inject({ url: crmExportPath, headers: { cookie: crmAgent } });
  assert.equal(crmDownload.statusCode, 200, crmDownload.payload);
  assert.equal(crmDownload.headers['content-disposition'], 'attachment; filename="oportunidades-crm.json"');
  assert.equal(crmDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(crmDownload.json(), { schemaVersion: 1, filters: { status: 'WON' }, ...wonOpportunities, truncated: false });
  const crmSelectedFilters = { status: 'WON', currency: 'BRL', partnerId: attached.json().opportunity.partnerId };
  const crmSelectedQuery = new URLSearchParams(crmSelectedFilters);
  const crmSelected = await get(`${crmBase}?${crmSelectedQuery}`, crmAgent);
  assert.ok(crmSelected.opportunities.some(row => row.id === wonOpportunity));
  assert.ok(crmSelected.summary.every(row => row.currency === 'BRL' && row.status === 'WON'));
  assert.ok(BigInt(crmSelected.summary[0].linkedSaleCount) >= 1n);
  assert.deepEqual(await get(`${crmBase}/export?${crmSelectedQuery}`, crmAgent),
    { schemaVersion: 1, filters: crmSelectedFilters, ...crmSelected });
  const crmLimitedQuery = `${crmSelectedQuery}&limit=1`;
  const crmLimited = await get(`${crmBase}?${crmLimitedQuery}`, crmAgent);
  assert.equal(crmLimited.opportunities.length, 1);
  assert.deepEqual(crmLimited.summary, crmSelected.summary);
  assert.deepEqual(await get(`${crmBase}/export?${crmLimitedQuery}`, crmAgent),
    { schemaVersion: 1, filters: { ...crmSelectedFilters, limit: 1 }, ...crmLimited });
  const crmStageAgeQuery = 'status=WON&limit=1&minStageDays=0';
  const crmStageAge = await get(`${crmBase}?${crmStageAgeQuery}`, crmAgent);
  assert.deepEqual(crmStageAge, { opportunities: [], truncated: false, summary: [] });
  assert.deepEqual(await get(`${crmBase}/export?${crmStageAgeQuery}`, crmAgent),
    { schemaVersion: 1, filters: { status: 'WON', limit: 1, minStageDays: 0 }, ...crmStageAge });

  const analyticsUrl = '/api/analytics/operations';
  const analytics = await app.inject({ url: analyticsUrl, headers: { cookie: controller } });
  assert.equal(analytics.statusCode, 200, analytics.payload);
  assert.equal(analytics.json().analytics.production.byStatus.COMPLETED, 1);
  assert.equal(analytics.json().analytics.quality.byResult.FAIL, 1);
  assert.equal(analytics.json().analytics.maintenance.activeDowntimes, 0);
  assert.equal((await app.inject({ url: analyticsUrl, headers: { cookie: crmAgent } })).statusCode, 403);

  const [hrManager, hrReader, dispatcher, deliveryReceiver, riskOwner, riskReviewer] = await Promise.all(
    ['hr_manager', 'hr_reader', 'transport_dispatcher', 'transport_receiver', 'risk_owner', 'risk_reviewer']
      .map(role => login(`horizonte-sp-${role}`)),
  );
  const hr = '/api/hr';
  assert.equal((await post(hrReader, `${hr}/teams`, { name: 'Operações' })).statusCode, 403);
  const createdTeam = await post(hrManager, `${hr}/teams`, { name: 'Operações' });
  assert.equal(createdTeam.statusCode, 201, createdTeam.payload);
  const teamId = createdTeam.json().team.id;
  const supervisor = await post(hrManager, `${hr}/positions`, { teamId, title: 'Coordenação' });
  assert.equal(supervisor.statusCode, 201, supervisor.payload);
  const supervised = await post(hrManager, `${hr}/positions`, { teamId, title: 'Operação', supervisorPositionId: supervisor.json().position.id });
  assert.equal(supervised.statusCode, 201, supervised.payload);
  const teamPositions = await get(`${hr}/positions?teamId=${teamId}`, hrReader);
  assert.deepEqual(teamPositions.positions.map(({ id, teamId, supervisorPositionId }) => [id, teamId, supervisorPositionId]), [
    [supervisor.json().position.id, teamId, null],
    [supervised.json().position.id, teamId, supervisor.json().position.id],
  ]);
  assert.deepEqual(await get(`${hr}/positions?teamId=${randomUUID()}`, hrReader), { positions: [] });
  assert.equal((await get(`${hr}/positions?teamId=INVALID`, hrReader, 400)).code, 'INVALID_HR_POSITION_TEAM');
  await get(`${hr}/positions?teamId=${teamId}`, controller, 403);
  const teamPositionsExport = `${hr}/positions/export?teamId=${teamId}`;
  await get(teamPositionsExport, controller, 403);
  const teamPositionsFile = await app.inject({ url: teamPositionsExport, headers: { cookie: hrReader } });
  assert.equal(teamPositionsFile.statusCode, 200, teamPositionsFile.payload);
  assert.equal(teamPositionsFile.headers['content-disposition'], 'attachment; filename="posicoes-rh.json"');
  assert.equal(teamPositionsFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(teamPositionsFile.json(), { schemaVersion: 1, filters: { teamId }, ...teamPositions });
  const hire = await post(hrManager, `${hr}/collaborators`, {
    code: 'PILOTO-01', name: 'Pessoa de Teste', positionId: supervised.json().position.id, startsOn: '2026-12-01',
  });
  assert.equal(hire.statusCode, 201, hire.payload);
  const transfer = await post(hrManager, `${hr}/collaborators/${hire.json().collaborator.id}/actions/transfer`, {
    positionId: supervisor.json().position.id, effectiveOn: '2026-12-19', reason: 'Mudança de atribuição no piloto',
  });
  assert.equal(transfer.statusCode, 200, transfer.payload);
  const registry = await app.inject({ url: `${hr}/registry`, headers: { cookie: hrReader } });
  const hrRegistryPagePath = `${hr}/registry?code=PILOTO-01&limit=1`;
  const hrRegistryPage = await get(hrRegistryPagePath, hrReader);
  assert.equal(hrRegistryPage.total, '1');
  assert.equal(hrRegistryPage.collaborators[0].id, hire.json().collaborator.id);
  const hrRegistryEmptyPage = await get(`${hrRegistryPagePath}&cursor=${hire.json().collaborator.id}`, hrReader);
  assert.equal(hrRegistryEmptyPage.total, '1');
  assert.deepEqual(hrRegistryEmptyPage.collaborators, []);
  const hrHistoricalDate = '2026-12-18';
  const hrHistorical = await get(`${hrRegistryPagePath}&assignmentStatus=ASSIGNED&asOf=${hrHistoricalDate}`, hrReader);
  assert.equal(hrHistorical.asOf, hrHistoricalDate);
  assert.equal(hrHistorical.total, '1');
  assert.equal(hrHistorical.collaborators[0].assignments.find(row => row.status === 'ACTIVE').positionId, supervised.json().position.id);
  assert.deepEqual(await get(`${hr}/collaborators/${hire.json().collaborator.id}/export?asOf=${hrHistoricalDate}`, hrReader),
    { schemaVersion: 1, asOf: hrHistoricalDate, collaborator: hrHistorical.collaborators[0] });
  const staffingMovementsPath = `${hr}/staffing-movements?from=2026-12-01&to=2026-12-19&teamId=${teamId}`;
  await get(staffingMovementsPath, controller, 403);
  const staffingMovements = await get(staffingMovementsPath, hrReader);
  assert.deepEqual(staffingMovements.totals, { starts: '1', ends: '0', transfersIn: '0', transfersOut: '0', internalTransfers: '1' });
  const movementsDownload = await app.inject({ url: `${staffingMovementsPath}&download=1`, headers: { cookie: hrReader } });
  assert.equal(movementsDownload.statusCode, 200, movementsDownload.payload);
  assert.equal(movementsDownload.headers['content-disposition'], 'attachment; filename="movimentacoes-lotacao.json"');
  assert.deepEqual(movementsDownload.json(), staffingMovements);
  const staffingRoutesPath = `${staffingMovementsPath}&transferRoutes=1`;
  const staffingRoutes = await get(staffingRoutesPath, hrReader);
  assert.deepEqual(staffingRoutes.routes.map(row => [row.originTeamId, row.destinationTeamId, row.count]), [[teamId, teamId, '1']]);
  assert.deepEqual(staffingRoutes.totals, staffingMovements.totals);
  assert.deepEqual(await get(`${staffingRoutesPath}&download=1`, hrReader), staffingRoutes);
  const monthlyStaffingMovements = await get(`${staffingMovementsPath}&monthly=1`, hrReader);
  assert.deepEqual(monthlyStaffingMovements.totals, staffingMovements.totals);
  assert.deepEqual(monthlyStaffingMovements.months, [{ month: '2026-12', ...staffingMovements.totals }]);
  assert.deepEqual(await get(`${staffingMovementsPath}&monthly=1&download=1`, hrReader), monthlyStaffingMovements);
  const staffingHistoryPath = `${hr}/staffing-history?from=2026-11-01&to=2026-12-19&teamId=${teamId}`;
  await get(staffingHistoryPath, controller, 403);
  const staffingHistory = await get(staffingHistoryPath, hrReader);
  assert.deepEqual(staffingHistory.months.map(row => [row.asOf, row.assignedCollaborators]),
    [['2026-11-30', '0'], ['2026-12-19', '1']]);
  const staffingHistoryDownload = await app.inject({ url: `${staffingHistoryPath}&download=1`, headers: { cookie: hrReader } });
  assert.equal(staffingHistoryDownload.headers['content-disposition'], 'attachment; filename="historico-lotacao.json"');
  assert.deepEqual(staffingHistoryDownload.json(), staffingHistory);
  const staffingComparisonPath = `${hr}/staffing-comparison?from=2026-12-18&to=2026-12-19&teamId=${teamId}`;
  await get(staffingComparisonPath, controller, 403);
  const staffingComparison = await get(staffingComparisonPath, hrReader);
  assert.equal(staffingComparison.totals.gainedAssignments, '1');
  assert.equal(staffingComparison.totals.lostAssignments, '1');
  assert.equal(staffingComparison.totals.assignedBefore, staffingComparison.totals.assignedAfter);
  const staffingComparisonFile = await app.inject({ url: `${staffingComparisonPath}&download=1`, headers: { cookie: hrReader } });
  assert.equal(staffingComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-lotacao-equipes.json"');
  assert.deepEqual(staffingComparisonFile.json(), staffingComparison);
  const staffingContinuityPath = `${staffingComparisonPath}&compareCollaborators=1`;
  const staffingContinuity = await get(staffingContinuityPath, hrReader);
  assert.deepEqual(staffingContinuity.totals.collaborators, { bothDates: '1', onlyBefore: '0', onlyAfter: '0' });
  assert.deepEqual(await get(`${staffingContinuityPath}&download=1`, hrReader), staffingContinuity);
  assert.equal(registry.json().collaborators[0].assignments.length, 2);
  assert.equal((await app.inject({ url: `${hr}/registry`, headers: { cookie: controller } })).statusCode, 403);
  const filteredHrRegistry = await get(`${hr}/registry?code=piloto-01&name=Pessoa`, hrReader);
  assert.deepEqual(filteredHrRegistry.collaborators.map(row => row.id), [hire.json().collaborator.id]);
  const hrAssignmentStatus = filteredHrRegistry.asOf >= '2026-12-01' ? 'ASSIGNED' : 'UNASSIGNED';
  const hrByAssignmentStatus = await get(`${hr}/registry?code=piloto-01&assignmentStatus=${hrAssignmentStatus}`, hrReader);
  assert.deepEqual(hrByAssignmentStatus, filteredHrRegistry);
  const hrByAssignmentTeam = await get(`${hr}/registry?code=piloto-01&teamId=${teamId}`, hrReader);
  assert.deepEqual(hrByAssignmentTeam.collaborators, hrAssignmentStatus === 'ASSIGNED' ? filteredHrRegistry.collaborators : []);
  assert.equal((await get(`${hr}/registry?assignmentStatus=ACTIVE`, hrReader, 400)).code, 'INVALID_HR_REGISTRY_ASSIGNMENT_STATUS');
  assert.equal((await get(`${hr}/registry?teamId=INVALID`, hrReader, 400)).code, 'INVALID_HR_REGISTRY_TEAM');
  const collaboratorDossierUrl = `${hr}/collaborators/${hire.json().collaborator.id}/export`;
  await get(collaboratorDossierUrl, controller, 403);
  const collaboratorDossierFile = await app.inject({ url: collaboratorDossierUrl, headers: { cookie: hrReader } });
  assert.equal(collaboratorDossierFile.statusCode, 200, collaboratorDossierFile.payload);
  assert.equal(collaboratorDossierFile.headers['cache-control'], 'private, no-store');
  assert.match(collaboratorDossierFile.headers['content-disposition'], /attachment; filename="dossie-atribuicoes-rh.json"/);
  assert.deepEqual(collaboratorDossierFile.json(), {
    schemaVersion: 1, asOf: filteredHrRegistry.asOf, collaborator: filteredHrRegistry.collaborators[0],
  });
  const hrStaffingPath = `${hr}/staffing-summary`;
  await get(hrStaffingPath, controller, 403);
  const hrStaffingSummary = await get(hrStaffingPath, hrReader);
  const staffingForTeam = hrStaffingSummary.teams.find(row => row.teamId === teamId);
  assert.equal(staffingForTeam.positionCount, 2);
  const assignedCount = Number(hrStaffingSummary.asOf >= '2026-12-01');
  assert.equal(staffingForTeam.positionsWithAssignment, assignedCount);
  assert.equal(staffingForTeam.positionsWithoutAssignment, 2 - assignedCount);
  assert.equal(staffingForTeam.assignedCollaborators, assignedCount);
  const teamStaffing = await get(`${hrStaffingPath}?teamId=${teamId}`, hrReader);
  assert.deepEqual(teamStaffing.teams, [staffingForTeam]);
  assert.equal(teamStaffing.totals.positionCount, 2);
  assert.equal(teamStaffing.totals.assignedCollaborators, assignedCount);
  const staffingExportPath = `${hrStaffingPath}/export?teamId=${teamId}`;
  await get(staffingExportPath, controller, 403);
  const staffingDownload = await app.inject({ url: staffingExportPath, headers: { cookie: hrReader } });
  assert.equal(staffingDownload.statusCode, 200, staffingDownload.payload);
  assert.equal(staffingDownload.headers['content-disposition'], 'attachment; filename="atribuicoes-por-equipe.json"');
  assert.equal(staffingDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(staffingDownload.json(), { schemaVersion: 1, ...teamStaffing, filters: { teamId } });
  const pastStaffingQuery = `teamId=${teamId}&asOf=2026-11-30`;
  const pastTeamStaffing = await get(`${hrStaffingPath}?${pastStaffingQuery}`, hrReader);
  assert.equal(pastTeamStaffing.asOf, '2026-11-30');
  assert.equal(pastTeamStaffing.totals.assignedCollaborators, 0);
  assert.deepEqual(await get(`${hrStaffingPath}/export?${pastStaffingQuery}`, hrReader),
    { schemaVersion: 1, ...pastTeamStaffing, filters: { teamId } });
  const plannedStaffingPath = `${pastStaffingQuery}&includePlanned=1`;
  const plannedStaffing = await get(`${hrStaffingPath}?${plannedStaffingPath}`, hrReader);
  assert.equal(plannedStaffing.totals.positionsWithoutAssignmentWithFuture + plannedStaffing.totals.positionsWithoutAssignmentWithoutFuture,
    pastTeamStaffing.totals.positionsWithoutAssignment);
  assert.deepEqual(await get(`${hrStaffingPath}/export?${plannedStaffingPath}`, hrReader), {
    schemaVersion: 1, ...plannedStaffing, filters: { teamId, includePlanned: '1' },
  });
  const staffingHorizonQuery = `${pastStaffingQuery}&plannedThrough=2026-12-01`;
  const staffingHorizon = await get(`${hrStaffingPath}?${staffingHorizonQuery}`, hrReader);
  assert.equal(staffingHorizon.totals.positionsStartingThrough, 1);
  assert.equal(staffingHorizon.totals.positionsStartingAfter, 1);
  assert.deepEqual(await get(`${hrStaffingPath}/export?${staffingHorizonQuery}`, hrReader), {
    schemaVersion: 1, ...staffingHorizon, filters: { teamId, plannedThrough: '2026-12-01' },
  });
  assert.equal((await get(`${hrStaffingPath}?asOf=2026-02-30`, hrReader, 400)).code, 'INVALID_HR_DATE');
  const missingTeamStaffing = await get(`${hrStaffingPath}?teamId=${randomUUID()}`, hrReader);
  assert.deepEqual(missingTeamStaffing.teams, []);
  assert.equal(missingTeamStaffing.totals.positionCount, 0);
  await get(`${hrStaffingPath}?teamId=invalida`, hrReader, 400);
  const staffingPath = `${projectUrl}/staffing`;
  const staffingDates = { startsOn: '2026-12-20', endsOn: '2026-12-24' };
  const eligibleStaff = await get(`${staffingPath}/candidates?${new URLSearchParams(staffingDates)}`, projectManager);
  const assignedCollaborator = eligibleStaff.collaborators.find(row => row.id === hire.json().collaborator.id);
  assert.ok(assignedCollaborator);
  const staffingDraft = await post(projectManager, staffingPath, {
    collaboratorId: assignedCollaborator.id, ...staffingDates, weeklyMinutes: 600, reason: 'Planejamento da implantação',
  });
  assert.equal(staffingDraft.statusCode, 201, staffingDraft.payload);
  const staffed = (await get(staffingPath, controller)).allocations[0];
  assert.equal(staffed.collaboratorId, assignedCollaborator.id);
  const staffingRelease = await post(projectManager, `${staffingPath}/${staffed.id}/release`, { reason: 'Alocação replanejada' });
  assert.equal(staffingRelease.statusCode, 200, staffingRelease.payload);
  assert.equal(staffingRelease.json().allocation.status, 'RELEASED');
  const releasedStaffing = await get(`${staffingPath}?status=RELEASED`, controller);
  assert.deepEqual(releasedStaffing.allocations.map(row => row.id), [staffed.id]);
  assert.deepEqual(await get(`${staffingPath}?status=RELEASED&plannedOn=${staffingDates.endsOn}`, controller), releasedStaffing);
  const staffingPagePath = `${staffingPath}?status=RELEASED&plannedOn=${staffingDates.endsOn}&limit=1`;
  assert.deepEqual(await get(staffingPagePath, controller), { ...releasedStaffing, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${staffingPagePath}&cursor=${staffed.id}`, controller),
    { allocations: [], truncated: false, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${staffingPath}?plannedOn=2026-12-25`, controller), { allocations: [], truncated: false });
  assert.deepEqual((await get(`${staffingPath}?status=ALLOCATED`, projectManager)).allocations, []);
  assert.equal((await get(`${staffingPath}?status=INVALID`, controller, 400)).code, 'INVALID_PROJECT_STAFFING_STATUS');
  await get(`${staffingPath}?status=RELEASED`, projectMember, 403);
  const projectStaffingExportPath = `${staffingPath}/summary/export`;
  await get(projectStaffingExportPath, projectMember, 403);
  const projectStaffingDownload = await app.inject({ url: projectStaffingExportPath, headers: { cookie: projectManager } });
  assert.equal(projectStaffingDownload.statusCode, 200, projectStaffingDownload.payload);
  assert.equal(projectStaffingDownload.headers['content-disposition'], 'attachment; filename="resumo-alocacoes-projeto.json"');
  assert.equal(projectStaffingDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(projectStaffingDownload.json(), { schemaVersion: 1, projectId: projectRes.json().project.id,
    byPosition: [{ positionTitle: supervisor.json().position.title, allocatedCount: '0', releasedCount: '1', allocatedWeeklyMinutes: '0' }],
  });
  assert.deepEqual(await get(`${projectStaffingExportPath}?plannedOn=${staffingDates.endsOn}`, controller), {
    ...projectStaffingDownload.json(), filters: { plannedOn: staffingDates.endsOn },
  });
  const plannedStaffingWindow = { plannedFrom: staffingDates.endsOn, plannedTo: staffingDates.endsOn };
  const projectStaffingWindowQuery = new URLSearchParams(plannedStaffingWindow);
  assert.deepEqual(await get(`${staffingPath}?status=RELEASED&${projectStaffingWindowQuery}`, controller), releasedStaffing);
  assert.deepEqual(await get(`${projectStaffingExportPath}?${projectStaffingWindowQuery}`, controller), {
    ...projectStaffingDownload.json(), filters: plannedStaffingWindow,
  });

  const transport = '/api/transport';
  const carriers = await app.inject({ url: `${transport}/carriers?search=Fornecedor`, headers: { cookie: dispatcher } });
  assert.ok(carriers.json().carriers.some(row => row.id === partner.id));
  const eligibleShipments = await app.inject({ url: `${transport}/eligible-shipments`, headers: { cookie: dispatcher } });
  assert.ok(eligibleShipments.json().shipments.some(row => row.saleId === refunded.id && row.shipmentId === 'EXP-1'));
  const promisedDeliveryOn = localDay.format(new Date(Date.now() + 86400000));
  const shipmentPayload = { saleId: refunded.id, shipmentId: 'EXP-1', carrierId: partner.id, promisedDeliveryOn };
  const createdTransport = await post(dispatcher, `${transport}/records`, shipmentPayload);
  assert.equal(createdTransport.statusCode, 201, createdTransport.payload);
  assert.equal(createdTransport.json().record.promisedDeliveryOn, promisedDeliveryOn);
  assert.equal((await post(dispatcher, `${transport}/records`, shipmentPayload)).statusCode, 409);
  const transportRecord = `${transport}/records/${createdTransport.json().record.id}`;
  const dispatched = await post(dispatcher, `${transportRecord}/actions/dispatch`, { reason: 'Coleta confirmada no piloto' });
  assert.equal(dispatched.statusCode, 200, dispatched.payload);
  const occurrence = await post(deliveryReceiver, `${transportRecord}/actions/occurrence`, { occurrenceType: 'DELAY', reason: 'Atraso de teste' });
  assert.equal(occurrence.statusCode, 200, occurrence.payload);
  const delivered = await post(deliveryReceiver, `${transportRecord}/actions/deliver`, { reason: 'Entrega confirmada no piloto' });
  assert.equal(delivered.statusCode, 200, delivered.payload);
  assert.equal(delivered.json().record.status, 'DELIVERED');
  const carrierPerformancePath = `${transport}/carrier-performance`;
  await get(carrierPerformancePath, warehouse, 403);
  const carrierReport = await get(carrierPerformancePath, deliveryReceiver);
  const carrierPerformance = carrierReport.carriers.find(row => row.carrierId === partner.id);
  assert.ok(carrierPerformance, 'O despacho deve aparecer no desempenho da transportadora');
  assert.equal(carrierPerformance.delivered, '1');
  assert.equal(carrierPerformance.onTimeDelivered, '1');
  assert.equal(carrierPerformance.lateDelivered, '0');
  const carrierExportPath = `${carrierPerformancePath}/export?${new URLSearchParams({ from: carrierReport.from, to: carrierReport.to })}`;
  await get(carrierExportPath, warehouse, 403);
  const carrierDownload = await app.inject({ url: carrierExportPath, headers: { cookie: deliveryReceiver } });
  assert.equal(carrierDownload.statusCode, 200, carrierDownload.payload);
  assert.equal(carrierDownload.headers['content-disposition'], 'attachment; filename="desempenho-transportadoras.json"');
  assert.equal(carrierDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(carrierDownload.json(), { schemaVersion: 1, ...carrierReport });
  const carrierTimingQuery = new URLSearchParams({ from: carrierReport.from, to: carrierReport.to, deliveryTiming: '1' });
  const carrierTiming = await get(`${carrierPerformancePath}?${carrierTimingQuery}`, deliveryReceiver);
  const { earlyDelivered, onPromiseDayDelivered, maximumLateDays, totalLateDays } =
    carrierTiming.carriers.find(row => row.carrierId === partner.id).promiseTiming;
  assert.equal(BigInt(earlyDelivered) + BigInt(onPromiseDayDelivered), 1n);
  assert.equal(maximumLateDays, null);
  assert.equal(totalLateDays, '0');
  assert.deepEqual(await get(`${carrierPerformancePath}/export?${carrierTimingQuery}`, deliveryReceiver),
    { schemaVersion: 1, ...carrierTiming });
  const carrierDispatchPath = `${carrierPerformancePath}/${partner.id}/dispatches`;
  const carrierDispatchParams = new URLSearchParams({ from: carrierReport.from, to: carrierReport.to, status: 'ON_TIME_DELIVERED' });
  const carrierDispatchPage = await get(`${carrierDispatchPath}?${carrierDispatchParams}`, deliveryReceiver);
  assert.deepEqual(carrierDispatchPage.dispatches.map(row => [row.transportId, row.promisedDeliveryOn, row.status]),
    [[createdTransport.json().record.id, promisedDeliveryOn, 'ON_TIME_DELIVERED']]);
  assert.equal(carrierDispatchPage.filteredCount, '1');
  assert.equal(carrierDispatchPage.statusCounts.ON_TIME_DELIVERED, '1');
  assert.ok(Number.isInteger(carrierDispatchPage.dispatches[0].daysFromPromise) && carrierDispatchPage.dispatches[0].daysFromPromise <= 0);
  const carrierDispatchExportPath = `${carrierDispatchPath}/export?${carrierDispatchParams}`;
  await get(carrierDispatchExportPath, warehouse, 403);
  const carrierDispatchDownload = await app.inject({ url: carrierDispatchExportPath, headers: { cookie: deliveryReceiver } });
  assert.equal(carrierDispatchDownload.statusCode, 200, carrierDispatchDownload.payload);
  assert.equal(carrierDispatchDownload.headers['content-disposition'], 'attachment; filename="despachos-transportadora.json"');
  assert.equal(carrierDispatchDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(carrierDispatchDownload.json(), { schemaVersion: 1, ...carrierDispatchPage });
  const carrierPromiseDelta = carrierDispatchPage.dispatches[0].daysFromPromise;
  const carrierDeltaQuery = `&minDaysFromPromise=${carrierPromiseDelta}&maxDaysFromPromise=${carrierPromiseDelta}`;
  const scopedDispatchDays = await get(`${carrierDispatchPath}?${carrierDispatchParams}${carrierDeltaQuery}`, deliveryReceiver);
  assert.deepEqual(scopedDispatchDays.dispatches, carrierDispatchPage.dispatches);
  assert.deepEqual(scopedDispatchDays.statusCounts, carrierDispatchPage.statusCounts);
  assert.equal(scopedDispatchDays.minDaysFromPromise, carrierPromiseDelta);
  assert.equal(scopedDispatchDays.maxDaysFromPromise, carrierPromiseDelta);
  assert.deepEqual(await get(`${carrierDispatchExportPath}${carrierDeltaQuery}`, deliveryReceiver), {
    schemaVersion: 1, ...scopedDispatchDays,
  });

  const risks = '/api/governance/risks';
  const registeredRisk = await post(riskOwner, risks, { title: 'Atraso de entrega', description: 'Risco operacional de teste',
    likelihood: 3, impact: 4, reviewerId: 'horizonte-sp-risk_reviewer' });
  assert.equal(registeredRisk.statusCode, 201, registeredRisk.payload);
  assert.equal(registeredRisk.json().risk.score, 12);
  const riskPath = `${risks}/${registeredRisk.json().risk.id}`;
  const mitigated = await post(riskOwner, `${riskPath}/actions/mitigate`, { version: 1, mitigation: 'Revisar prazo de coleta' });
  assert.equal(mitigated.statusCode, 200, mitigated.payload);
  const earlyClose = await post(riskReviewer, `${riskPath}/actions/close`, { version: 2, note: 'Ainda sem revisão' });
  assert.equal(earlyClose.statusCode, 409);
  const reviewedRisk = await post(riskReviewer, `${riskPath}/actions/review`, { version: 2, decision: 'approve', note: 'Medida revisada internamente' });
  assert.equal(reviewedRisk.statusCode, 200, reviewedRisk.payload);
  const reviewedRiskStatus = reviewedRisk.json().risk.status;
  const riskExportQuery = new URLSearchParams({ status: reviewedRiskStatus });
  const riskRegistry = await get(`${risks}?${riskExportQuery}`, riskReviewer);
  assert.ok(riskRegistry.risks.some(row => row.id === registeredRisk.json().risk.id));
  const riskExportPath = `${risks}/export?${riskExportQuery}`;
  await get(riskExportPath, requester, 403);
  const riskRegistryDownload = await app.inject({ url: riskExportPath, headers: { cookie: riskReviewer } });
  assert.equal(riskRegistryDownload.statusCode, 200, riskRegistryDownload.payload);
  assert.equal(riskRegistryDownload.headers['content-disposition'], 'attachment; filename="registro-riscos.json"');
  assert.equal(riskRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(riskRegistryDownload.json(), { schemaVersion: 1, filters: { status: reviewedRiskStatus, cursor: null }, ...riskRegistry });
  const historicalRiskQuery = new URLSearchParams({ asOf: '2000-01-01', riskId: registeredRisk.json().risk.id });
  const historicalRiskPage = await get(`${risks}?${historicalRiskQuery}`, riskReviewer);
  assert.deepEqual(historicalRiskPage, { asOf: '2000-01-01', risks: [], total: '0', nextCursor: null });
  assert.deepEqual(await get(`${risks}/export?${historicalRiskQuery}`, riskReviewer),
    { schemaVersion: 1, ...historicalRiskPage, filters: { status: null, cursor: null, ...Object.fromEntries(historicalRiskQuery) } });
  const riskSearchFilters = { status: reviewedRiskStatus, riskId: registeredRisk.json().risk.id, title: 'atraso de entrega' };
  const riskSearchQuery = new URLSearchParams(riskSearchFilters);
  const riskSearch = await get(`${risks}?${riskSearchQuery}`, riskReviewer);
  assert.deepEqual(riskSearch.risks.map(row => row.id), [riskSearchFilters.riskId]);
  assert.deepEqual(await get(`${risks}/export?${riskSearchQuery}`, riskReviewer), {
    schemaVersion: 1, filters: { ...riskSearchFilters, cursor: null }, ...riskSearch,
  });
  const scoredRiskFilters = { ...riskSearchFilters, minScore: 12, maxScore: 12, review: 'APPROVED' };
  const scoredRiskQuery = new URLSearchParams(scoredRiskFilters);
  const scoredRisk = await get(`${risks}?${scoredRiskQuery}`, riskReviewer);
  assert.deepEqual(scoredRisk, { ...riskSearch, total: '1' });
  assert.deepEqual(await get(`${risks}/export?${scoredRiskQuery}`, riskReviewer), {
    schemaVersion: 1, filters: { ...scoredRiskFilters, cursor: null }, ...scoredRisk,
  });
  const assessedRisk = scoredRisk.risks[0];
  const riskMatrixFilters = { ...scoredRiskFilters, ownerId: assessedRisk.ownerId, reviewerId: assessedRisk.reviewerId, matrix: '1' };
  const riskMatrixQuery = new URLSearchParams(riskMatrixFilters);
  const riskMatrix = await get(`${risks}?${riskMatrixQuery}`, riskReviewer);
  assert.deepEqual(riskMatrix, { ...scoredRisk, matrix: [{ likelihood: assessedRisk.likelihood, impact: assessedRisk.impact, count: '1' }] });
  assert.deepEqual(await get(`${risks}/export?${riskMatrixQuery}`, riskReviewer), {
    schemaVersion: 1, filters: { ...riskMatrixFilters, cursor: null }, ...riskMatrix,
  });
  const riskDossierFile = await app.inject({ url: `${riskPath}/export`, headers: { cookie: riskReviewer } });
  assert.equal(riskDossierFile.statusCode, 200, riskDossierFile.payload);
  assert.equal(riskDossierFile.headers['content-disposition'], 'attachment; filename="dossie-risco.json"');
  assert.equal(riskDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(riskDossierFile.json(), { schemaVersion: 1, ...await get(riskPath, riskReviewer) });
  await get(`${riskPath}/export`, requester, 403);
  const detailedSchedulesPath = `${riskPath}/control-test-schedules`;
  const plannedTest = await post(riskOwner, detailedSchedulesPath, { controlCode: 'COLETA', period: '2026-12',
    evidenceReference: 'PLANO-COLETA-12', reason: 'Programar teste de conferência das coletas' });
  assert.equal(plannedTest.statusCode, 201, plannedTest.payload);
  const plannedTestId = plannedTest.json().schedule.id;
  const reviewedSchedule = await post(riskReviewer, `${detailedSchedulesPath}/${plannedTestId}/review`, {
    decision: 'approve', note: 'Teste incluído no planejamento da competência',
  });
  assert.equal(reviewedSchedule.statusCode, 200, reviewedSchedule.payload);
  const controlSchedulesPath = '/api/governance/control-test-schedules?period=2026-12';
  await get(controlSchedulesPath, warehouse, 403);
  const plannedScheduleRegistry = await get(controlSchedulesPath, controller);
  assert.ok(plannedScheduleRegistry.schedules.some(row => row.id === plannedTestId));
  const scheduleRegistryExportPath = '/api/governance/control-test-schedules/export?period=2026-12';
  await get(scheduleRegistryExportPath, warehouse, 403);
  const scheduleRegistryDownload = await app.inject({ url: scheduleRegistryExportPath, headers: { cookie: controller } });
  assert.equal(scheduleRegistryDownload.statusCode, 200, scheduleRegistryDownload.payload);
  assert.equal(scheduleRegistryDownload.headers['content-disposition'], 'attachment; filename="programacao-testes-controle.json"');
  assert.equal(scheduleRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(scheduleRegistryDownload.json(), { schemaVersion: 1, filters: { period: '2026-12' }, ...plannedScheduleRegistry });
  const approvedSchedules = await get(`${controlSchedulesPath}&status=APPROVED`, controller);
  assert.ok(approvedSchedules.schedules.some(row => row.id === plannedTestId));
  assert.ok(approvedSchedules.schedules.every(row => row.status === 'APPROVED'));
  assert.deepEqual(await get(`${scheduleRegistryExportPath}&status=APPROVED`, controller),
    { schemaVersion: 1, filters: { period: '2026-12', status: 'APPROVED' }, ...approvedSchedules });
  assert.equal((await get(`${controlSchedulesPath}&status=INVALID`, controller, 400)).code, 'CONTROL_TEST_SCHEDULE_INVALID_STATUS');
  const currentSchedule = async () => (await get(controlSchedulesPath, controller)).schedules.find(row => row.id === plannedTestId);
  assert.equal((await currentSchedule()).fulfillment, 'AWAITING_TEST');
  const scheduleCutoff = reviewedSchedule.json().schedule.reviewedAt.slice(0, 10);
  const historicalScheduleQuery = `&asOf=${scheduleCutoff}&riskId=${plannedTest.json().schedule.riskId}`;
  const schedulesAtCutoff = await get(`${controlSchedulesPath}${historicalScheduleQuery}`, controller);
  assert.equal(schedulesAtCutoff.asOf, scheduleCutoff);
  assert.deepEqual(schedulesAtCutoff.schedules, [await currentSchedule()]);
  assert.deepEqual(await get(`${scheduleRegistryExportPath}${historicalScheduleQuery}`, controller), {
    schemaVersion: 1, filters: { period: '2026-12', riskId: plannedTest.json().schedule.riskId, asOf: scheduleCutoff }, ...schedulesAtCutoff,
  });
  const scheduledControlFilters = { riskId: plannedTest.json().schedule.riskId, controlCode: 'COLETA', fulfillment: 'AWAITING_TEST' };
  const scheduledControlQuery = new URLSearchParams(scheduledControlFilters);
  const scheduledControlScope = await get(`${controlSchedulesPath}&${scheduledControlQuery}`, controller);
  assert.deepEqual(scheduledControlScope.schedules.map(row => row.id), [plannedTestId]);
  assert.deepEqual(await get(`${scheduleRegistryExportPath}&${scheduledControlQuery}`, controller), {
    schemaVersion: 1, filters: { period: '2026-12', ...scheduledControlFilters }, ...scheduledControlScope,
  });
  const pagedScheduleQuery = `${scheduledControlQuery}&limit=1`;
  const pagedSchedule = await get(`${controlSchedulesPath}&${pagedScheduleQuery}`, controller);
  assert.deepEqual(pagedSchedule, { ...scheduledControlScope, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${scheduleRegistryExportPath}&${pagedScheduleQuery}`, controller), {
    schemaVersion: 1, filters: { period: '2026-12', ...scheduledControlFilters, limit: 1 }, ...pagedSchedule,
  });
  const overdueSchedulesPath = '/api/governance/control-test-schedules/overdue';
  await get(overdueSchedulesPath, warehouse, 403);
  await get(`${overdueSchedulesPath}?limit=101`, controller, 400);
  const historicalSchedule = await post(riskOwner, detailedSchedulesPath, { controlCode: 'COLETA', period: '2025-01',
    evidenceReference: 'PLANO-COLETA-HIST', reason: 'Programação histórica sem teste entregue' });
  assert.equal(historicalSchedule.statusCode, 201, historicalSchedule.payload);
  const historicalScheduleId = historicalSchedule.json().schedule.id;
  const approvedHistoricalSchedule = await post(riskReviewer, `${detailedSchedulesPath}/${historicalScheduleId}/review`, {
    decision: 'approve', note: 'Programação histórica conferida',
  });
  assert.equal(approvedHistoricalSchedule.statusCode, 200, approvedHistoricalSchedule.payload);
  const overdueSchedules = await get(`${overdueSchedulesPath}?period=2025-01&status=AWAITING_TEST`, controller);
  const overdueSchedule = overdueSchedules.schedules.find(row => row.id === historicalScheduleId);
  assert.equal(overdueSchedule.dueOn, '2025-01-31');
  assert.equal(overdueSchedule.fulfillment, 'AWAITING_TEST');
  const measuredOverdueQuery = `?period=2025-01&riskId=${overdueSchedule.riskId}&minOverdueDays=${overdueSchedule.daysOverdue}&summary=1`;
  const measuredOverdue = await get(`${overdueSchedulesPath}${measuredOverdueQuery}`, controller);
  assert.deepEqual(measuredOverdue.summary, { total: '1', byFulfillment: [
    { fulfillment: 'AWAITING_TEST', count: '1', maximumDaysOverdue: overdueSchedule.daysOverdue },
  ] });
  const measuredOverdueFile = await get(`${overdueSchedulesPath}/export${measuredOverdueQuery}`, controller);
  assert.deepEqual(measuredOverdueFile.summary, measuredOverdue.summary);
  assert.equal(measuredOverdueFile.filters.minOverdueDays, overdueSchedule.daysOverdue);
  const overdueCursor = `${overdueSchedule.period}/${overdueSchedule.id}`;
  const overdueAfterQuery = `?period=2025-01&status=AWAITING_TEST&riskId=${overdueSchedule.riskId}&cursor=${encodeURIComponent(overdueCursor)}`;
  const overdueAfter = await get(`${overdueSchedulesPath}${overdueAfterQuery}`, controller);
  assert.deepEqual(overdueAfter.schedules, []);
  assert.deepEqual(await get(`${overdueSchedulesPath}/export${overdueAfterQuery}`, controller), {
    schemaVersion: 1, ...overdueAfter, filters: { period: '2025-01', status: 'AWAITING_TEST', limit: 100,
      riskId: overdueSchedule.riskId, cursor: overdueCursor },
  });
  const overdueControlsExportPath = `${overdueSchedulesPath}/export?period=2025-01&status=AWAITING_TEST`;
  await get(overdueControlsExportPath, warehouse, 403);
  const overdueControlsDownload = await app.inject({ url: overdueControlsExportPath, headers: { cookie: controller } });
  assert.equal(overdueControlsDownload.statusCode, 200, overdueControlsDownload.payload);
  assert.equal(overdueControlsDownload.headers['content-disposition'], 'attachment; filename="fila-testes-controles-atrasados.json"');
  assert.equal(overdueControlsDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(overdueControlsDownload.json(), { schemaVersion: 1, ...overdueSchedules,
    filters: { period: '2025-01', status: 'AWAITING_TEST', limit: 100 } });
  const scheduledRiskId = registeredRisk.json().risk.id;
  const overdueByRisk = await get(`${overdueSchedulesPath}?period=2025-01&status=AWAITING_TEST&riskId=${scheduledRiskId}`, controller);
  assert.deepEqual(overdueByRisk.schedules.map(row => row.id), [historicalScheduleId]);
  assert.deepEqual(await get(`${overdueControlsExportPath}&riskId=${scheduledRiskId}`, controller),
    { schemaVersion: 1, ...overdueByRisk, filters: { period: '2025-01', status: 'AWAITING_TEST', limit: 100, riskId: scheduledRiskId } });
  assert.equal((await get(`${overdueSchedulesPath}?riskId=INVALID`, controller, 400)).code, 'CONTROL_TEST_SCHEDULE_INVALID_RISK');
  const controlRecurrencePath = `${riskPath}/control-test-recurrences`;
  const recurrence = await post(riskOwner, controlRecurrencePath, { scheduleId: plannedTestId, intervalMonths: 1,
    endsIn: '2027-03', reason: 'Programar conferências mensais adicionais' });
  assert.equal(recurrence.statusCode, 201, recurrence.payload);
  const recurrencePath = `${controlRecurrencePath}/${recurrence.json().recurrence.id}`;
  const recurrenceReview = await post(riskReviewer, `${recurrencePath}/review`, { decision: 'approve', note: 'Recorrência aprovada' });
  assert.equal(recurrenceReview.statusCode, 200, recurrenceReview.payload);
  const recurrenceRegistryPath = '/api/governance/control-test-recurrences';
  const recurrenceRegistry = await get(recurrenceRegistryPath, riskReviewer);
  assert.ok(recurrenceRegistry.recurrences.some(row => row.id === recurrence.json().recurrence.id));
  const recurrenceExportPath = `${recurrenceRegistryPath}/export`;
  await get(recurrenceExportPath, requester, 403);
  const recurrenceDownload = await app.inject({ url: recurrenceExportPath, headers: { cookie: riskReviewer } });
  assert.equal(recurrenceDownload.statusCode, 200, recurrenceDownload.payload);
  assert.equal(recurrenceDownload.headers['content-disposition'], 'attachment; filename="recorrencias-testes-controle.json"');
  assert.equal(recurrenceDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(recurrenceDownload.json(), { schemaVersion: 1, ...recurrenceRegistry });
  const approvedRecurrences = await get(`${recurrenceRegistryPath}?status=APPROVED`, riskReviewer);
  assert.ok(approvedRecurrences.recurrences.some(row => row.id === recurrence.json().recurrence.id));
  assert.ok(approvedRecurrences.recurrences.every(row => row.status === 'APPROVED'));
  const approvedRule = approvedRecurrences.recurrences.find(row => row.id === recurrence.json().recurrence.id);
  const recurrencePageFilters = { status: 'APPROVED', riskId: approvedRule.riskId, controlCode: approvedRule.controlCode };
  const recurrencePageQuery = new URLSearchParams({ ...recurrencePageFilters, limit: '1' });
  const recurrencePage = await get(`${recurrenceRegistryPath}?${recurrencePageQuery}`, riskReviewer);
  assert.equal(recurrencePage.total, '1');
  assert.deepEqual(recurrencePage.recurrences, [approvedRule]);
  assert.deepEqual(await get(`${recurrenceExportPath}?${recurrencePageQuery}`, riskReviewer),
    { schemaVersion: 1, filters: { ...recurrencePageFilters, limit: 1 }, ...recurrencePage });
  const alignedRecurrenceQuery = `${recurrencePageQuery}&intervalMonths=1&occurrencePeriod=2027-03`;
  assert.deepEqual(await get(`${recurrenceRegistryPath}?${alignedRecurrenceQuery}`, riskReviewer), recurrencePage);
  assert.deepEqual(await get(`${recurrenceExportPath}?${alignedRecurrenceQuery}`, riskReviewer), {
    schemaVersion: 1, filters: { ...recurrencePageFilters, limit: 1, intervalMonths: 1, occurrencePeriod: '2027-03' }, ...recurrencePage,
  });
  assert.deepEqual(await get(`${recurrenceExportPath}?status=APPROVED`, riskReviewer),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedRecurrences });
  assert.equal((await get(`${recurrenceRegistryPath}?status=INVALID`, riskReviewer, 400)).code, 'CONTROL_TEST_RECURRENCE_INVALID_STATUS');
  const nextControlTest = await post(riskOwner, `${recurrencePath}/generate`, { period: '2027-01' });
  assert.equal(nextControlTest.statusCode, 200, nextControlTest.payload);
  assert.equal(nextControlTest.json().created, true);
  const repeatedControlTest = await post(riskOwner, `${recurrencePath}/generate`, { period: '2027-01' });
  assert.deepEqual(repeatedControlTest.json(), { ...nextControlTest.json(), created: false });
  const generatedSchedule = (await get('/api/governance/control-test-schedules?period=2027-01', controller)).schedules.find(row => row.id === nextControlTest.json().scheduleId);
  assert.equal(generatedSchedule.status, 'PENDING');
  const branchGenerationPath = '/api/governance/control-test-recurrences/branch-batch';
  const branchGenerationPeriod = { period: '2027-02' };
  await get(`${branchGenerationPath}?period=2027-02`, riskReviewer, 403);
  const branchPreview = await get(`${branchGenerationPath}?period=2027-02`, riskOwner);
  assert.equal(branchPreview.occurrences.find(row => row.recurrenceId === recurrence.json().recurrence.id).status, 'READY');
  assert.ok(BigInt(branchPreview.summary.ready) >= 1n);
  const branchPreviewFile = await app.inject({ url: `${branchGenerationPath}?period=2027-02&download=1`, headers: { cookie: riskOwner } });
  assert.equal(branchPreviewFile.statusCode, 200, branchPreviewFile.payload);
  assert.equal(branchPreviewFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(branchPreviewFile.json(), { schemaVersion: 1, ...branchPreview });
  const branchGeneration = await post(riskOwner, branchGenerationPath, branchGenerationPeriod);
  assert.equal(branchGeneration.statusCode, 200, branchGeneration.payload);
  const createdBranchOccurrence = branchGeneration.json().occurrences.find(row => row.recurrenceId === recurrence.json().recurrence.id);
  assert.equal(createdBranchOccurrence.status, 'CREATED');
  const repeatedBranchGeneration = await post(riskOwner, branchGenerationPath, branchGenerationPeriod);
  assert.equal(repeatedBranchGeneration.statusCode, 200, repeatedBranchGeneration.payload);
  assert.ok(repeatedBranchGeneration.json().occurrences.some(row => row.scheduleId === createdBranchOccurrence.scheduleId && row.status === 'EXISTING'));
  const recurrenceBatchPath = `${recurrencePath}/batch`;
  const recurrenceWindow = { from: '2027-01', to: '2027-03' };
  const recurrencePreviewUrl = `${recurrenceBatchPath}?${new URLSearchParams(recurrenceWindow)}`;
  await get(recurrencePreviewUrl, warehouse, 403);
  const batchPreview = await get(recurrencePreviewUrl, riskOwner);
  assert.deepEqual(batchPreview.occurrences.map(row => [row.period, row.status]),
    [['2027-01', 'EXISTING'], ['2027-02', 'EXISTING'], ['2027-03', 'READY']]);
  const recurrenceBatch = await post(riskOwner, recurrenceBatchPath, recurrenceWindow);
  assert.equal(recurrenceBatch.statusCode, 200, recurrenceBatch.payload);
  assert.deepEqual(recurrenceBatch.json().occurrences.map(row => row.status), ['EXISTING', 'EXISTING', 'CREATED']);
  assert.ok((await get(recurrencePreviewUrl, riskOwner)).occurrences.every(row => row.status === 'EXISTING'));
  const closedRisk = await post(riskReviewer, `${riskPath}/actions/close`, { version: 3, note: 'Tratamento encerrado' });
  const controlChecksPath = `${riskPath}/control-checks`;
  const checkDraft = await post(riskOwner, controlChecksPath, {
    controlCode: 'COLETA', period: '2026-12', sampleCount: 5, passedCount: 4,
    method: 'Conferência de coletas da amostra', evidenceReference: 'AMOSTRA-COLETA-12',
  });
  assert.equal(checkDraft.statusCode, 201, checkDraft.payload);
  assert.equal((await currentSchedule()).fulfillment, 'IN_REVIEW');
  const controlQueuePath = '/api/governance/control-check-queue?period=2026-12';
  await get(controlQueuePath, requester, 403);
  assert.ok((await get(controlQueuePath, riskReviewer)).checks.some(row => row.id === checkDraft.json().check.id && row.status === 'PENDING'));
  const historicalControlQueue = await get(`${controlQueuePath}&asOf=2000-01-01`, riskReviewer);
  assert.equal(historicalControlQueue.asOf, '2000-01-01');
  assert.equal(historicalControlQueue.summary.total, '0');
  assert.deepEqual(await get('/api/governance/control-check-queue/export?period=2026-12&asOf=2000-01-01', riskReviewer),
    { schemaVersion: 1, ...historicalControlQueue });
  await get(`${controlQueuePath}&asOf=2000-02-30`, riskReviewer, 400);
  const checkReview = await post(riskReviewer, `${controlChecksPath}/${checkDraft.json().check.id}/review`, {
    decision: 'approve', note: 'Conferidos os resultados e a exceção registrada',
  });
  assert.equal(checkReview.statusCode, 200, checkReview.payload);
  assert.equal(checkReview.json().check.outcome, 'INEFFECTIVE');
  assert.equal((await currentSchedule()).fulfillment, 'TEST_REVIEWED');
  assert.equal((await get(`${controlChecksPath}?period=2026-12`, controller)).checks[0].status, 'APPROVED');
  const approvedRiskChecks = await get(`${controlChecksPath}?period=2026-12&status=APPROVED`, controller);
  assert.deepEqual(approvedRiskChecks.checks.map(row => row.id), [checkDraft.json().check.id]);
  const checkDossierPath = `${controlChecksPath}/${checkDraft.json().check.id}/export`;
  await get(checkDossierPath, requester, 403);
  const checkDossier = await app.inject({ url: checkDossierPath, headers: { cookie: controller } });
  assert.equal(checkDossier.statusCode, 200, checkDossier.payload);
  assert.equal(checkDossier.headers['content-disposition'], 'attachment; filename="dossie-teste-controle.json"');
  assert.equal(checkDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(checkDossier.json().check, approvedRiskChecks.checks[0]);
  assert.equal(checkDossier.json().previousRevision, null);
  const scheduleDossierPath = `${detailedSchedulesPath}/${plannedTestId}/export`;
  await get(scheduleDossierPath, requester, 403);
  const scheduleDossierFile = await app.inject({ url: scheduleDossierPath, headers: { cookie: controller } });
  assert.equal(scheduleDossierFile.statusCode, 200, scheduleDossierFile.payload);
  assert.equal(scheduleDossierFile.headers['content-disposition'], 'attachment; filename="dossie-programacao-teste-controle.json"');
  assert.equal(scheduleDossierFile.headers['cache-control'], 'private, no-store');
  const scheduleDossier = scheduleDossierFile.json();
  assert.deepEqual(scheduleDossier.schedule, await currentSchedule());
  assert.equal(scheduleDossier.recurrence, null);
  assert.deepEqual(scheduleDossier.verification, { check: checkDossier.json().check, previousRevision: null });
  assert.deepEqual((await get(`${controlChecksPath}?period=2026-12&status=PENDING`, controller)).checks, []);
  assert.equal((await get(`${controlChecksPath}?status=INVALID`, controller, 400)).code, 'CONTROL_CHECK_INVALID_STATUS');
  assert.ok(!(await get(controlQueuePath, controller)).checks.some(row => row.id === checkDraft.json().check.id));
  const approvedChecks = await get(`${controlQueuePath}&status=APPROVED`, controller);
  assert.ok(approvedChecks.checks.some(row => row.id === checkDraft.json().check.id));
  const controlExportPath = '/api/governance/control-check-queue/export?period=2026-12&status=APPROVED';
  await get(controlExportPath, requester, 403);
  const controlDownload = await app.inject({ url: controlExportPath, headers: { cookie: controller } });
  assert.equal(controlDownload.statusCode, 200, controlDownload.payload);
  assert.equal(controlDownload.headers['content-disposition'], 'attachment; filename="fila-verificacoes-controle.json"');
  assert.equal(controlDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(controlDownload.json(), { schemaVersion: 1, ...approvedChecks });
  const scopedControlEvidence = '&evidenceReference=amostra-coleta-12&limit=1';
  const controlEvidencePage = await get(`${controlQueuePath}&status=APPROVED${scopedControlEvidence}`, controller);
  assert.deepEqual(controlEvidencePage.checks.map(row => row.id), [checkDraft.json().check.id]);
  assert.equal(controlEvidencePage.summary.total, '1');
  assert.deepEqual(await get(`${controlExportPath}${scopedControlEvidence}`, controller), { schemaVersion: 1, ...controlEvidencePage });
  const ineffectiveQueue = await get(`${controlQueuePath}&status=ALL&outcome=INEFFECTIVE`, controller);
  assert.ok(ineffectiveQueue.checks.some(row => row.id === checkDraft.json().check.id && row.status === 'APPROVED'));
  assert.ok(BigInt(ineffectiveQueue.summary.approvedIneffective) >= 1n);
  const failedSampleQueue = await get(`${controlQueuePath}&status=ALL&outcome=INEFFECTIVE&minFailedSamples=1`, controller);
  assert.equal(failedSampleQueue.minFailedSamples, 1);
  assert.ok(failedSampleQueue.checks.some(row => row.id === checkDraft.json().check.id));
  assert.deepEqual(await get('/api/governance/control-check-queue/export?period=2026-12&status=ALL&outcome=INEFFECTIVE&minFailedSamples=1', controller),
    { schemaVersion: 1, ...failedSampleQueue });
  assert.deepEqual(await get('/api/governance/control-check-queue/export?period=2026-12&status=ALL&outcome=INEFFECTIVE', controller),
    { schemaVersion: 1, ...ineffectiveQueue });
  assert.equal(closedRisk.statusCode, 200, closedRisk.payload);
  assert.equal(closedRisk.json().risk.status, 'CLOSED');

  const [budgetManager, budgetApprover, registrar, assetManager, groupController] = await Promise.all(
    ['budget_manager', 'budget_approver', 'asset_registrar', 'asset_manager', 'group_controller'].map(role => login(`horizonte-sp-${role}`)),
  );
  const newCenter = await post(budgetManager, '/api/budget/centers', { code: 'IMP', name: 'Implantação' });
  assert.equal(newCenter.statusCode, 201, newCenter.payload);
  const costCenterId = newCenter.json().center.id;
  const limit = await post(budgetManager, '/api/budget/allocations', { costCenterId, period: date, amountMinor: 2000 });
  assert.equal(limit.statusCode, 201, limit.payload);
  const approvedBudget = await post(budgetApprover, `/api/budget/allocations/${limit.json().budget.id}/actions/approve`, { reason: 'Limite aprovado' });
  assert.equal(approvedBudget.statusCode, 200, approvedBudget.payload);
  const budgetInput = { supplier: 'Fornecedor de teste do orçamento', budget: { costCenterId, period: date },
    items: [{ sku: 'CAIXA', quantity: 1, unitPriceMinor: 1200 }] };
  const budgetOrders = await Promise.all(Array.from({ length: 2 }, () => expectPurchase(post(requester, '/api/purchases', budgetInput), 201)));
  const budgetActions = budgetOrders.map(order => `/api/purchases/${order.id}/actions`);
  const budgetRace = await Promise.all(budgetActions.map(path => post(requester, `${path}/submit`)));
  assert.deepEqual(budgetRace.map(result => result.statusCode).sort(), [200, 409]);
  const held = budgetActions[budgetRace.findIndex(result => result.statusCode === 200)];
  await expectPurchase(post(approver, `${held}/approve`));
  const budgets = await app.inject({ url: '/api/budget/registry', headers: { cookie: requester } });
  assert.equal(budgets.json().budgets[0].committedMinor, 1200);
  assert.equal(budgets.json().budgets[0].availableMinor, 800);
  const budgetRegistryExportPath = '/api/budget/registry/export';
  await get(budgetRegistryExportPath, warehouse, 403);
  const budgetRegistryDownload = await app.inject({ url: budgetRegistryExportPath, headers: { cookie: requester } });
  assert.equal(budgetRegistryDownload.statusCode, 200, budgetRegistryDownload.payload);
  assert.equal(budgetRegistryDownload.headers['content-disposition'], 'attachment; filename="cadastro-orcamentario.json"');
  assert.equal(budgetRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(budgetRegistryDownload.json(), { schemaVersion: 1, ...budgets.json() });
  const approvedAllocations = await get('/api/budget/registry?status=APPROVED', requester);
  assert.ok(approvedAllocations.budgets.some(row => row.id === limit.json().budget.id));
  assert.ok(approvedAllocations.budgets.every(row => row.status === 'APPROVED'));
  assert.equal((await get('/api/budget/registry?status=INVALID', requester, 400)).code, 'INVALID_BUDGET_STATUS');
  assert.deepEqual(await get(`${budgetRegistryExportPath}?status=APPROVED`, requester),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedAllocations });
  const budgetRegistryFilters = { status: 'APPROVED', costCenterCode: newCenter.json().center.code, period: date, currency: 'BRL' };
  const budgetRegistryQuery = new URLSearchParams(budgetRegistryFilters);
  const scopedAllocations = await get(`/api/budget/registry?${budgetRegistryQuery}`, requester);
  assert.deepEqual(scopedAllocations.budgets.map(row => row.id), [limit.json().budget.id]);
  assert.deepEqual(scopedAllocations.centers.map(row => row.id), [costCenterId]);
  assert.deepEqual(await get(`${budgetRegistryExportPath}?${budgetRegistryQuery}`, requester), {
    schemaVersion: 1, filters: budgetRegistryFilters, ...scopedAllocations,
  });
  budgetRegistryQuery.set('limit', '1');
  budgetRegistryQuery.set('cursor', limit.json().budget.id);
  const terminalBudgetPage = await get(`/api/budget/registry?${budgetRegistryQuery}`, requester);
  assert.deepEqual(terminalBudgetPage, { centers: scopedAllocations.centers, budgets: [], total: '1', nextCursor: null });
  assert.deepEqual(await get(`${budgetRegistryExportPath}?${budgetRegistryQuery}`, requester), {
    schemaVersion: 1, filters: { ...budgetRegistryFilters, limit: 1, cursor: limit.json().budget.id }, ...terminalBudgetPage,
  });
  const budgetUsagePath = `/api/budget/allocations/${limit.json().budget.id}/usage`;
  assert.equal((await app.inject({ url: budgetUsagePath, headers: { cookie: requester } })).statusCode, 403);
  const budgetUsage = await get(budgetUsagePath, budgetApprover);
  assert.equal(budgetUsage.totals.committedMinor, '1200');
  assert.equal(budgetUsage.totals.invoicedMinor, '0');
  assert.equal(budgetUsage.totals.paidMinor, '0');
  assert.equal(budgetUsage.allocations.find(row => row.status === 'COMMITTED').sourceMatches, true);
  const budgetInvoiceLedgerPath = `/api/budget/allocations/${limit.json().budget.id}/invoice-ledger`;
  await get(budgetInvoiceLedgerPath, requester, 403);
  const budgetInvoiceLedger = await get(budgetInvoiceLedgerPath, budgetApprover);
  assert.equal(budgetInvoiceLedger.budget.id, limit.json().budget.id);
  assert.deepEqual(budgetInvoiceLedger.summary, []);
  assert.deepEqual(budgetInvoiceLedger.lineVerification, []);
  const budgetExpenseEvidence = await get(`${budgetInvoiceLedgerPath}?expenseDetails=1`, budgetApprover);
  assert.deepEqual(budgetExpenseEvidence.expenseEvidence, { balances: [], unavailableSourceCount: '0' });
  assert.deepEqual(await get(`${budgetInvoiceLedgerPath}?expenseDetails=1&download=1`, budgetApprover), budgetExpenseEvidence);
  const budgetInvoiceLedgerDownload = await app.inject({ url: `${budgetInvoiceLedgerPath}?download=1`, headers: { cookie: budgetApprover } });
  assert.equal(budgetInvoiceLedgerDownload.statusCode, 200, budgetInvoiceLedgerDownload.payload);
  assert.equal(budgetInvoiceLedgerDownload.headers['content-disposition'], 'attachment; filename="conferencia-contabil-notas-orcamento.json"');
  assert.deepEqual(budgetInvoiceLedgerDownload.json(), budgetInvoiceLedger);
  const filteredInvoiceLedger = await get(`${budgetInvoiceLedgerPath}?exceptionStatus=MISSING&limit=1`, budgetApprover);
  assert.deepEqual(filteredInvoiceLedger.filters, { exceptionStatus: 'MISSING', cursor: null, limit: 1 });
  assert.equal(filteredInvoiceLedger.filteredCount, '0');
  assert.deepEqual(await get(`${budgetInvoiceLedgerPath}?exceptionStatus=MISSING&limit=1&download=1`, budgetApprover), filteredInvoiceLedger);
  const budgetPeriodUsagePath = '/api/budget/period-usage';
  const budgetPeriodUsageQuery = new URLSearchParams({ period: date, currency: 'BRL' });
  await get(`${budgetPeriodUsagePath}?${budgetPeriodUsageQuery}`, requester, 403);
  const budgetPeriodUsage = await get(`${budgetPeriodUsagePath}?${budgetPeriodUsageQuery}`, budgetApprover);
  assert.ok(BigInt(budgetPeriodUsage.currencies[0].committedMinor) >= 1200n);
  assert.deepEqual(await get(`${budgetPeriodUsagePath}/export?${budgetPeriodUsageQuery}`, budgetApprover),
    { schemaVersion: 1, ...budgetPeriodUsage });
  const budgetCenterQuery = `${budgetPeriodUsageQuery}&byCenter=1`;
  const budgetCenterUsage = await get(`${budgetPeriodUsagePath}?${budgetCenterQuery}`, budgetApprover);
  assert.deepEqual(budgetCenterUsage.currencies, budgetPeriodUsage.currencies);
  const budgetCenterCode = budgetCenterUsage.centers[0].costCenterCode;
  const selectedBudgetCenterQuery = `${budgetCenterQuery}&${new URLSearchParams({ costCenterCode: budgetCenterCode.toLowerCase() })}`;
  const selectedBudgetCenter = await get(`${budgetPeriodUsagePath}?${selectedBudgetCenterQuery}`, budgetApprover);
  assert.equal(selectedBudgetCenter.costCenterCode, budgetCenterCode);
  assert.equal(selectedBudgetCenter.centers.length, 1);
  assert.deepEqual(await get(`${budgetPeriodUsagePath}/export?${selectedBudgetCenterQuery}`, budgetApprover),
    { schemaVersion: 1, ...selectedBudgetCenter });
  const budgetComparisonQuery = `${selectedBudgetCenterQuery}&compareTo=2000-01`;
  const budgetComparison = await get(`${budgetPeriodUsagePath}?${budgetComparisonQuery}`, budgetApprover);
  assert.deepEqual(budgetComparison.comparison, { period: '2000-01', currencies: [], differences: selectedBudgetCenter.currencies,
    centers: [], centerDifferences: selectedBudgetCenter.centers });
  assert.deepEqual(await get(`${budgetPeriodUsagePath}/export?${budgetComparisonQuery}`, budgetApprover),
    { schemaVersion: 1, ...budgetComparison });
  await get(`${budgetPeriodUsagePath}?${budgetPeriodUsageQuery}&compareTo=${date}`, budgetApprover, 400);
  const budgetUsageExportPath = `${budgetUsagePath}/export`;
  await get(budgetUsageExportPath, requester, 403);
  const budgetUsageDownload = await app.inject({ url: budgetUsageExportPath, headers: { cookie: budgetApprover } });
  assert.equal(budgetUsageDownload.statusCode, 200, budgetUsageDownload.payload);
  assert.equal(budgetUsageDownload.headers['content-disposition'], 'attachment; filename="execucao-orcamentaria.json"');
  assert.equal(budgetUsageDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(budgetUsageDownload.json(), { schemaVersion: 1, ...budgetUsage });
  const budgetUsageFilter = 'status=COMMITTED&limit=1';
  const committedBudgetUsage = await get(`${budgetUsagePath}?${budgetUsageFilter}`, budgetApprover);
  assert.deepEqual(committedBudgetUsage.allocations.map(row => row.status), ['COMMITTED']);
  assert.deepEqual(committedBudgetUsage.totals, budgetUsage.totals);
  const budgetPurchaseId = committedBudgetUsage.allocations[0].purchaseId;
  const budgetSourceStatus = committedBudgetUsage.allocations[0].sourceMatches ? 'MATCHED' : 'DIVERGENT';
  const budgetSourceQuery = new URLSearchParams({ status: 'COMMITTED', purchaseId: budgetPurchaseId, sourceStatus: budgetSourceStatus, limit: '1' });
  const budgetSourcePage = await get(`${budgetUsagePath}?${budgetSourceQuery}`, budgetApprover);
  assert.deepEqual(budgetSourcePage.allocations, committedBudgetUsage.allocations);
  assert.deepEqual(budgetSourcePage.totals, budgetUsage.totals);
  assert.equal(budgetSourcePage.filteredCount, '1');
  assert.deepEqual(await get(`${budgetUsageExportPath}?${budgetSourceQuery}`, budgetApprover), { schemaVersion: 1,
    filters: { status: 'COMMITTED', purchaseId: budgetPurchaseId, sourceStatus: budgetSourceStatus, limit: 1 }, ...budgetSourcePage });
  const budgetSummaryQuery = `${budgetSourceQuery}&filteredSummary=1`;
  const budgetSummaryPage = await get(`${budgetUsagePath}?${budgetSummaryQuery}`, budgetApprover);
  assert.deepEqual(budgetSummaryPage.filteredSummary, [{ status: 'COMMITTED', allocationCount: '1',
    amountMinor: committedBudgetUsage.allocations[0].amountMinor, mismatchCount: '0' }]);
  assert.deepEqual(budgetSummaryPage.totals, budgetUsage.totals);
  assert.deepEqual((await get(`${budgetUsageExportPath}?${budgetSummaryQuery}`, budgetApprover)).filteredSummary,
    budgetSummaryPage.filteredSummary);
  const committedBudgetCursor = `${committedBudgetUsage.allocations[0].purchaseId}/${committedBudgetUsage.allocations[0].revision}`;
  const committedBudgetQuery = `${budgetUsageFilter}&cursor=${encodeURIComponent(committedBudgetCursor)}`;
  const committedBudgetNext = await get(`${budgetUsagePath}?${committedBudgetQuery}`, budgetApprover);
  assert.deepEqual(committedBudgetNext.allocations, []);
  assert.deepEqual(committedBudgetNext.totals, budgetUsage.totals);
  assert.deepEqual(await get(`${budgetUsageExportPath}?${committedBudgetQuery}`, budgetApprover), {
    schemaVersion: 1, filters: { status: 'COMMITTED', limit: 1, cursor: committedBudgetCursor }, ...committedBudgetNext,
  });
  const [budgetAllocation] = budgetUsage.allocations;
  const budgetDossierPath = `${budgetUsagePath}/purchases/${budgetAllocation.purchaseId}/revisions/${budgetAllocation.revision}`;
  await get(budgetDossierPath, requester, 403);
  assert.equal((await get(`${budgetDossierPath}/export`, requester, 403)).code, 'BUDGET_ACCESS_DENIED');
  const budgetDossier = await get(budgetDossierPath, budgetManager);
  assert.equal(budgetDossier.allocation.committedBy, 'horizonte-sp-approver');
  const budgetDossierDownload = await app.inject({ url: `${budgetDossierPath}/export`, headers: { cookie: budgetApprover } });
  assert.equal(budgetDossierDownload.statusCode, 200, budgetDossierDownload.payload);
  assert.equal(budgetDossierDownload.headers['content-disposition'], 'attachment; filename="dossie-alocacao-orcamentaria.json"');
  assert.equal(budgetDossierDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(budgetDossierDownload.json(), { schemaVersion: 1, ...budgetDossier });

  const acquired = await post(registrar, '/api/assets', {
    assetTag: 'EQ-019', name: 'Equipamento de teste', acquisitionDate: '2026-10-01', acquisitionAmountMinor: 10001,
    residualAmountMinor: 1000, usefulLifeMonths: 3,
  });
  assert.equal(acquired.statusCode, 201, acquired.payload);
  const assetUrl = `/api/assets/${acquired.json().asset.id}`;
  const activatedAsset = await post(assetManager, `${assetUrl}/actions/activate`, { effectiveDate: '2026-10-01', reason: 'Disponível para operação' });
  assert.equal(activatedAsset.statusCode, 200, activatedAsset.payload);
  const assetAcquisitionFilters = { acquiredFrom: '2026-10-01', acquiredTo: '2026-10-01', status: 'ACTIVE', q: 'EQ-019' };
  const assetAcquisitionQuery = new URLSearchParams(assetAcquisitionFilters);
  const assetAcquisitionRegistry = await get(`/api/assets?${assetAcquisitionQuery}`, registrar);
  assert.deepEqual(assetAcquisitionRegistry.assets.map(row => row.id), [acquired.json().asset.id]);
  assert.deepEqual(assetAcquisitionRegistry.acquisitionSummary, [
    { currency: 'BRL', assetCount: '1', acquisitionAmountMinor: '10001', residualAmountMinor: '1000' },
  ]);
  assert.deepEqual(await get(`/api/assets/export?${assetAcquisitionQuery}`, registrar),
    { schemaVersion: 1, filters: assetAcquisitionFilters, truncated: false, ...assetAcquisitionRegistry });
  await get('/api/assets?acquiredTo=2026-02-30', registrar, 400);
  const assetPurchaseQuery = new URLSearchParams({ purchaseId: linkedPurchase.id, invoiceId: bill.invoiceId, sku: 'CAIXA' });
  const assetPurchasePath = `${assetUrl}/acquisition/purchase-preview?${assetPurchaseQuery}`;
  await get(assetPurchasePath, registrar, 403);
  const assetPurchasePreview = await get(assetPurchasePath, assetManager);
  assert.ok(assetPurchasePreview.source.ledgerEntryId);
  assert.deepEqual(assetPurchasePreview.blockers, ['PURCHASE_INVENTORY_RECLASSIFICATION_REQUIRED', 'AMOUNT_MISMATCH', 'MULTIPLE_UNITS']);
  const assetPurchaseFile = await app.inject({ url: `${assetPurchasePath}&download=1`, headers: { cookie: assetManager } });
  assert.equal(assetPurchaseFile.statusCode, 200, assetPurchaseFile.payload);
  assert.equal(assetPurchaseFile.headers['content-disposition'], 'attachment; filename="previa-aquisicao-por-compra.json"');
  assert.equal(assetPurchaseFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(assetPurchaseFile.json(), assetPurchasePreview);
  const linksUrl = '/api/maintenance/asset-links';
  const fixedAssetId = acquired.json().asset.id;
  const linkRequested = await post(maintenancePlanner, linksUrl, {
    assetCode: 'MONT-01', fixedAssetId, action: 'link', reason: 'Identificação patrimonial conferida',
  });
  assert.equal(linkRequested.statusCode, 201, linkRequested.payload);
  const linkReviewPath = linksUrl + '/' + linkRequested.json().request.id + '/review';
  assert.equal((await post(maintenancePlanner, linkReviewPath, { decision: 'approve', reason: 'Tentativa sem alçada' })).statusCode, 403);
  const linkedAsset = await post(assetManager, linkReviewPath, { decision: 'approve', reason: 'Vínculo revisado pelo patrimônio' });
  assert.equal(linkedAsset.statusCode, 200, linkedAsset.payload);
  assert.equal(linkedAsset.json().request.status, 'APPROVED');
  const schedule = await app.inject({ url: `${assetUrl}/schedule`, headers: { cookie: assetManager } });
  assert.equal(schedule.statusCode, 200, schedule.payload);
  assert.deepEqual(schedule.json().schedule.periods.map(row => row.depreciationMinor), [3001, 3000, 3000]);
  assert.equal(schedule.json().schedule.projectedBookValueMinor, 1000);
  assert.ok((await get(adjustmentReviewPath, localAccountingManager)).adjustments.some(row => row.countId === count.id));
  const postingAccounts = [['6.45', 'Despesa de depreciação', 'EXPENSE'], ['1.45', 'Depreciação acumulada', 'ASSET'],
    ['1.46', 'Imobilizado', 'ASSET'], ['3.46', 'Capital integralizado', 'EQUITY'], ['6.46', 'Perdas em baixas', 'EXPENSE']];
  for (const [code, name, type] of postingAccounts) {
    const account = await post(localAccountingManager, accountsUrl, { code, name, type, postable: true, reason: 'Contas de depreciação do piloto' });
    assert.equal(account.statusCode, 201, account.payload);
  }
  const depreciationMonth = schedule.json().schedule.periods[0].period;
  const depreciationPath = `${assetUrl}/depreciation`;
  const requestedDepreciation = await post(assetManager, depreciationPath, {
    period: depreciationMonth, debitAccount: '6.45', creditAccount: '1.45', reason: 'Depreciação da primeira competência',
  });
  assert.equal(requestedDepreciation.statusCode, 201, requestedDepreciation.payload);
  const pendingDepreciationAgePath = `/api/assets/depreciation-coverage?period=${depreciationMonth}&minPendingDays=0&q=eq-019`;
  const pendingDepreciationAge = await get(pendingDepreciationAgePath, assetManager);
  assert.equal(pendingDepreciationAge.filters.minPendingDays, 0);
  assert.deepEqual(pendingDepreciationAge.assets.map(row => [row.assetId, row.status, row.reviewDays]), [[fixedAssetId, 'PENDING', '0']]);
  assert.deepEqual(await get(`${pendingDepreciationAgePath}&download=1`, assetManager), pendingDepreciationAge);
  const approvedDepreciation = await post(localAccountingManager, `${depreciationPath}/${requestedDepreciation.json().posting.id}/review`, {
    decision: 'approve', reason: 'Valor e contas conferidos',
  });
  assert.equal(approvedDepreciation.statusCode, 200, approvedDepreciation.payload);
  assert.equal(approvedDepreciation.json().posting.amountMinor, '3001');
  const depreciationCoveragePath = `/api/assets/depreciation-coverage?period=${depreciationMonth}&status=APPROVED`;
  await get(depreciationCoveragePath, budgetManager, 403);
  const depreciationCoverage = await get(depreciationCoveragePath, assetManager);
  assert.deepEqual((await get(pendingDepreciationAgePath, assetManager)).assets, []);
  const reviewedDepreciationAge = await get(`${depreciationCoveragePath}&reviewTiming=1&q=eq-019`, assetManager);
  assert.deepEqual(reviewedDepreciationAge.assets.map(row => [row.assetId, row.status, row.reviewDays]), [[fixedAssetId, 'APPROVED', '0']]);
  assert.equal(depreciationCoverage.assets.find(row => row.assetId === fixedAssetId).scheduledMinor, '3001');
  assert.deepEqual(await get(`${depreciationCoveragePath}&download=1`, assetManager), depreciationCoverage);
  const assetCoverageQuery = `${depreciationCoveragePath}&currency=BRL&q=eq-019`;
  const selectedAssetCoverage = await get(assetCoverageQuery, assetManager);
  assert.deepEqual(selectedAssetCoverage.assets.map(row => row.assetId), [fixedAssetId]);
  assert.equal(selectedAssetCoverage.filters.currency, 'BRL');
  assert.deepEqual(await get(`${assetCoverageQuery}&download=1`, assetManager), selectedAssetCoverage);
  const matchingDepreciationPath = `${depreciationCoveragePath}&amountState=MATCHED`;
  const matchingDepreciation = await get(matchingDepreciationPath, assetManager);
  assert.equal(matchingDepreciation.assets.find(row => row.assetId === fixedAssetId).amountDifferenceMinor, '0');
  assert.deepEqual(await get(`${matchingDepreciationPath}&download=1`, assetManager), matchingDepreciation);
  const depreciationRegistry = await get(depreciationPath, assetManager);
  const depreciationExportPath = `${depreciationPath}/export`;
  await get(depreciationExportPath, budgetManager, 403);
  const depreciationDownload = await app.inject({ url: depreciationExportPath, headers: { cookie: assetManager } });
  assert.equal(depreciationDownload.statusCode, 200, depreciationDownload.payload);
  assert.equal(depreciationDownload.headers['content-disposition'], 'attachment; filename="dossie-depreciacao-patrimonial.json"');
  assert.equal(depreciationDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(depreciationDownload.json(), { schemaVersion: 1, assetId: fixedAssetId, ...depreciationRegistry });
  const depreciationLedger = await get(`/api/accounting/ledger?period=${depreciationMonth}`, controller);
  assert.equal(depreciationLedger.entries.find(row => row.module === 'depreciation').lines.find(line => line.account === '1.45').creditMinor, '3001');
  const depreciationFilters = { period: depreciationMonth, status: 'APPROVED' };
  const depreciationQuery = new URLSearchParams(depreciationFilters);
  const scopedDepreciation = await get(`${depreciationPath}?${depreciationQuery}`, assetManager);
  assert.deepEqual(scopedDepreciation.postings.map(row => row.id), [approvedDepreciation.json().posting.id]);
  assert.deepEqual(await get(`${depreciationExportPath}?${depreciationQuery}`, assetManager), {
    schemaVersion: 1, assetId: fixedAssetId, filters: depreciationFilters, ...scopedDepreciation,
  });
  const depreciationCutoff = approvedDepreciation.json().posting.reviewedAt.slice(0, 10);
  const historicalDepreciationFilters = { ...depreciationFilters, asOf: depreciationCutoff };
  const historicalDepreciationQuery = new URLSearchParams(historicalDepreciationFilters);
  assert.deepEqual(await get(`${depreciationPath}?${historicalDepreciationQuery}`, assetManager),
    { ...scopedDepreciation, asOf: depreciationCutoff });
  assert.deepEqual(await get(`${depreciationExportPath}?${historicalDepreciationQuery}`, assetManager), {
    schemaVersion: 1, assetId: fixedAssetId, filters: historicalDepreciationFilters, ...scopedDepreciation, asOf: depreciationCutoff,
  });
  assert.equal((await get(`${depreciationPath}?asOf=2026-02-30`, assetManager, 400)).code, 'INVALID_ASSET_DEPRECIATION_CUTOFF');
  const depreciationPostingPath = `${depreciationPath}/${approvedDepreciation.json().posting.id}/export`;
  const depreciationPostingFile = await app.inject({ url: depreciationPostingPath, headers: { cookie: assetManager } });
  assert.equal(depreciationPostingFile.statusCode, 200, depreciationPostingFile.payload);
  assert.equal(depreciationPostingFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(depreciationPostingFile.json().posting, approvedDepreciation.json().posting);
  assert.deepEqual(depreciationPostingFile.json().ledgerEntry.lines, depreciationLedger.entries.find(row => row.module === 'depreciation').lines);
  assert.deepEqual(await get(`${depreciationPostingPath}?check=1`, assetManager), {
    ...depreciationPostingFile.json(), ledgerCheck: { status: 'MATCHED', differences: [] },
  });
  await get(depreciationPostingPath, budgetManager, 403);
  assert.equal((await get(`/api/accounting/reconciliation?period=${depreciationMonth}`, controller)).balanced, true);
  const acquisitionPath = `${assetUrl}/acquisition`;
  const requestedCapitalization = await post(assetManager, acquisitionPath, {
    sourceType: 'CAPITAL_CONTRIBUTION', sourceReference: 'APORTE-PAT-019', debitAccount: '1.46', creditAccount: '3.46',
    reason: 'Integralização documentada no piloto',
  });
  assert.equal(requestedCapitalization.statusCode, 201, requestedCapitalization.payload);
  const approvedCapitalization = await post(localAccountingManager, `${acquisitionPath}/${requestedCapitalization.json().posting.id}/review`, {
    decision: 'approve', reason: 'Documento de aporte conferido independentemente',
  });
  assert.equal(approvedCapitalization.statusCode, 200, approvedCapitalization.payload);
  assert.equal(approvedCapitalization.json().posting.amountMinor, '10001');
  const acquisitionReport = await get(acquisitionPath, assetManager);
  const historicalAcquisition = await get(`${acquisitionPath}?asOf=2000-01-01`, assetManager);
  assert.deepEqual(historicalAcquisition, { asOf: '2000-01-01', postings: [], truncated: false });
  assert.deepEqual(await get(`${acquisitionPath}/export?asOf=2000-01-01`, assetManager), {
    schemaVersion: 1, assetId: acquired.json().asset.id, filters: { asOf: '2000-01-01' }, ...historicalAcquisition,
  });
  assert.equal((await get(`${acquisitionPath}?asOf=2000-02-30`, assetManager, 400)).code, 'INVALID_ASSET_ACQUISITION_CUTOFF');
  await get(`${acquisitionPath}/export`, budgetManager, 403);
  const acquisitionDownload = await app.inject({ url: `${acquisitionPath}/export`, headers: { cookie: assetManager } });
  assert.equal(acquisitionDownload.statusCode, 200, acquisitionDownload.payload);
  assert.equal(acquisitionDownload.headers['content-disposition'], 'attachment; filename="dossie-aquisicao-patrimonial.json"');
  assert.equal(acquisitionDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(acquisitionDownload.json(), { schemaVersion: 1, assetId: fixedAssetId, ...acquisitionReport });
  const acquisitionMonth = approvedCapitalization.json().posting.acquisitionDate.slice(0, 7);
  const acquisitionLedger = await get(`/api/accounting/ledger?period=${acquisitionMonth}`, controller);
  assert.equal(acquisitionLedger.entries.find(row => row.module === 'asset_acquisition').lines.find(line => line.account === '1.46').debitMinor, '10001');
  assert.equal((await get(`/api/accounting/reconciliation?period=${acquisitionMonth}`, controller)).balanced, true);
  const retiredAsset = await post(assetManager, `${assetUrl}/actions/dispose`, { effectiveDate: '2026-11-10', reason: 'Baixa em teste' });
  assert.equal(retiredAsset.statusCode, 200, retiredAsset.payload);
  const assetDossierPath = `${assetUrl}/export`;
  const assetDossierFile = await app.inject({ url: assetDossierPath, headers: { cookie: assetManager } });
  assert.equal(assetDossierFile.statusCode, 200, assetDossierFile.payload);
  assert.equal(assetDossierFile.headers['content-disposition'], 'attachment; filename="dossie-cadastro-patrimonial.json"');
  assert.equal(assetDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(assetDossierFile.json(), { schemaVersion: 1, ...await get(assetUrl, assetManager) });
  assert.deepEqual(assetDossierFile.json().asset.history.map(row => row.action), ['create', 'activate', 'dispose']);
  await get(assetDossierPath, requester, 403);
  const disposedAssets = await get('/api/assets?status=DISPOSED', assetManager);
  assert.ok(disposedAssets.assets.some(row => row.id === fixedAssetId));
  assert.ok(disposedAssets.assets.every(row => row.status === 'DISPOSED'));
  assert.ok(!(await get('/api/assets?status=ACTIVE', registrar)).assets.some(row => row.id === fixedAssetId));
  assert.equal((await get('/api/assets?status=INVALID', assetManager, 400)).code, 'INVALID_ASSET_STATUS');
  await get('/api/assets?status=DISPOSED', requester, 403);
  const fixedAssetsExport = '/api/assets/export?status=DISPOSED';
  await get(fixedAssetsExport, requester, 403);
  const fixedAssetsDownload = await app.inject({ url: fixedAssetsExport, headers: { cookie: assetManager } });
  assert.equal(fixedAssetsDownload.statusCode, 200, fixedAssetsDownload.payload);
  assert.equal(fixedAssetsDownload.headers['content-disposition'], 'attachment; filename="cadastro-patrimonial.json"');
  assert.equal(fixedAssetsDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fixedAssetsDownload.json(), { schemaVersion: 1, filters: { status: 'DISPOSED' },
    ...disposedAssets, truncated: false });
  const matchingFixedAssets = await get('/api/assets?status=DISPOSED&q=eq-019', assetManager);
  const assetPageFilters = { status: 'DISPOSED', q: 'eq-019', currency: matchingFixedAssets.assets[0].currency };
  const fixedAssetQuery = new URLSearchParams({ ...assetPageFilters, limit: '1' });
  const fixedAssetPage = await get(`/api/assets?${fixedAssetQuery}`, assetManager);
  assert.deepEqual(fixedAssetPage, { ...matchingFixedAssets, total: '1', nextCursor: null, truncated: false });
  assert.deepEqual(await get(`/api/assets/export?${fixedAssetQuery}`, assetManager),
    { schemaVersion: 1, filters: { ...assetPageFilters, limit: 1 }, ...fixedAssetPage });
  assert.deepEqual(matchingFixedAssets.assets.map(row => row.id), [fixedAssetId]);
  assert.deepEqual(await get(`${fixedAssetsExport}&q=eq-019`, assetManager),
    { schemaVersion: 1, filters: { status: 'DISPOSED', q: 'eq-019' }, ...matchingFixedAssets, truncated: false });
  assert.equal((await get('/api/assets?q=%00', assetManager, 400)).code, 'INVALID_ASSET_SEARCH');
  const disposalPath = `${assetUrl}/disposal`;
  const saleDisposalQuery = new URLSearchParams({ saleId: refunded.id, invoiceId: 'FAT-1', shipmentId: 'EXP-1', sku: 'CAIXA' });
  const saleDisposalPath = `${disposalPath}/sale-preview?${saleDisposalQuery}`;
  await get(saleDisposalPath, requester, 403);
  const saleDisposalPreview = await get(saleDisposalPath, assetManager);
  assert.equal(saleDisposalPreview.asset.carryingMinor, '7000');
  assert.equal(saleDisposalPreview.source.invoiceId, 'FAT-1');
  assert.ok(saleDisposalPreview.blockers.includes('DISPOSAL_REVENUE_NOT_LINKED'));
  const saleDisposalDownload = await app.inject({ url: `${saleDisposalPath}&download=1`, headers: { cookie: localAccountingManager } });
  assert.equal(saleDisposalDownload.statusCode, 200, saleDisposalDownload.payload);
  assert.equal(saleDisposalDownload.headers['content-disposition'], 'attachment; filename="previa-alienacao-patrimonial.json"');
  assert.deepEqual(saleDisposalDownload.json(), saleDisposalPreview);
  const lossDisposalPath = `${disposalPath}/preview`;
  await get(lossDisposalPath, requester, 403);
  const lossDisposalPreview = await get(lossDisposalPath, assetManager);
  assert.equal(lossDisposalPreview.status, 'BASIS_READY');
  assert.equal(lossDisposalPreview.carryingMinor, '7000');
  assert.equal(lossDisposalPreview.lossAccountRequired, true);
  const lossDisposalDownload = await app.inject({ url: `${lossDisposalPath}?download=1`, headers: { cookie: assetManager } });
  assert.equal(lossDisposalDownload.headers['content-disposition'], 'attachment; filename="previa-baixa-sem-receita.json"');
  assert.deepEqual(lossDisposalDownload.json(), lossDisposalPreview);
  const disposalDraft = await post(assetManager, disposalPath, { lossAccount: '6.46', reason: 'Baixa do ativo sem receita no piloto' });
  assert.equal(disposalDraft.statusCode, 201, disposalDraft.payload);
  assert.equal(disposalDraft.json().posting.carryingMinor, '7000');
  const approvedDisposal = await post(localAccountingManager, `${disposalPath}/${disposalDraft.json().posting.id}/review`, {
    decision: 'approve', reason: 'Custo, depreciação acumulada e perda conferidos',
  });
  assert.equal(approvedDisposal.statusCode, 200, approvedDisposal.payload);
  assert.equal((await get(lossDisposalPath, assetManager)).status, 'POSTED');
  const disposalReport = await get(disposalPath, assetManager);
  await get(`${disposalPath}/export`, budgetManager, 403);
  const disposalDownload = await app.inject({ url: `${disposalPath}/export`, headers: { cookie: assetManager } });
  assert.equal(disposalDownload.statusCode, 200, disposalDownload.payload);
  assert.equal(disposalDownload.headers['content-disposition'], 'attachment; filename="dossie-baixa-patrimonial.json"');
  assert.equal(disposalDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(disposalDownload.json(), { schemaVersion: 1, assetId: fixedAssetId, ...disposalReport });
  const disposalHistoricalQuery = 'asOf=2000-01-01&status=PENDING';
  const disposalHistorical = await get(`${disposalPath}?${disposalHistoricalQuery}`, assetManager);
  assert.deepEqual(disposalHistorical, { asOf: '2000-01-01', postings: [], truncated: false });
  assert.deepEqual(await get(`${disposalPath}/export?${disposalHistoricalQuery}`, assetManager), {
    schemaVersion: 1, assetId: fixedAssetId, filters: { asOf: '2000-01-01', status: 'PENDING' }, ...disposalHistorical,
  });
  assert.equal((await get(`${disposalPath}/export?asOf=2000-02-30`, assetManager, 400)).code, 'INVALID_ASSET_DISPOSAL_CUTOFF');
  for (const [path, approved] of [[depreciationPath, approvedDepreciation], [acquisitionPath, approvedCapitalization], [disposalPath, approvedDisposal]]) {
    const filteredPostings = await get(`${path}?status=APPROVED`, assetManager);
    assert.ok(filteredPostings.postings.some(row => row.id === approved.json().posting.id));
    assert.ok(filteredPostings.postings.every(row => row.status === 'APPROVED'));
    assert.ok(!(await get(`${path}?status=PENDING`, assetManager)).postings.some(row => row.id === approved.json().posting.id));
    assert.deepEqual(await get(`${path}/export?status=APPROVED`, assetManager),
      { schemaVersion: 1, assetId: fixedAssetId, filters: { status: 'APPROVED' }, ...filteredPostings });
    assert.equal((await get(`${path}/export?status=INVALID`, assetManager, 400)).code, 'INVALID_ASSET_POSTING_STATUS');
  }
  const disposalLedger = await get('/api/accounting/ledger?period=2026-11', controller);
  for (const [path, response, ledger, module, filename] of [
    [acquisitionPath, approvedCapitalization, acquisitionLedger, 'asset_acquisition', 'aquisicao'],
    [disposalPath, approvedDisposal, disposalLedger, 'asset_disposal', 'baixa'],
  ]) {
    const posting = response.json().posting;
    const url = `${path}/${posting.id}/export`;
    await get(url, budgetManager, 403);
    const download = await app.inject({ url, headers: { cookie: assetManager } });
    assert.equal(download.statusCode, 200, download.payload);
    assert.equal(download.headers['content-disposition'], `attachment; filename="dossie-lancamento-${filename}.json"`);
    assert.equal(download.headers['cache-control'], 'private, no-store');
    const dossier = download.json();
    assert.equal(dossier.schemaVersion, 1);
    assert.deepEqual(dossier.posting, posting);
    assert.equal(dossier.ledgerEntry.id, posting.postedEntryId);
    assert.deepEqual(dossier.ledgerEntry.lines, ledger.entries.find(row => row.module === module).lines);
    assert.deepEqual(await get(`${url}?check=1`, assetManager), {
      ...dossier, ledgerCheck: { status: 'MATCHED', differences: [] },
    });
  }
  assert.equal(disposalLedger.entries.find(row => row.module === 'asset_disposal').lines.find(line => line.account === '1.46').creditMinor, '10001');
  assert.equal((await get('/api/accounting/reconciliation?period=2026-11', controller)).balanced, true);
  const discontinued = await app.inject({ url: `${assetUrl}/schedule`, headers: { cookie: registrar } });
  assert.equal(discontinued.json().schedule.periods.length, 1);
  const assetScheduleExportPath = `${assetUrl}/schedule/export`;
  await get(assetScheduleExportPath, requester, 403);
  const assetScheduleDownload = await app.inject({ url: assetScheduleExportPath, headers: { cookie: registrar } });
  assert.equal(assetScheduleDownload.statusCode, 200, assetScheduleDownload.payload);
  assert.equal(assetScheduleDownload.headers['content-disposition'], 'attachment; filename="cronograma-depreciacao.json"');
  assert.equal(assetScheduleDownload.headers['cache-control'], 'private, no-store');
  assert.equal(assetScheduleDownload.json().schemaVersion, 1);
  assert.equal(assetScheduleDownload.json().asset.id, fixedAssetId);
  assert.equal(assetScheduleDownload.json().asset.status, 'DISPOSED');
  assert.deepEqual(assetScheduleDownload.json().schedule, discontinued.json().schedule);
  const disposedLink = await app.inject({ url: linksUrl + '?assetCode=MONT-01', headers: { cookie: technician } });
  assert.equal(disposedLink.json().links[0].fixedAssetStatus, 'DISPOSED');
  const assetLinksExportPath = `${linksUrl}/export?assetCode=MONT-01`;
  await get(assetLinksExportPath, requester, 403);
  const assetLinksDownload = await app.inject({ url: assetLinksExportPath, headers: { cookie: technician } });
  assert.equal(assetLinksDownload.statusCode, 200, assetLinksDownload.payload);
  assert.equal(assetLinksDownload.headers['content-disposition'], 'attachment; filename="vinculos-patrimoniais-manutencao.json"');
  assert.equal(assetLinksDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(assetLinksDownload.json(), { schemaVersion: 1, ...disposedLink.json(), filters: { assetCode: 'MONT-01', limit: 100 } });
  const approvedLinkRequests = await get(`${linksUrl}?assetCode=MONT-01&status=APPROVED`, technician);
  assert.ok(approvedLinkRequests.requests.some(row => row.fixedAssetId === fixedAssetId));
  assert.ok(approvedLinkRequests.requests.every(row => row.status === 'APPROVED'));
  assert.deepEqual(approvedLinkRequests.links, disposedLink.json().links);
  assert.deepEqual(await get(`${assetLinksExportPath}&status=APPROVED`, technician),
    { schemaVersion: 1, ...approvedLinkRequests, filters: { assetCode: 'MONT-01', limit: 100, status: 'APPROVED' } });
  assert.equal((await get(`${linksUrl}?status=INVALID`, technician, 400)).code, 'INVALID_MAINTENANCE_ASSET_LINK_STATUS');
  const detachRequested = await post(maintenancePlanner, linksUrl, {
    assetCode: 'MONT-01', fixedAssetId, action: 'detach', reason: 'Retirar vínculo após baixa',
  });
  assert.equal(detachRequested.statusCode, 201, detachRequested.payload);
  const detachedAsset = await post(assetManager, linksUrl + '/' + detachRequested.json().request.id + '/review', {
    decision: 'approve', reason: 'Encerramento do vínculo aprovado',
  });
  assert.equal(detachedAsset.statusCode, 200, detachedAsset.payload);

  const groupUrl = '/api/consolidation/groups';
  assert.equal((await app.inject({ url: groupUrl, headers: { cookie: controller } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/purchases', headers: { cookie: groupController } })).statusCode, 403);
  const groupList = await app.inject({ url: groupUrl, headers: { cookie: groupController } });
  assert.equal(groupList.statusCode, 200, groupList.payload);
  const groupId = groupList.json().groups[0].id;
  const reportGroup = await app.inject({ url: `${groupUrl}/${groupId}/trial-balance?period=${date}`, headers: { cookie: groupController } });
  assert.equal(reportGroup.statusCode, 200, reportGroup.payload);
  assert.deepEqual(reportGroup.json().report.entities.map(row => row.companyId).sort(), ['horizonte', 'vertice']);
  assert.ok(reportGroup.json().report.totals.some(row => row.currency === 'BRL'));
  const groupMapping = reportGroup.json().report.mappingCoverage;
  assert.ok(groupMapping.some(row => row.companyId === 'horizonte' && row.currency === 'BRL' && row.mappedRows > 0));
  assert.equal(groupMapping.reduce((total, row) => total + row.unmappedRows, 0), reportGroup.json().report.unmappedBalanceRows);
  const branchReviewPath = `${groupUrl}/${groupId}/branch-review?period=${date}`;
  await get(branchReviewPath, controller, 403);
  const groupBranchReview = await get(branchReviewPath, groupController);
  assert.deepEqual(groupBranchReview.companies.map(row => row.companyId), ['horizonte', 'vertice']);
  assert.ok(groupBranchReview.companies[0].branches.some(row => row.branchId === 'horizonte-sp' && BigInt(row.entryCount) > 0n));
  const groupBranchDownload = await app.inject({ url: `${branchReviewPath}&download=1`, headers: { cookie: groupController } });
  assert.equal(groupBranchDownload.statusCode, 200, groupBranchDownload.payload);
  assert.equal(groupBranchDownload.headers['content-disposition'], 'attachment; filename="conferencia-filiais-grupo.json"');
  assert.deepEqual(groupBranchDownload.json(), groupBranchReview);
  const branchIssuesPath = `${groupUrl}/${groupId}/branch-review/issues?period=${date}&companyId=horizonte&branchId=horizonte-sp`;
  const branchIssues = await get(branchIssuesPath, groupController);
  assert.equal(branchIssues.branchId, 'horizonte-sp');
  assert.ok(branchIssues.entries.every(row => row.issues.length > 0));
  assert.deepEqual(await get(`${branchIssuesPath}&download=1`, groupController), branchIssues);
  const filteredBranchIssues = await get(`${branchIssuesPath}&module=inexistente`, groupController);
  assert.equal(filteredBranchIssues.filters.module, 'inexistente');
  assert.deepEqual(filteredBranchIssues.entries, []);
  assert.deepEqual(await get(`${branchIssuesPath}&module=inexistente&download=1`, groupController), filteredBranchIssues);
  await get(branchIssuesPath, controller, 403);
  const mappingGapsPath = `${groupUrl}/${groupId}/mapping-gaps?period=${date}&companyId=horizonte&currency=BRL`;
  await get(mappingGapsPath, controller, 403);
  const mappingGaps = await get(mappingGapsPath, groupController);
  const horizonteMapping = groupMapping.find(row => row.companyId === 'horizonte' && row.currency === 'BRL');
  assert.equal(mappingGaps.totals.accountCount, String(horizonteMapping.unmappedRows));
  assert.equal(mappingGaps.totals.debitMinor, horizonteMapping.unmappedDebitMinor);
  assert.equal(mappingGaps.totals.creditMinor, horizonteMapping.unmappedCreditMinor);
  const mappingGapsDownload = await app.inject({ url: `${mappingGapsPath}&download=1`, headers: { cookie: groupController } });
  assert.equal(mappingGapsDownload.headers['content-disposition'], 'attachment; filename="contas-sem-equivalencia.json"');
  assert.equal(mappingGapsDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(mappingGapsDownload.json(), mappingGaps);
  const mappingAccountQuery = new URLSearchParams({ branchId: 'horizonte-sp', account: '%' });
  const emptyMappingAccount = await get(`${mappingGapsPath}&${mappingAccountQuery}`, groupController);
  assert.deepEqual(emptyMappingAccount.filters, { branchId: 'horizonte-sp', account: '%' });
  assert.equal(emptyMappingAccount.totals.accountCount, '0');
  assert.deepEqual(emptyMappingAccount.accounts, []);
  assert.deepEqual(await get(`${mappingGapsPath}&${mappingAccountQuery}&download=1`, groupController), emptyMappingAccount);
  const trialBalanceExport = `${groupUrl}/${groupId}/trial-balance/export?period=${date}`;
  await get(trialBalanceExport, controller, 403);
  const trialBalanceDownload = await app.inject({ url: trialBalanceExport, headers: { cookie: groupController } });
  assert.equal(trialBalanceDownload.statusCode, 200, trialBalanceDownload.payload);
  assert.equal(trialBalanceDownload.headers['content-disposition'], 'attachment; filename="balancete-consolidado.json"');
  assert.equal(trialBalanceDownload.headers['cache-control'], 'private, no-store');
  const { updatedAt, ...trialBalance } = trialBalanceDownload.json();
  const { updatedAt: reportUpdatedAt, ...expectedTrialBalance } = reportGroup.json().report;
  assert.ok(Date.parse(updatedAt) >= Date.parse(reportUpdatedAt));
  assert.deepEqual(trialBalance, { schemaVersion: 1, ...expectedTrialBalance });
  const groupPosition = (await get(`${groupUrl}/${groupId}/trial-balance?period=${date}&balances=1`, groupController)).report.position;
  assert.ok(groupPosition.accounts.length > 0);
  assert.ok(groupPosition.accounts.every(row => BigInt(row.openingMinor) + BigInt(row.movementMinor) === BigInt(row.closingMinor)));
  assert.deepEqual((await get(`${trialBalanceExport}&balances=1`, groupController)).position, groupPosition);
  const eliminationUrl = `${groupUrl}/${groupId}/elimination-preview`;
  const groupLines = await app.inject({ url: `${eliminationUrl}?period=${date}`, headers: { cookie: groupController } });
  assert.equal(groupLines.statusCode, 200, groupLines.payload);
  const eliminationExportPath = `${eliminationUrl}/export?period=${date}`;
  await get(eliminationExportPath, controller, 403);
  const eliminationDownload = await app.inject({ url: eliminationExportPath, headers: { cookie: groupController } });
  assert.equal(eliminationDownload.statusCode, 200, eliminationDownload.payload);
  assert.equal(eliminationDownload.headers['content-disposition'], 'attachment; filename="lancamentos-eliminacao-intercompanhia.json"');
  assert.equal(eliminationDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(eliminationDownload.json(), { schemaVersion: 1, ...groupLines.json() });
  const eliminationFilter = { currency: 'BRL', amountMinor: '9223372036854775807' };
  const eliminationQuery = new URLSearchParams({ period: date, ...eliminationFilter });
  const filteredElimination = await get(`${eliminationUrl}?${eliminationQuery}`, groupController, 200);
  assert.deepEqual(filteredElimination.filters, eliminationFilter);
  assert.deepEqual(filteredElimination.lines, []);
  assert.deepEqual(await get(`${eliminationUrl}/export?${eliminationQuery}`, groupController, 200),
    { schemaVersion: 1, ...filteredElimination });
  const twoLocalLines = groupLines.json().lines.filter(line => line.companyId === 'horizonte').slice(0, 2);
  assert.equal(twoLocalLines.length, 2);
  const [anchorLine] = twoLocalLines;
  const anchorQuery = new URLSearchParams({ period: date, anchorEntryId: anchorLine.entryId, anchorLineNumber: anchorLine.lineNumber });
  const anchoredElimination = await get(`${eliminationUrl}?${anchorQuery}`, groupController);
  assert.equal(anchoredElimination.anchor.entryId, anchorLine.entryId);
  assert.ok(anchoredElimination.lines.every(line => line.companyId !== anchorLine.companyId && line.currency === anchorLine.currency));
  assert.deepEqual(await get(`${eliminationUrl}/export?${anchorQuery}`, groupController), { schemaVersion: 1, ...anchoredElimination });
  const invalidElimination = await post(groupController, eliminationUrl, {
    period: date, lines: twoLocalLines.map(({ entryId, lineNumber }) => ({ entryId, lineNumber })),
  });
  assert.equal(invalidElimination.statusCode, 422, invalidElimination.payload);
  const groupReviewer = await login('horizonte-sp-group_reviewer');
  const bilateralPath = `${groupUrl}/${groupId}/reconciliations`;
  assert.equal((await app.inject({ url: '/api/purchases', headers: { cookie: groupReviewer } })).statusCode, 403);
  assert.equal((await app.inject({ url: `${bilateralPath}?period=${date}`, headers: { cookie: controller } })).statusCode, 403);
  assert.deepEqual(await get(`${bilateralPath}?period=${date}`, groupReviewer), { records: [], truncated: false });
  const reviewerCreate = await post(groupReviewer, bilateralPath, { period: date });
  assert.equal(reviewerCreate.statusCode, 403, reviewerCreate.payload);
  const bilateralRecordId = randomUUID();
  await pool.query(`INSERT INTO erp_intercompany_reconciliation (id, group_id, period, snapshot, evidence, reason, created_by)
    VALUES ($1, $2, $3::date, $4::jsonb, $5::jsonb, $6, $7)`, [
    bilateralRecordId, groupId, `${date}-01`, JSON.stringify({ currency: 'BRL', amountMinor: '9007199254740993' }),
    JSON.stringify([{ companyId: 'horizonte', reference: 'EVID-01' }, { companyId: 'vertice', reference: 'EVID-02' }]),
    'Registro sintético para testar o dossiê', 'horizonte-sp-group_controller',
  ]);
  const { records: [bilateralRecord] } = await get(`${bilateralPath}?period=${date}`, groupReviewer);
  assert.deepEqual(await get(`${bilateralPath}?period=${date}&status=DRAFT`, groupReviewer), { records: [bilateralRecord], truncated: false });
  assert.deepEqual(await get(`${bilateralPath}?period=${date}&status=APPROVED`, groupReviewer), { records: [], truncated: false });
  assert.equal((await get(`${bilateralPath}?period=${date}&status=INVALID`, groupReviewer, 400)).code, 'INVALID_INTERCOMPANY_RECONCILIATION_STATUS');
  await get(`${bilateralPath}?period=${date}&status=DRAFT`, controller, 403);
  const bilateralExportPath = `${bilateralPath}/${bilateralRecordId}/export`;
  await get(bilateralExportPath, controller, 403);
  await get(`${bilateralPath}/${randomUUID()}/export`, groupReviewer, 404);
  const bilateralDownload = await app.inject({ url: bilateralExportPath, headers: { cookie: groupReviewer } });
  assert.equal(bilateralDownload.statusCode, 200, bilateralDownload.payload);
  assert.equal(bilateralDownload.headers['content-disposition'], 'attachment; filename="dossie-conciliacao-intercompanhia.json"');
  assert.equal(bilateralDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(bilateralDownload.json(), { schemaVersion: 1, record: bilateralRecord });
  const bilateralComparisonPath = `${bilateralPath}/${bilateralRecordId}/comparison`;
  await get(bilateralComparisonPath, controller, 403);
  const bilateralComparison = await get(bilateralComparisonPath, groupReviewer);
  assert.deepEqual(bilateralComparison, { schemaVersion: 1, recordId: bilateralRecordId, recordStatus: 'DRAFT',
    comparisonStatus: 'UNAVAILABLE', recorded: bilateralRecord.snapshot, current: null });
  const bilateralComparisonDownload = await app.inject({
    url: `${bilateralComparisonPath}?download=1`, headers: { cookie: groupReviewer },
  });
  assert.equal(bilateralComparisonDownload.statusCode, 200, bilateralComparisonDownload.payload);
  assert.equal(bilateralComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-conciliacao-intercompanhia.json"');
  assert.equal(bilateralComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(bilateralComparisonDownload.json(), bilateralComparison);
  const detailedBilateralComparison = await get(`${bilateralComparisonPath}?detail=1`, groupReviewer);
  assert.deepEqual(detailedBilateralComparison, {
    ...bilateralComparison, differences: null, unavailableReason: 'INVALID_ELIMINATION_SELECTION',
  });
  assert.deepEqual(await get(`${bilateralComparisonPath}?detail=1&download=1`, groupReviewer), detailedBilateralComparison);
  const bilateralFilters = { period: date, status: 'DRAFT', evidenceReference: 'evid-02', recordId: bilateralRecordId };
  const bilateralQuery = new URLSearchParams(bilateralFilters);
  const bilateralScope = { records: [bilateralRecord], truncated: false };
  assert.deepEqual(await get(`${bilateralPath}?${bilateralQuery}`, groupReviewer), bilateralScope);
  assert.deepEqual(await get(`${bilateralPath}/export?${bilateralQuery}`, groupReviewer), {
    schemaVersion: 1, filters: bilateralFilters, ...bilateralScope,
  });
  await get(`${bilateralPath}/export?${bilateralQuery}`, controller, 403);
  const bilateralCurrencyQuery = `period=${date}&currency=BRL&limit=1`;
  const bilateralAmountQuery = `${bilateralCurrencyQuery}&minAmountMinor=${bilateralRecord.snapshot.amountMinor}&maxAmountMinor=${bilateralRecord.snapshot.amountMinor}`;
  const bilateralAmount = await get(`${bilateralPath}?${bilateralAmountQuery}`, groupReviewer);
  assert.deepEqual(bilateralAmount.records.map(row => row.id), [bilateralRecordId]);
  assert.deepEqual(await get(`${bilateralPath}/export?${bilateralAmountQuery}`, groupReviewer), { schemaVersion: 1,
    filters: { period: date, status: null, currency: 'BRL', limit: 1,
      minAmountMinor: bilateralRecord.snapshot.amountMinor, maxAmountMinor: bilateralRecord.snapshot.amountMinor }, ...bilateralAmount });
  const bilateralCurrencyPage = await get(`${bilateralPath}?${bilateralCurrencyQuery}`, groupReviewer);
  assert.equal(bilateralCurrencyPage.nextCursor, null);
  assert.deepEqual(bilateralCurrencyPage.summary, [
    { status: 'DRAFT', currency: 'BRL', count: '1', totalAmountMinor: '9007199254740993', unavailableValueCount: '0' },
  ]);
  const bilateralCurrencyExport = await get(`${bilateralPath}/export?${bilateralCurrencyQuery}`, groupReviewer);
  assert.equal(bilateralCurrencyExport.filters.currency, 'BRL');
  assert.deepEqual(bilateralCurrencyExport.summary, bilateralCurrencyPage.summary);
  const bilateralPendingQuery = `${bilateralCurrencyQuery}&minPendingHours=0`;
  assert.deepEqual(await get(`${bilateralPath}?${bilateralPendingQuery}`, groupReviewer), bilateralCurrencyPage);
  assert.deepEqual(await get(`${bilateralPath}/export?${bilateralPendingQuery}`, groupReviewer), {
    ...bilateralCurrencyExport, filters: { ...bilateralCurrencyExport.filters, minPendingHours: 0 },
  });
  const bilateralCutoff = bilateralRecord.createdAt.slice(0, 10);
  const historicBilateral = await get(`${bilateralPath}?period=${date}&asOf=${bilateralCutoff}`, groupReviewer);
  assert.deepEqual(historicBilateral.records, [bilateralRecord]);
  assert.equal(historicBilateral.asOf, bilateralCutoff);
  assert.deepEqual(await get(`${bilateralExportPath}?asOf=${bilateralCutoff}`, groupReviewer),
    { schemaVersion: 1, record: bilateralRecord, asOf: bilateralCutoff });
  await get(`${bilateralExportPath}?asOf=2000-01-01`, groupReviewer, 404);

  await expectPurchase(linkedCommand(treasury, 'pay', { invoiceId: 'NOTA-COM-VENCIMENTO', paymentId: 'P-EXTRATO', amountMinor: 2000 }));
  const bankUrl = '/api/bank/statements';
  const submittedStatement = { accountCode: 'TES-01', accountLabel: 'Conta de teste', entries: [
    { reference: 'LIMITE-INCORRETO', currency: 'BRL', amountMinor: 2001, direction: 'DEBIT', postedOn: '2026-12-20' },
    { reference: 'RETORNO-P-EXTRATO', currency: 'BRL', amountMinor: 2000, direction: 'DEBIT', postedOn: '2026-12-20' },
    { reference: 'RETORNO-RC-1', currency: 'BRL', amountMinor: refunded.receipts[0].amountMinor, direction: 'CREDIT', postedOn: '2026-12-20' },
    { reference: 'RETORNO-REEMB-1', currency: 'BRL', amountMinor: refunded.refunds[0].amountMinor, direction: 'DEBIT', postedOn: '2026-12-20' },
  ] };
  const bankPreviewPath = `${bankUrl}/import-preview`;
  assert.equal((await post(controller, bankPreviewPath, submittedStatement)).statusCode, 403);
  const preview = await post(treasury, bankPreviewPath, submittedStatement);
  assert.equal(preview.statusCode, 200, preview.payload);
  assert.equal(preview.json().ready, true);
  assert.deepEqual(preview.json().counts, { new: submittedStatement.entries.length, repeated: 0, conflict: 0 });
  assert.deepEqual((await get(`${bankUrl}?accountCode=TES-01`, controller)).entries, []);
  const receiptHistoryPath = `${bankUrl}/import-receipts`;
  const receiptHistoryQuery = '?accountCode=TES-01&limit=1';
  assert.deepEqual((await get(`${receiptHistoryPath}${receiptHistoryQuery}`, controller)).receipts, []);
  const statementImportKey = randomUUID();
  const bankImport = await post(treasury, bankUrl, submittedStatement, statementImportKey);
  assert.equal(bankImport.statusCode, 201, bankImport.payload);
  const bankEntries = bankImport.json().imported.entries;
  const bankNet = submittedStatement.entries.reduce((sum, entry) =>
    sum + (entry.direction === 'CREDIT' ? 1n : -1n) * BigInt(entry.amountMinor), 0n);
  const balancePath = `${bankUrl}/balance-check?accountCode=TES-01&currency=BRL&from=2026-12-20&to=2026-12-20&openingMinor=10001&declaredClosingMinor=${10001n + bankNet}`;
  const statementBalance = await get(balancePath, treasury);
  assert.equal(statementBalance.status, 'CONSISTENT');
  assert.equal(statementBalance.netMinor, String(bankNet));
  assert.equal(statementBalance.unmatchedCount, String(submittedStatement.entries.length));
  const statementBalanceDownload = await app.inject({ url: `${balancePath}&download=1`, headers: { cookie: controller } });
  assert.equal(statementBalanceDownload.headers['content-disposition'], 'attachment; filename="conferencia-saldo-extrato.json"');
  assert.deepEqual(statementBalanceDownload.json(), statementBalance);
  const balanceWithDaysPath = `${balancePath}&daily=1`;
  const balanceWithDays = await get(balanceWithDaysPath, controller);
  assert.deepEqual(balanceWithDays.dailyBalances.map(row => [row.postedOn, row.openingMinor, row.closingMinor, row.unmatchedCount]),
    [['2026-12-20', statementBalance.openingMinor, statementBalance.calculatedClosingMinor, statementBalance.unmatchedCount]]);
  assert.deepEqual(await get(`${balanceWithDaysPath}&download=1`, treasury), balanceWithDays);
  const statementCheckpointsPath = `${bankUrl}/balance-check/checkpoints`;
  const statementCheckpointsPayload = { accountCode: 'TES-01', currency: 'BRL', from: '2026-12-19', to: '2026-12-20',
    openingMinor: '10001', declaredClosingMinor: String(10001n + bankNet),
    checkpoints: [{ date: '2026-12-19', closingMinor: '10000' }, { date: '2026-12-20', closingMinor: String(10001n + bankNet) }] };
  const statementCheckpoints = await post(treasury, statementCheckpointsPath, statementCheckpointsPayload);
  assert.equal(statementCheckpoints.statusCode, 200, statementCheckpoints.payload);
  assert.equal(statementCheckpoints.headers['cache-control'], 'private, no-store');
  assert.deepEqual(statementCheckpoints.json().checkpointSummary, { compared: 2, consistent: 1, divergent: 1 });
  const checkpointExport = await post(controller, `${statementCheckpointsPath}?download=1`, statementCheckpointsPayload);
  assert.equal(checkpointExport.headers['content-disposition'], 'attachment; filename="conferencia-saldos-por-data.json"');
  assert.deepEqual(checkpointExport.json(), statementCheckpoints.json());
  const checkpointMovements = await post(treasury, statementCheckpointsPath, { ...statementCheckpointsPayload,
    checkpoints: [{ ...statementCheckpointsPayload.checkpoints[1], creditMinor: String(BigInt(statementBalance.creditMinor) + 1n),
      debitMinor: String(BigInt(statementBalance.debitMinor) + 1n) }] });
  assert.equal(checkpointMovements.statusCode, 200, checkpointMovements.payload);
  assert.deepEqual(checkpointMovements.json().checkpointSummary, { compared: 1, consistent: 1, divergent: 0 });
  assert.deepEqual(checkpointMovements.json().movementSummary, { compared: 1, consistent: 0, divergent: 1 });
  assert.equal(checkpointMovements.json().checkpoints[0].movements.creditDifferenceMinor, '-1');
  const bankEvidencePath = `${bankUrl}/balance-check/evidence`;
  const bankEvidencePayload = { ...statementCheckpointsPayload, sourceReference: 'EXTRATO-TES-01-PILOTO',
    checkpoints: [{ ...statementCheckpointsPayload.checkpoints[1], creditMinor: statementBalance.creditMinor,
      debitMinor: statementBalance.debitMinor }] };
  const bankEvidenceResponse = await post(treasury, bankEvidencePath, bankEvidencePayload);
  assert.equal(bankEvidenceResponse.statusCode, 201, bankEvidenceResponse.payload);
  const balanceEvidenceRecord = bankEvidenceResponse.json();
  assert.equal(balanceEvidenceRecord.report.movementSummary.consistent, 1);
  const bankEvidenceDetail = `${bankEvidencePath}/${balanceEvidenceRecord.id}`;
  await get(bankEvidenceDetail, remoteController, 404);
  const bankEvidenceReview = await post(controller, `${bankEvidenceDetail}/review`, { decision: 'approve', reason: 'Saldos e totais brutos conferidos' });
  assert.equal(bankEvidenceReview.statusCode, 200, bankEvidenceReview.payload);
  assert.equal(bankEvidenceReview.json().decision, 'approve');
  const bankEvidenceFile = await app.inject({ url: `${bankEvidenceDetail}?download=1`, headers: { cookie: controller } });
  assert.equal(bankEvidenceFile.headers['content-disposition'], 'attachment; filename="evidencia-saldo-extrato.json"');
  assert.deepEqual(bankEvidenceFile.json(), bankEvidenceReview.json());
  const bankEvidenceComparisonPath = `${bankEvidenceDetail}/comparison`;
  const balanceEvidenceComparison = await get(bankEvidenceComparisonPath, treasury);
  assert.equal(balanceEvidenceComparison.status, 'CURRENT');
  assert.deepEqual(balanceEvidenceComparison.changes, []);
  assert.deepEqual(await get(`${bankEvidenceComparisonPath}?download=1`, controller), balanceEvidenceComparison);
  await get(bankEvidenceComparisonPath, remoteController, 404);
  const bankEvidenceRegistryPath = `${bankEvidencePath}?accountCode=TES-01&currency=BRL&reviewStatus=APPROVED&limit=1`;
  const evidenceRegistry = await get(bankEvidenceRegistryPath, controller);
  assert.equal(evidenceRegistry.filteredCount, '1');
  assert.deepEqual(evidenceRegistry.reviewSummary, { pending: '0', approved: '1', rejected: '0' });
  assert.deepEqual(evidenceRegistry.evidence.map(row => row.id), [balanceEvidenceRecord.id]);
  const evidenceRegistryFile = await app.inject({ url: `${bankEvidenceRegistryPath}&download=1`, headers: { cookie: treasury } });
  assert.equal(evidenceRegistryFile.headers['content-disposition'], 'attachment; filename="registro-evidencias-saldo.json"');
  assert.deepEqual(evidenceRegistryFile.json(), evidenceRegistry);
  const historyCutoff = evidenceRegistry.evidence[0].reviewedAt.slice(0, 10);
  const historyRegistryPath = `${bankEvidenceRegistryPath}&asOf=${historyCutoff}`;
  const historyRegistry = await get(historyRegistryPath, controller);
  assert.deepEqual(historyRegistry.evidence, evidenceRegistry.evidence);
  assert.deepEqual(historyRegistry.reviewSummary, evidenceRegistry.reviewSummary);
  assert.equal(historyRegistry.filters.asOf, historyCutoff);
  assert.deepEqual(await get(`${historyRegistryPath}&download=1`, treasury), historyRegistry);
  const reviewWindowRegistryPath = `${historyRegistryPath}&reviewedFrom=${historyCutoff}&reviewedTo=${historyCutoff}&minReviewHours=0`;
  const reviewWindowRegistry = await get(reviewWindowRegistryPath, controller);
  assert.equal(reviewWindowRegistry.filteredCount, '1');
  assert.equal(reviewWindowRegistry.evidence[0].id, balanceEvidenceRecord.id);
  assert.match(reviewWindowRegistry.evidence[0].reviewHours, /^\d+$/);
  assert.equal(reviewWindowRegistry.filters.minReviewHours, 0);
  assert.deepEqual(await get(`${reviewWindowRegistryPath}&download=1`, treasury), reviewWindowRegistry);
  assert.deepEqual((await get(`${bankEvidenceRegistryPath}&asOf=2000-01-01`, treasury)).evidence, []);
  const registryValidityPath = `${bankEvidenceRegistryPath}&validity=1`;
  const registryValidity = await get(registryValidityPath, controller);
  assert.deepEqual(registryValidity.validitySummary, { current: 1, outdated: 0 });
  assert.deepEqual(registryValidity.evidence, [{ ...evidenceRegistry.evidence[0], validity: 'CURRENT' }]);
  assert.deepEqual(await get(`${registryValidityPath}&download=1`, treasury), registryValidity);
  assert.deepEqual((await get(registryValidityPath, remoteController)).validitySummary, { current: 0, outdated: 0 });
  await get(registryValidityPath, requester, 403);
  assert.equal((await get(`${bankEvidenceRegistryPath}&validity=0`, controller, 400)).code,
    'INVALID_BANK_BALANCE_EVIDENCE_VALIDITY');
  assert.equal((await post(requester, statementCheckpointsPath, statementCheckpointsPayload)).statusCode, 403);
  await get(balancePath, requester, 403);
  await get(balancePath, remoteController, 404);
  const originalImportReceipt = bankImport.json().imported.receipt;
  const receiptsSummaryQuery = `${receiptHistoryQuery}&summarize=1`;
  const receiptsSummary = await get(`${receiptHistoryPath}${receiptsSummaryQuery}`, controller);
  assert.equal(receiptsSummary.totals.receiptCount, '1');
  assert.equal(receiptsSummary.totals.insertedLineCount, String(originalImportReceipt.inserted));
  assert.equal(receiptsSummary.totals.unmatchedReceiptCount, '1');
  assert.deepEqual(await get(`${receiptHistoryPath}/export${receiptsSummaryQuery}`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', cursor: null, limit: 1, summarize: '1' }, ...receiptsSummary,
  });
  const bankOpeningPath = `${liquidityRecordPath}/bank-opening?accountCode=TES-01&baselineOn=2026-12-19&baselineMinor=7000`;
  await get(bankOpeningPath, requester, 403);
  const bankOpening = await get(bankOpeningPath, treasury);
  assert.equal(bankOpening.entryCount, '0');
  assert.equal(bankOpening.differenceMinor, '0');
  const bankOpeningDownload = await app.inject({ url: `${bankOpeningPath}&download=1`, headers: { cookie: controller } });
  assert.equal(bankOpeningDownload.statusCode, 200, bankOpeningDownload.payload);
  assert.equal(bankOpeningDownload.headers['content-disposition'], 'attachment; filename="conferencia-abertura-liquidez.json"');
  assert.deepEqual(bankOpeningDownload.json(), bankOpening);
  const reconciledBankOpening = await get(`${bankOpeningPath}&reconciliation=1`, treasury);
  const zeroReconciliationMovements = { entryCount: '0', creditMinor: '0', debitMinor: '0', netMinor: '0' };
  assert.deepEqual(reconciledBankOpening, { ...bankOpening, reconciliation: {
    matched: zeroReconciliationMovements, unmatched: zeroReconciliationMovements,
  } });
  assert.deepEqual(await get(`${bankOpeningPath}&reconciliation=1&download=1`, controller), reconciledBankOpening);
  const bankOpeningsPath = `${liquidityRecordPath}/bank-opening/accounts`;
  const bankOpeningsInput = { baselineOn: '2026-12-19', accounts: [{ accountCode: 'TES-01', baselineMinor: '7000' }] };
  const bankOpenings = await post(treasury, bankOpeningsPath, bankOpeningsInput);
  assert.equal(bankOpenings.statusCode, 200, bankOpenings.payload);
  assert.equal(bankOpenings.json().accounts[0].account.code, 'TES-01');
  assert.equal(bankOpenings.json().totals.calculatedOpeningMinor, bankOpening.calculatedOpeningMinor);
  const bankOpeningsDownload = await post(controller, `${bankOpeningsPath}?download=1`, bankOpeningsInput);
  assert.equal(bankOpeningsDownload.statusCode, 200, bankOpeningsDownload.payload);
  assert.equal(bankOpeningsDownload.headers['content-disposition'], 'attachment; filename="conferencia-abertura-liquidez.json"');
  assert.deepEqual(bankOpeningsDownload.json(), bankOpenings.json());
  const reconciledBankOpenings = await post(treasury, `${bankOpeningsPath}?download=1`, { ...bankOpeningsInput, reconciliation: '1' });
  assert.equal(reconciledBankOpenings.statusCode, 200, reconciledBankOpenings.payload);
  assert.deepEqual(reconciledBankOpenings.json().totals, bankOpenings.json().totals);
  assert.deepEqual(reconciledBankOpenings.json().accounts[0].reconciliation, reconciledBankOpening.reconciliation);
  assert.equal((await post(requester, bankOpeningsPath, bankOpeningsInput)).statusCode, 403);
  const entryDossierPath = `${bankUrl}/${bankEntries[0].id}`;
  const entryDossier = await get(entryDossierPath, controller);
  assert.equal(entryDossier.reconciliationStatus, 'UNMATCHED');
  assert.deepEqual(entryDossier.importReceipts, [{ id: originalImportReceipt.id, importedBy: originalImportReceipt.importedBy,
    importedAt: originalImportReceipt.importedAt, positions: [{ lineNumber: 1, status: 'NEW' }] }]);
  const entryDossierDownload = await app.inject({ url: `${entryDossierPath}/export`, headers: { cookie: treasury } });
  assert.equal(entryDossierDownload.headers['content-disposition'], 'attachment; filename="dossie-lancamento-bancario.json"');
  assert.equal(entryDossierDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(entryDossierDownload.json(), entryDossier);
  await get(entryDossierPath, requester, 403);
  assert.equal(originalImportReceipt.accountCode, 'TES-01');
  assert.equal(originalImportReceipt.inserted, submittedStatement.entries.length);
  assert.deepEqual((await post(treasury, bankUrl, submittedStatement, statementImportKey)).json().imported.receipt, originalImportReceipt);
  await get(receiptHistoryPath, requester, 403);
  const statementReceipts = await get(`${receiptHistoryPath}${receiptHistoryQuery}`, controller);
  const receiptDateUtc = new Date(originalImportReceipt.importedAt).toISOString().slice(0, 10);
  const receiptsInUtcDay = `${receiptHistoryQuery}&from=${receiptDateUtc}&to=${receiptDateUtc}`;
  assert.deepEqual(await get(`${receiptHistoryPath}${receiptsInUtcDay}`, controller), statementReceipts);
  assert.deepEqual(await get(`${receiptHistoryPath}/export${receiptsInUtcDay}`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', cursor: null, limit: 1, from: receiptDateUtc, to: receiptDateUtc },
    ...statementReceipts,
  });
  const receiptsWithReference = `${receiptsInUtcDay}&reference=limite-incorreto`;
  const matchingReceiptHistory = { ...statementReceipts, receipts: [{ ...statementReceipts.receipts[0], referenceMatchLineCount: '1' }] };
  assert.deepEqual(await get(`${receiptHistoryPath}${receiptsWithReference}`, controller), matchingReceiptHistory);
  assert.deepEqual(await get(`${receiptHistoryPath}/export${receiptsWithReference}`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', cursor: null, limit: 1, reference: 'limite-incorreto',
      from: receiptDateUtc, to: receiptDateUtc }, ...matchingReceiptHistory,
  });
  assert.deepEqual(statementReceipts.receipts, [{ ...originalImportReceipt, reconciliationStatus: 'UNMATCHED',
    unmatchedLineCount: String(submittedStatement.entries.length) }]);
  assert.equal(statementReceipts.nextCursor, null);
  const receiptDossierPath = `${receiptHistoryPath}/${originalImportReceipt.id}`;
  await get(receiptDossierPath, requester, 403);
  const receiptDossier = await get(receiptDossierPath, controller);
  assert.deepEqual(receiptDossier.receipt, originalImportReceipt);
  assert.equal(receiptDossier.lineEvidenceStatus, 'RECORDED');
  assert.ok(receiptDossier.lines.every(line => line.reconciliationStatus === 'UNMATCHED'));
  assert.deepEqual(receiptDossier.lines.map(line => [line.statementEntryId, line.status, line.amountMinor]),
    bankEntries.map(entry => [entry.id, 'NEW', String(entry.amountMinor)]));
  assert.deepEqual(await get(`${receiptDossierPath}/export`, controller), receiptDossier);
  const receiptIntegrity = await get(`${receiptDossierPath}?integrity=CONSISTENT`, controller);
  assert.deepEqual(receiptIntegrity.integritySummary, { consistent: bankEntries.length, divergent: 0, missing: 0 });
  assert.ok(receiptIntegrity.lines.every(line => line.integrity.status === 'CONSISTENT'));
  assert.deepEqual(await get(`${receiptDossierPath}/export?integrity=CONSISTENT`, controller), receiptIntegrity);
  const receiptSearch = '?reference=retorno-p-extrato&reconciliationStatus=UNMATCHED';
  const matchedReceiptLines = await get(`${receiptDossierPath}${receiptSearch}`, controller);
  assert.deepEqual(matchedReceiptLines.receipt, originalImportReceipt);
  assert.deepEqual(matchedReceiptLines.lines.map(line => line.reference), ['RETORNO-P-EXTRATO']);
  assert.deepEqual(matchedReceiptLines.reconciliationSummary, [
    { currency: 'BRL', direction: 'DEBIT', reconciliationStatus: 'UNMATCHED', count: '1', amountMinor: '2000' },
  ]);
  assert.deepEqual(await get(`${receiptDossierPath}/export${receiptSearch}`, controller), matchedReceiptLines);
  const originalReceiptLine = receiptDossier.lines[0];
  const receiptLineQuery = new URLSearchParams({ lineNumber: originalReceiptLine.lineNumber, statementEntryId: originalReceiptLine.statementEntryId, importStatus: 'NEW' });
  const filteredReceiptLine = await get(`${receiptDossierPath}?${receiptLineQuery}`, controller);
  assert.deepEqual(filteredReceiptLine.lines, [originalReceiptLine]);
  assert.equal(filteredReceiptLine.reconciliationSummary[0].amountMinor, originalReceiptLine.amountMinor);
  assert.deepEqual(await get(`${receiptDossierPath}/export?${receiptLineQuery}`, controller), filteredReceiptLine);
  assert.equal((await get(`${receiptDossierPath}?reference=%00`, controller, 400)).code, 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH');
  const receiptHistoryDownload = await app.inject({ url: `${receiptHistoryPath}/export${receiptHistoryQuery}`, headers: { cookie: controller } });
  assert.equal(receiptHistoryDownload.statusCode, 200, receiptHistoryDownload.payload);
  assert.equal(receiptHistoryDownload.headers['content-disposition'], 'attachment; filename="recibos-importacao-extratos.json"');
  assert.deepEqual(receiptHistoryDownload.json(), { schemaVersion: 1, filters: { accountCode: 'TES-01', cursor: null, limit: 1 },
    ...statementReceipts });
  const repeatedPreview = await post(treasury, bankPreviewPath, submittedStatement);
  assert.equal(repeatedPreview.statusCode, 200, repeatedPreview.payload);
  assert.deepEqual(repeatedPreview.json().counts, { new: 0, repeated: submittedStatement.entries.length, conflict: 0 });
  const wrongEntry = bankEntries.find(row => row.amountMinor === 2001);
  const correctEntry = bankEntries.find(row => row.amountMinor === 2000);
  const matchCandidatesPath = entry => `${bankUrl}/${entry.id}/match-candidates`;
  await get(matchCandidatesPath(correctEntry), treasury, 403);
  await get(matchCandidatesPath({ id: randomUUID() }), controller, 404);
  const purchaseCandidates = await get(matchCandidatesPath(correctEntry), controller);
  assert.equal(purchaseCandidates.matched, false);
  assert.ok(purchaseCandidates.candidates.some(row =>
    row.source === 'SUPPLIER_PAYMENT' && row.documentId === linkedPurchase.id && row.reference === 'P-EXTRATO'));
  const candidateCoverageQuery = new URLSearchParams({ asOf: '2027-01-31', documentId: linkedPurchase.id,
    invoiceId: 'NOTA-COM-VENCIMENTO', source: 'SUPPLIER_PAYMENT', candidateCoverage: '1' });
  const candidateCoverageReport = await get(`/api/bank/reconciliation-worklist?${candidateCoverageQuery}`, controller);
  const coveredPayment = candidateCoverageReport.lines.find(row => row.reference === 'P-EXTRATO');
  assert.equal(coveredPayment?.invoiceId, 'NOTA-COM-VENCIMENTO');
  assert.ok(BigInt(coveredPayment.candidateCount) >= 1n);
  assert.ok(['UNIQUE', 'MULTIPLE'].includes(coveredPayment.candidateState));
  const candidateCoverageExport = await get(`/api/bank/reconciliation-worklist/export?${candidateCoverageQuery}`, controller);
  assert.equal(candidateCoverageExport.filters.invoiceId, 'NOTA-COM-VENCIMENTO');
  assert.deepEqual(candidateCoverageExport.candidateSummary, candidateCoverageReport.candidateSummary);
  assert.deepEqual(candidateCoverageExport.lines, candidateCoverageReport.lines);
  const statementCoverageQuery = new URLSearchParams({ asOf: '2027-01-31', candidatePerspective: 'STATEMENT',
    receiptId: originalImportReceipt.id, reference: correctEntry.reference });
  const statementCoverageReport = await get(`/api/bank/reconciliation-worklist?${statementCoverageQuery}`, treasury);
  assert.ok(statementCoverageReport.lines.some(row => row.statementEntryId === correctEntry.id));
  const statementCoverageExport = await get(`/api/bank/reconciliation-worklist/export?${statementCoverageQuery}`, controller);
  assert.equal(statementCoverageExport.filters.candidatePerspective, 'STATEMENT');
  assert.deepEqual(statementCoverageExport.lines, statementCoverageReport.lines);
  const coveredDocuments = await get(`${matchCandidatesPath(correctEntry)}?through=2027-01-31`, controller);
  assert.equal(coveredDocuments.dateEvidence.through, '2027-01-31');
  assert.ok(coveredDocuments.candidates.some(row => row.reference === 'P-EXTRATO'));
  const linkedCandidate = coveredDocuments.candidates.find(row => row.reference === 'P-EXTRATO');
  assert.ok(Number.isInteger(linkedCandidate.daysFromStatement));
  const datePosition = ['BEFORE', 'SAME_DAY', 'AFTER'][Math.sign(linkedCandidate.daysFromStatement) + 1];
  const dateCandidateQuery = new URLSearchParams({ through: '2027-01-31', reference: 'P-EXTRATO', referenceMode: 'EXACT',
    documentId: linkedPurchase.id, datePosition });
  const dateCandidatePath = `${matchCandidatesPath(correctEntry)}?${dateCandidateQuery}`;
  const dateCandidate = await get(dateCandidatePath, controller);
  assert.equal(dateCandidate.dateEvidence.datePosition, datePosition);
  assert.deepEqual(dateCandidate.candidates, [linkedCandidate]);
  assert.deepEqual(await get(`${dateCandidatePath}&download=1`, controller), dateCandidate);
  assert.equal(statementCoverageReport.lines.find(row => row.statementEntryId === correctEntry.id).candidateCount,
    coveredDocuments.dateEvidence.candidateCount);
  const overlapPath = `/api/bank/reconciliation-worklist?${statementCoverageQuery}&candidateOverlap=ALL`;
  const overlap = await get(overlapPath, treasury);
  const overlapRow = overlap.lines.find(row => row.statementEntryId === correctEntry.id);
  assert.ok(['SHARED', 'EXCLUSIVE'].includes(overlapRow.candidateOverlap));
  assert.ok(BigInt(overlapRow.sharedCandidateCount) <= BigInt(overlapRow.candidateCount));
  const competingCandidatePath = `${matchCandidatesPath(correctEntry)}?through=2027-01-31&competingLines=1`;
  const competingCandidates = await get(competingCandidatePath, controller);
  assert.equal(String(competingCandidates.candidates.filter(row => row.competingLineCount !== '0').length),
    overlapRow.sharedCandidateCount);
  await get(competingCandidatePath, remoteController, 404);
  assert.equal((await get(`${matchCandidatesPath(correctEntry)}?competingLines=0`, controller, 400)).code,
    'INVALID_BANK_MATCH_CANDIDATE_COMPETING_LINES');
  const competingCandidateDownload = await app.inject({
    url: `${competingCandidatePath}&download=1`, headers: { cookie: controller },
  });
  assert.equal(competingCandidateDownload.headers['content-disposition'], 'attachment; filename="candidatos-conciliacao-bancaria.json"');
  assert.deepEqual(competingCandidateDownload.json(), competingCandidates);
  const sharedCandidates = await get(`${competingCandidatePath}&competition=SHARED`, controller);
  assert.equal(sharedCandidates.competition, 'SHARED');
  assert.deepEqual(sharedCandidates.candidates, competingCandidates.candidates.filter(row => row.competingLineCount !== '0'));
  assert.deepEqual(await get(`${competingCandidatePath}&competition=SHARED&download=1`, controller), sharedCandidates);
  const exclusiveCandidates = await get(`${competingCandidatePath}&competition=EXCLUSIVE`, controller);
  assert.equal(exclusiveCandidates.competition, 'EXCLUSIVE');
  assert.deepEqual(exclusiveCandidates.candidates, competingCandidates.candidates.filter(row => row.competingLineCount === '0'));
  const overlapExport = await get(overlapPath.replace('worklist?', 'worklist/export?'), controller);
  assert.equal(overlapExport.filters.candidateOverlap, 'ALL');
  assert.deepEqual(overlapExport.candidateOverlapSummary, overlap.candidateOverlapSummary);
  assert.deepEqual(overlapExport.lines, overlap.lines);
  const overlapAmountsPath = `${overlapPath}&candidateAmounts=1`;
  const overlapAmountsReport = await get(overlapAmountsPath, controller);
  const overlapAmountsFile = await get(overlapAmountsPath.replace('worklist?', 'worklist/export?'), controller);
  assert.equal(overlapAmountsFile.filters.candidateAmounts, '1');
  assert.deepEqual(overlapAmountsFile.candidateAmounts, overlapAmountsReport.candidateAmounts);
  assert.ok(overlapAmountsReport.candidateAmounts.some(row => row.kind === 'OVERLAP'
    && row.category === overlapRow.candidateOverlap && row.currency === overlapRow.currency
    && row.direction === overlapRow.direction && BigInt(row.amountMinor) >= BigInt(overlapRow.amountMinor)));
  assert.equal((await get(`${overlapPath}&candidateAmounts=0`, controller, 400)).code, 'INVALID_BANK_WORKLIST_CANDIDATE_AMOUNTS');
  const exactStatementDate = await get(`/api/bank/reconciliation-worklist/export?${statementCoverageQuery}&candidateMaxDays=0`, treasury);
  assert.equal(exactStatementDate.filters.candidateMaxDays, 0);
  const exactDateDocuments = await get(`${matchCandidatesPath(correctEntry)}?through=2027-01-31&maxDays=0`, controller);
  assert.equal(exactStatementDate.lines.find(row => row.statementEntryId === correctEntry.id).candidateCount,
    exactDateDocuments.dateEvidence.candidateCount);
  const candidateGapQuery = new URLSearchParams({ ...Object.fromEntries(statementCoverageQuery),
    reference: wrongEntry.reference, candidateMaxDays: '0', candidateGap: 'ALL' });
  const candidateGapPath = `/api/bank/reconciliation-worklist?${candidateGapQuery}`;
  const candidateGapReport = await get(candidateGapPath, treasury);
  assert.deepEqual(candidateGapReport.lines.map(row => [row.statementEntryId, row.candidateGap]),
    [[wrongEntry.id, 'NO_COMPATIBLE_DOCUMENT']]);
  assert.deepEqual(candidateGapReport.candidateGapSummary, { outsideWindow: '0', noCompatibleDocument: '1' });
  const candidateGapExport = await get(`/api/bank/reconciliation-worklist/export?${candidateGapQuery}`, controller);
  assert.deepEqual(candidateGapExport.lines, candidateGapReport.lines);
  assert.deepEqual(candidateGapExport.candidateGapSummary, candidateGapReport.candidateGapSummary);
  assert.equal(candidateGapExport.filters.candidateGap, 'ALL');
  assert.equal((await get(`/api/bank/reconciliation-worklist?${statementCoverageQuery}&candidateMaxDays=367`, treasury, 400)).code,
    'INVALID_BANK_WORKLIST_CANDIDATE_DATE_WINDOW');
  const candidateFilters = new URLSearchParams({ reference: 'p-extrato', documentId: linkedPurchase.id });
  const filteredCandidatesPath = `${matchCandidatesPath(correctEntry)}?${candidateFilters}`;
  assert.deepEqual((await get(filteredCandidatesPath, controller)).candidates.map(row => row.reference), ['P-EXTRATO']);
  candidateFilters.set('reference', 'P-EXTRATO');
  candidateFilters.set('referenceMode', 'EXACT');
  candidateFilters.set('source', 'SUPPLIER_PAYMENT');
  const exactDocumentCandidates = await get(`${matchCandidatesPath(correctEntry)}?${candidateFilters}`, controller);
  const datedBankCandidates = await get(`${matchCandidatesPath(correctEntry)}?${candidateFilters}&dateEvidence=1`, controller);
  assert.equal(datedBankCandidates.dateEvidence.statementOn, correctEntry.postedOn);
  assert.equal(datedBankCandidates.dateEvidence.candidateCount, '1');
  assert.ok(Number.isInteger(datedBankCandidates.candidates[0].daysFromStatement));
  assert.deepEqual(exactDocumentCandidates.candidates.map(row => [row.source, row.documentId, row.reference]),
    [['SUPPLIER_PAYMENT', linkedPurchase.id, 'P-EXTRATO']]);
  assert.equal(exactDocumentCandidates.matched, false);
  assert.equal((await get(`${matchCandidatesPath(correctEntry)}?documentId=invalid`, controller, 400)).code,
    'INVALID_BANK_MATCH_CANDIDATE_DOCUMENT');
  assert.deepEqual((await get(matchCandidatesPath(wrongEntry), controller)).candidates, []);
  for (const [reference, source] of [['RETORNO-RC-1', 'CUSTOMER_RECEIPT'], ['RETORNO-REEMB-1', 'CUSTOMER_REFUND']]) {
    const entry = bankEntries.find(row => row.reference === reference);
    const report = await get(matchCandidatesPath(entry), controller);
    assert.ok(report.candidates.some(row => row.source === source && row.documentId === refunded.id));
  }
  const matchingBankEntries = await get(`${bankUrl}?accountCode=TES-01&reference=p-extrato`, controller);
  assert.deepEqual(matchingBankEntries.entries.map(row => row.id), [correctEntry.id]);
  assert.deepEqual(matchingBankEntries.summary, [{ currency: 'BRL', direction: 'DEBIT', status: 'UNMATCHED', count: '1', amountMinor: '2000' }]);
  assert.deepEqual(matchingBankEntries.netByCurrency, [{ currency: 'BRL', netMinor: '-2000' }]);
  const agedBankQuery = 'accountCode=TES-01&reference=p-extrato&minimumPendingHours=0';
  const agedBank = await get(`${bankUrl}?${agedBankQuery}`, controller);
  assert.deepEqual(agedBank.entries.map(row => [row.id, row.pendingSince]), [[correctEntry.id, correctEntry.importedAt]]);
  assert.match(agedBank.entries[0].pendingHours, /^\d+$/);
  assert.deepEqual(await get(`${bankUrl}/export?${agedBankQuery}`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', reference: 'p-extrato', status: null, minimumPendingHours: 0 }, ...agedBank,
  });
  const nearestBankQuery = new URLSearchParams({ accountCode: 'TES-01', reference: 'p-extrato',
    nearDate: correctEntry.postedOn, maxDays: '0' });
  const nearestBankEntries = await get(`${bankUrl}?${nearestBankQuery}`, controller);
  assert.deepEqual(nearestBankEntries.entries.map(row => [row.id, row.daysFromReference]), [[correctEntry.id, 0]]);
  assert.deepEqual(await get(`${bankUrl}/export?${nearestBankQuery}`, controller), { schemaVersion: 1,
    filters: { accountCode: 'TES-01', reference: 'p-extrato', status: null, nearDate: correctEntry.postedOn, maxDays: 0 },
    ...nearestBankEntries });
  const accountMovementQuery = 'accountCode=TES-01&reference=p-extrato&accountTotals=1';
  const accountMovement = await get(`${bankUrl}?${accountMovementQuery}`, controller);
  assert.deepEqual(accountMovement.movementsByAccount, [{ accountCode: 'TES-01', currency: 'BRL', entryCount: '1',
    unmatchedCount: '1', creditMinor: '0', debitMinor: '2000', netMinor: '-2000' }]);
  assert.deepEqual(await get(`${bankUrl}/export?${accountMovementQuery}`, controller), { schemaVersion: 1,
    filters: { accountCode: 'TES-01', reference: 'p-extrato', status: null, accountTotals: '1' }, ...accountMovement });
  const exactBankFilters = 'currency=BRL&direction=DEBIT&amountMinor=2000&status=UNMATCHED';
  const byExactBankAmount = await get(`${bankUrl}?${exactBankFilters}`, controller);
  assert.ok(byExactBankAmount.entries.some(row => row.id === correctEntry.id));
  assert.ok(byExactBankAmount.entries.every(row => row.amountMinor === 2000 && row.direction === 'DEBIT' && row.currency === 'BRL'));
  assert.deepEqual(await get(`${bankUrl}/export?${exactBankFilters}`, controller), {
    schemaVersion: 1, filters: { accountCode: null, reference: null, status: 'UNMATCHED', currency: 'BRL', direction: 'DEBIT', amountMinor: '2000' },
    ...byExactBankAmount,
  });
  assert.deepEqual((await get(`${bankUrl}?reference=sem-essa-referencia`, controller)).entries, []);
  assert.equal((await get(`${bankUrl}?reference=%00`, controller, 400)).code, 'INVALID_BANK_STATEMENT_REFERENCE_SEARCH');
  await get(`${bankUrl}?reference=p-extrato`, requester, 403);
  const unmatched = await linkedCommand(controller, 'reconcile', { paymentId: 'P-EXTRATO', statementEntryId: wrongEntry.id });
  assert.equal(unmatched.statusCode, 409, unmatched.payload);
  const bankMatched = await expectPurchase(linkedCommand(controller, 'reconcile', { paymentId: 'P-EXTRATO', statementEntryId: correctEntry.id }));
  assert.deepEqual(await get(matchCandidatesPath(correctEntry), controller), {
    statementEntryId: correctEntry.id, matched: true, candidates: [], truncated: false,
  });
  const bankEvidence = bankMatched.payments.find(payment => payment.id === 'P-EXTRATO').reconciliation;
  assert.equal(bankEvidence.reference, `extrato:${correctEntry.id}`);
  const bankLinkAuditUrl = `${bankUrl}/${correctEntry.id}`;
  const checkedBankLink = await get(`${bankLinkAuditUrl}?auditLink=1`, controller);
  assert.equal(checkedBankLink.linkAudit.status, 'CONSISTENT');
  const linkRegistryQuery = 'accountCode=TES-01&reference=p-extrato&linkStatus=CONSISTENT';
  const linkRegistry = await get(`${bankUrl}?${linkRegistryQuery}`, controller);
  assert.deepEqual(linkRegistry.entries.map(row => [row.id, row.linkAudit]), [[correctEntry.id,
    { status: 'CONSISTENT', latestEventId: checkedBankLink.linkAudit.latestEventId }]]);
  assert.deepEqual(linkRegistry.linkAuditSummary, { consistent: '1', divergent: '0', noHistory: '0' });
  assert.deepEqual(await get(`${bankUrl}/export?${linkRegistryQuery}`, controller), { schemaVersion: 1,
    filters: { accountCode: 'TES-01', reference: 'p-extrato', status: null, linkStatus: 'CONSISTENT' }, ...linkRegistry });
  const checkedBankLinkExport = await get(`${bankLinkAuditUrl}/export?auditLink=1`, controller);
  assert.deepEqual(checkedBankLinkExport.linkAudit, checkedBankLink.linkAudit);
  const checkedBankDocument = await get(`${bankLinkAuditUrl}?auditDocument=1`, controller);
  assert.deepEqual(checkedBankDocument.documentAudit, { status: 'CONSISTENT', differences: [],
    document: { documentType: 'PURCHASE_PAYMENT', orderId: linkedPurchase.id, documentId: 'P-EXTRATO' } });
  assert.deepEqual(await get(`${bankLinkAuditUrl}/export?auditDocument=1`, controller), checkedBankDocument);
  await get(`${bankLinkAuditUrl}?auditLedger=1`, treasury, 403);
  const checkedBankLedger = await get(`${bankLinkAuditUrl}?auditLedger=1`, controller);
  assert.equal(checkedBankLedger.ledgerAudit.status, 'CONSISTENT');
  assert.deepEqual(checkedBankLedger.ledgerAudit.entry.accounts, ['BANK']);
  assert.equal(checkedBankLedger.ledgerAudit.entry.amountMinor, '2000');
  assert.deepEqual(await get(`${bankLinkAuditUrl}/export?auditLedger=1`, controller), checkedBankLedger);
  const ledgerCheckedQuery = 'accountCode=TES-01&reference=p-extrato&ledgerStatus=CONSISTENT';
  await get(`${bankUrl}?${ledgerCheckedQuery}`, treasury, 403);
  const ledgerCheckedRegistry = await get(`${bankUrl}?${ledgerCheckedQuery}`, controller);
  assert.deepEqual(ledgerCheckedRegistry.entries.map(row => row.ledgerAudit), [
    { status: 'CONSISTENT', entryId: checkedBankLedger.ledgerAudit.entry.id },
  ]);
  assert.equal(ledgerCheckedRegistry.ledgerAuditSummary.consistent, '1');
  assert.deepEqual(await get(`${bankUrl}/export?${ledgerCheckedQuery}`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', reference: 'p-extrato', status: null, ledgerStatus: 'CONSISTENT' },
    ...ledgerCheckedRegistry,
  });
  const bankHistoryActionQuery = '?auditLink=1&historyAction=UNMATCHED&historyLimit=1';
  const checkedHistory = await get(`${bankLinkAuditUrl}${bankHistoryActionQuery}`, controller);
  assert.deepEqual(checkedHistory.linkAudit, checkedBankLink.linkAudit);
  assert.deepEqual(checkedHistory.historyPage, { action: 'UNMATCHED', limit: 1, cursor: null, total: '0', nextCursor: null });
  assert.deepEqual(checkedHistory.reconciliationHistory, []);
  assert.deepEqual(await get(`${bankLinkAuditUrl}/export${bankHistoryActionQuery}`, controller), checkedHistory);
  assert.equal(bankEvidence.bankStatement.reference, 'RETORNO-P-EXTRATO');
  const matchedPurchasePayment = bankMatched.payments.find(payment => payment.id === 'P-EXTRATO');
  const purchaseBankQuery = new URLSearchParams({ invoiceId: matchedPurchasePayment.invoiceId });
  const purchaseBankPath = `/api/purchases/${linkedPurchase.id}/invoices/bank-coverage?${purchaseBankQuery}`;
  const purchaseBankCoverage = await get(purchaseBankPath, controller);
  const matchedBankRow = purchaseBankCoverage.records.find(row => row.paymentId === matchedPurchasePayment.id);
  assert.equal(matchedBankRow.status, 'MATCHED');
  assert.equal(matchedBankRow.statement.id, correctEntry.id);
  assert.deepEqual(matchedBankRow.issues, []);
  await get(purchaseBankPath, requester, 403);
  const purchaseBankFile = await app.inject({ url: `${purchaseBankPath}&download=1`, headers: { cookie: controller } });
  assert.equal(purchaseBankFile.statusCode, 200, purchaseBankFile.payload);
  assert.match(purchaseBankFile.headers['content-disposition'], /conferencia-bancaria-nota-compra\.json/);
  assert.deepEqual(purchaseBankFile.json(), purchaseBankCoverage);
  const pendingImportReceipts = await get(`${receiptHistoryPath}${receiptHistoryQuery}&reconciliationStatus=UNMATCHED`, controller);
  assert.equal(pendingImportReceipts.receipts[0].unmatchedLineCount, String(submittedStatement.entries.length - 1));
  assert.deepEqual((await get(`${receiptHistoryPath}${receiptHistoryQuery}&reconciliationStatus=MATCHED`, controller)).receipts, []);
  assert.deepEqual(await get(`${receiptHistoryPath}/export${receiptHistoryQuery}&reconciliationStatus=UNMATCHED`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', cursor: null, limit: 1, reconciliationStatus: 'UNMATCHED' }, ...pendingImportReceipts,
  });
  const reconciledReceipt = await get(`${receiptDossierPath}?reconciliationStatus=MATCHED`, controller);
  assert.deepEqual(reconciledReceipt.lines.map(line => [line.statementEntryId, line.status, line.reconciliationStatus]),
    [[correctEntry.id, 'NEW', 'MATCHED']]);
  assert.deepEqual(reconciledReceipt.reconciliationSummary, [
    { reconciliationStatus: 'MATCHED', currency: 'BRL', direction: 'DEBIT', count: '1', amountMinor: '2000' },
  ]);
  const bankRegistryQuery = '?accountCode=TES-01&status=MATCHED';
  const matchedBankRegistry = await get(`${bankUrl}${bankRegistryQuery}`, controller);
  assert.deepEqual(matchedBankRegistry.entries.map(row => row.id), [correctEntry.id]);
  assert.deepEqual(matchedBankRegistry.summary, [{ currency: 'BRL', direction: 'DEBIT', status: 'MATCHED', count: '1', amountMinor: '2000' }]);
  const matchedPurchaseSearch = `matchedOrderId=${linkedPurchase.id}&matchedDocumentType=PURCHASE_PAYMENT`;
  assert.deepEqual(await get(`${bankUrl}?${matchedPurchaseSearch}`, controller), matchedBankRegistry);
  assert.deepEqual(await get(`${bankUrl}/export?${matchedPurchaseSearch}`, controller), {
    schemaVersion: 1, filters: { accountCode: null, reference: null, status: null, matchedOrderId: linkedPurchase.id,
      matchedDocumentType: 'PURCHASE_PAYMENT' }, ...matchedBankRegistry,
  });
  const bankRegistryDateQuery = `${bankRegistryQuery}&from=2026-12-20&to=2026-12-20`;
  assert.deepEqual(await get(`${bankUrl}${bankRegistryDateQuery}`, controller), matchedBankRegistry);
  assert.deepEqual((await get(`${bankUrl}${bankRegistryQuery}&to=2026-12-19`, controller)).summary, []);
  const bankRegistryFile = await app.inject({ url: `${bankUrl}/export${bankRegistryQuery}`, headers: { cookie: controller } });
  assert.equal(bankRegistryFile.statusCode, 200, bankRegistryFile.payload);
  assert.equal(bankRegistryFile.headers['content-disposition'], 'attachment; filename="extratos-bancarios.json"');
  assert.deepEqual(bankRegistryFile.json(), { schemaVersion: 1, filters: { accountCode: 'TES-01', reference: null, status: 'MATCHED' },
    ...matchedBankRegistry });
  assert.deepEqual(await get(`${bankUrl}/export${bankRegistryDateQuery}`, controller), {
    schemaVersion: 1, filters: { accountCode: 'TES-01', reference: null, status: 'MATCHED', from: '2026-12-20', to: '2026-12-20' },
    ...matchedBankRegistry,
  });
  const bankPageQuery = '?accountCode=TES-01&from=2026-12-20&to=2026-12-20&limit=1';
  const bankFirstPage = await get(`${bankUrl}${bankPageQuery}`, controller);
  assert.equal(bankFirstPage.entries.length, 1);
  assert.ok(bankFirstPage.nextCursor);
  const bankPageTwoQuery = `${bankPageQuery}&cursor=${encodeURIComponent(bankFirstPage.nextCursor)}`;
  const bankSecondPage = await get(`${bankUrl}${bankPageTwoQuery}`, controller);
  assert.equal(bankSecondPage.entries.length, 1);
  assert.notEqual(bankFirstPage.entries[0].id, bankSecondPage.entries[0].id);
  assert.deepEqual(bankSecondPage.summary, bankFirstPage.summary);
  assert.deepEqual(bankSecondPage.netByCurrency, bankFirstPage.netByCurrency);
  const expectedBankNet = submittedStatement.entries.reduce((net, entry) =>
    net + BigInt(entry.amountMinor) * (entry.direction === 'CREDIT' ? 1n : -1n), 0n);
  assert.deepEqual(bankFirstPage.netByCurrency, [{ currency: 'BRL', netMinor: String(expectedBankNet) }]);
  assert.deepEqual(await get(`${bankUrl}/export${bankPageTwoQuery}`, controller), { schemaVersion: 1,
    filters: { accountCode: 'TES-01', reference: null, status: null, from: '2026-12-20', to: '2026-12-20', cursor: bankFirstPage.nextCursor, limit: 1 },
    ...bankSecondPage });
  const creditEntry = bankEntries.find(row => row.reference === 'RETORNO-RC-1');
  const settledSale = await saleAction(controller, 'reconcile', {
    receiptId: 'RC-1', statementEntryId: creditEntry.id, reason: 'Crédito da venda conferido no extrato',
  });
  assert.equal(settledSale.receipts[0].reconciliation.statementEntryId, creditEntry.id);
  assert.equal(settledSale.refunds.length, 1);
  const scopedExtract = await app.inject({ url: bankUrl, headers: { cookie: controller } });
  assert.equal(scopedExtract.json().entries.find(entry => entry.id === correctEntry.id).matchedPurchaseId, linkedPurchase.id);
  assert.equal(scopedExtract.json().entries.find(entry => entry.id === wrongEntry.id).matchedPurchaseId, null);
  assert.equal(scopedExtract.json().entries.find(entry => entry.id === creditEntry.id).matchedSaleId, refunded.id);
  const debitUndo = { paymentId: 'P-EXTRATO', statementEntryId: correctEntry.id, version: bankEvidence.version ?? 1,
    reason: 'Conferência identificou vínculo incorreto' };
  const reopenedPayment = await expectPurchase(linkedCommand(controller, 'unreconcile', debitUndo));
  const unlinkedPayment = reopenedPayment.payments.find(payment => payment.id === debitUndo.paymentId);
  assert.equal(unlinkedPayment.status, 'RECORDED');
  assert.equal(unlinkedPayment.reconciliationHistory[0].unmatchReason, debitUndo.reason);
  assert.deepEqual(reopenedPayment.journal, bankMatched.journal);
  const relinkedPayment = await expectPurchase(linkedCommand(controller, 'reconcile', { paymentId: 'P-EXTRATO', statementEntryId: correctEntry.id }));
  assert.equal(relinkedPayment.payments.find(payment => payment.id === 'P-EXTRATO').reconciliation.version, debitUndo.version + 1);
  const purchasePaymentPath = `/api/purchases/${linkedPurchase.id}/payments/export?paymentId=P-EXTRATO`;
  const purchasePaymentFile = await app.inject({ url: purchasePaymentPath, headers: { cookie: treasury } });
  assert.equal(purchasePaymentFile.statusCode, 200, purchasePaymentFile.payload);
  assert.equal(purchasePaymentFile.headers['content-disposition'], 'attachment; filename="dossie-pagamento-compra.json"');
  assert.equal(purchasePaymentFile.headers['cache-control'], 'private, no-store');
  const purchasePaymentReport = purchasePaymentFile.json();
  assert.deepEqual(purchasePaymentReport.payment, relinkedPayment.payments.find(payment => payment.id === 'P-EXTRATO'));
  assert.equal(purchasePaymentReport.registered.role, 'treasury');
  assert.equal(purchasePaymentReport.invoice.id, purchasePaymentReport.payment.invoiceId);
  assert.deepEqual(purchasePaymentReport.journal.map(row => row.id), [purchasePaymentReport.payment.journalId]);
  await get(purchasePaymentPath, otherBranch, 404);
  const purchaseInvoiceDossierPath = `/api/purchases/${linkedPurchase.id}/invoices/export?${new URLSearchParams({ invoiceId: purchasePaymentReport.invoice.id })}`;
  const purchaseInvoiceDossierFile = await app.inject({ url: purchaseInvoiceDossierPath, headers: { cookie: treasury } });
  assert.equal(purchaseInvoiceDossierFile.statusCode, 200, purchaseInvoiceDossierFile.payload);
  assert.equal(purchaseInvoiceDossierFile.headers['content-disposition'], 'attachment; filename="dossie-nota-compra.json"');
  assert.equal(purchaseInvoiceDossierFile.headers['cache-control'], 'private, no-store');
  const purchaseInvoiceDossier = purchaseInvoiceDossierFile.json();
  assert.equal(purchaseInvoiceDossier.schemaVersion, 1);
  assert.equal(purchaseInvoiceDossier.purchaseId, linkedPurchase.id);
  assert.deepEqual(purchaseInvoiceDossier.invoice, purchasePaymentReport.invoice);
  const purchaseInvoiceCoveragePath = `/api/purchases/${linkedPurchase.id}/invoices/payment-coverage?${new URLSearchParams({ invoiceId: purchasePaymentReport.invoice.id })}`;
  const purchaseInvoiceCoverage = await get(purchaseInvoiceCoveragePath, treasury);
  assert.deepEqual(purchaseInvoiceCoverage.coverage, purchaseInvoiceDossier.paymentCoverage);
  assert.equal(purchaseInvoiceCoverage.coverage.statementLinkedMinor, '2000');
  assert.equal(purchaseInvoiceCoverage.coverage.status, 'CONSISTENT');
  await get(purchaseInvoiceCoveragePath, otherBranch, 404);
  assert.ok(purchaseInvoiceDossier.payments.some(payment => payment.id === 'P-EXTRATO'));
  assert.ok(purchaseInvoiceDossier.journal.some(row => row.id === purchasePaymentReport.payment.journalId));
  assert.ok(purchaseInvoiceDossier.timeline.some(row => row.action === 'unreconcile' && row.targetId === 'P-EXTRATO'));
  await get(purchaseInvoiceDossierPath, otherBranch, 404);
  await get(`/api/purchases/${linkedPurchase.id}/invoices/export?invoiceId=NF-INEXISTENTE`, treasury, 404);
  assert.equal((await linkedCommand(controller, 'unreconcile', debitUndo)).statusCode, 409);
  const undoMatch = { receiptId: 'RC-1', statementEntryId: creditEntry.id, version: settledSale.receipts[0].reconciliation.version,
    reason: 'Vínculo de teste desfeito após conferência' };
  assert.equal((await sale(treasury, 'unreconcile', undoMatch)).statusCode, 403);
  const releasedCredit = await saleAction(controller, 'unreconcile', undoMatch);
  assert.equal(releasedCredit.receipts[0].reconciliation, undefined);
  assert.equal(releasedCredit.receipts[0].reconciliationHistory[0].unmatchReason, undoMatch.reason);
  assert.deepEqual(releasedCredit.journal, settledSale.journal);
  const relinked = await saleAction(controller, 'reconcile', { receiptId: 'RC-1', statementEntryId: creditEntry.id, reason: 'Vínculo refeito' });
  assert.equal(relinked.receipts[0].reconciliation.version, undoMatch.version + 1);
  assert.equal((await sale(controller, 'unreconcile', undoMatch)).statusCode, 409);
  const refundEntry = bankEntries.find(row => row.reference === 'RETORNO-REEMB-1');
  const refundLink = { refundId: 'REEMB-1', statementEntryId: refundEntry.id, reason: 'Débito do reembolso confirmado no extrato' };
  const settledRefund = await saleAction(controller, 'reconcile', refundLink);
  assert.equal(settledRefund.refunds[0].reconciliation.statementEntryId, refundEntry.id);
  assert.equal((await get(bankUrl, controller)).entries.find(row => row.id === refundEntry.id).matchedRefundId, 'REEMB-1');
  const matchedSalesSearch = `${bankUrl}?matchedOrderId=${refunded.id}&matchedDocumentType=`;
  assert.deepEqual((await get(`${matchedSalesSearch}SALE_RECEIPT`, controller)).entries.map(row => row.id), [creditEntry.id]);
  assert.deepEqual((await get(`${matchedSalesSearch}SALE_REFUND`, controller)).entries.map(row => row.id), [refundEntry.id]);
  const releasedRefund = await saleAction(controller, 'unreconcile', { ...refundLink, version: settledRefund.refunds[0].reconciliation.version });
  assert.equal(releasedRefund.refunds[0].reconciliation, undefined);
  assert.deepEqual((await get(`${matchedSalesSearch}SALE_REFUND`, controller)).entries, []);
  assert.equal(releasedRefund.refunds[0].reconciliationHistory[0].unmatchReason, refundLink.reason);
  assert.deepEqual(releasedRefund.journal, settledRefund.journal);
  for (const [entry, type, documentId, orderId, expectedActions] of [
    [correctEntry, 'PURCHASE_PAYMENT', 'P-EXTRATO', linkedPurchase.id, ['MATCHED', 'UNMATCHED', 'MATCHED']],
    [creditEntry, 'SALE_RECEIPT', 'RC-1', refunded.id, ['MATCHED', 'UNMATCHED', 'MATCHED']],
    [refundEntry, 'SALE_REFUND', 'REEMB-1', refunded.id, ['UNMATCHED', 'MATCHED']],
  ]) {
    const { reconciliationHistory } = await get(`${bankUrl}/${entry.id}`, treasury);
    assert.deepEqual(reconciliationHistory.map(event => event.action), expectedActions);
    assert.ok(reconciliationHistory.every(event => event.documentType === type && event.documentId === documentId
      && event.orderId === orderId && event.actorId === 'horizonte-sp-controller'));
    if (type === 'SALE_RECEIPT') {
      const receiptLedger = await get(`${bankUrl}/${entry.id}?auditLedger=1`, controller);
      assert.equal(receiptLedger.ledgerAudit.status, 'CONSISTENT');
      assert.equal(receiptLedger.ledgerAudit.entry.amountMinor, String(entry.amountMinor));
    }
  }
  const bankActivityPath = '/api/bank/reconciliation-events?accountCode=TES-01&action=UNMATCHED&currency=BRL&limit=1';
  await get(bankActivityPath, requester, 403);
  const bankActivity = await get(bankActivityPath, treasury);
  assert.equal(bankActivity.events.length, 1);
  assert.equal(bankActivity.events[0].action, 'UNMATCHED');
  assert.equal(bankActivity.truncated, true);
  assert.ok(bankActivity.summary.some(row => row.documentType === 'SALE_REFUND' && row.eventCount === '1'));
  const bankActivityDownload = await app.inject({ url: `${bankActivityPath}&download=1`, headers: { cookie: controller } });
  assert.equal(bankActivityDownload.statusCode, 200, bankActivityDownload.payload);
  assert.equal(bankActivityDownload.headers['content-disposition'], 'attachment; filename="trilha-conciliacao-bancaria.json"');
  assert.deepEqual(bankActivityDownload.json(), bankActivity);
  const bankTimingPath = `/api/bank/reconciliation-events?statementEntryId=${correctEntry.id}&firstMatchTiming=1&limit=1`;
  const bankTiming = await get(bankTimingPath, treasury);
  assert.equal(bankTiming.firstMatchTiming.length, 1);
  assert.equal(bankTiming.firstMatchTiming[0].accountCode, 'TES-01');
  assert.equal(bankTiming.firstMatchTiming[0].measuredCount, '1');
  assert.equal(bankTiming.firstMatchTiming[0].invalidChronologyCount, '0');
  assert.deepEqual(await get(`${bankTimingPath}&download=1`, controller), bankTiming);
  const bankFirstMatchPath = `${bankTimingPath}&minimumFirstMatchMinutes=0`;
  const bankFirstMatch = await get(bankFirstMatchPath, treasury);
  assert.deepEqual(bankFirstMatch.events.map(row => [row.action, row.isFirstMatch]), [['MATCHED', true]]);
  assert.match(bankFirstMatch.events[0].firstMatchMinutes, /^\d+$/);
  assert.deepEqual(await get(`${bankFirstMatchPath}&download=1`, controller), bankFirstMatch);
  const { documentType, orderId } = bankActivity.events[0];
  const orderActivityPath = `${bankActivityPath}&documentType=${documentType}&orderId=${orderId}`;
  const orderActivity = await get(orderActivityPath, treasury);
  assert.equal(orderActivity.filters.documentType, documentType);
  assert.equal(orderActivity.filters.orderId, orderId);
  assert.equal(orderActivity.events[0].id, bankActivity.events[0].id);
  const firstBankEvent = bankActivity.events[0];
  const bankDocumentQuery = new URLSearchParams({ documentId: firstBankEvent.documentId, reference: firstBankEvent.reference.toLowerCase() });
  const bankDocumentPath = `${bankActivityPath}&${bankDocumentQuery}`;
  const bankDocumentEvents = await get(bankDocumentPath, treasury);
  assert.equal(bankDocumentEvents.events[0].id, firstBankEvent.id);
  assert.equal(bankDocumentEvents.filters.documentId, firstBankEvent.documentId);
  assert.deepEqual(await get(`${bankDocumentPath}&download=1`, treasury), bankDocumentEvents);
  assert.deepEqual(await get(`${orderActivityPath}&download=1`, treasury), orderActivity);
  const repeatedUnmatches = await get(`${bankActivityPath}&minimumUnmatches=1`, treasury);
  assert.equal(repeatedUnmatches.filters.minimumUnmatches, 1);
  assert.ok(BigInt(repeatedUnmatches.events[0].entryUnmatchedEventCount) >= 1n);
  assert.deepEqual(repeatedUnmatches.summary, bankActivity.summary);
  assert.deepEqual(await get(`${bankActivityPath}&minimumUnmatches=1&download=1`, treasury), repeatedUnmatches);
  const debitActivity = await get(`${bankActivityPath}&direction=DEBIT`, treasury);
  assert.equal(debitActivity.filters.direction, 'DEBIT');
  assert.ok(debitActivity.events.length && debitActivity.events.every(event => event.direction === 'DEBIT'));
  assert.ok(debitActivity.activityByDirection.some(row => row.direction === 'DEBIT' && row.currency === 'BRL'
    && BigInt(row.unmatchedAmountMinor) > 0n));
  assert.deepEqual(await get(`${bankActivityPath}&direction=DEBIT&download=1`, treasury), debitActivity);
  const bankLineId = bankActivity.events[0].statementEntryId;
  const bankLinePath = `${bankActivityPath}&statementEntryId=${bankLineId.toUpperCase()}`;
  const bankLineActivity = await get(bankLinePath, treasury);
  assert.equal(bankLineActivity.filters.statementEntryId, bankLineId);
  assert.deepEqual(bankLineActivity.events.map(row => row.statementEntryId), [bankLineId]);
  assert.deepEqual(await get(`${bankLinePath}&download=1`, treasury), bankLineActivity);
  const saleSettlementPath = `/api/sales/${refunded.id}/settlements`;
  const commercialInvoicePath = `/api/sales/${refunded.id}/invoices/FAT-1/export`;
  const commercialLedgerPath = commercialInvoicePath.replace(/\/export$/, '/ledger');
  const commercialLedgerDetail = await get(`${commercialLedgerPath}?detail=1`, controller);
  assert.ok(commercialLedgerDetail.entries.length > 0);
  assert.ok(commercialLedgerDetail.entries.every(entry => entry.mismatchFields.length === 0));
  const commercialLedgerFilter = '?mismatchField=lines&limit=1';
  const commercialLedgerMismatch = await get(`${commercialLedgerPath}${commercialLedgerFilter}`, controller);
  assert.deepEqual(commercialLedgerMismatch.summary, commercialLedgerDetail.summary);
  assert.deepEqual(commercialLedgerMismatch.entries, []);
  assert.equal(commercialLedgerMismatch.filteredCount, 0);
  assert.deepEqual(await get(`${commercialLedgerPath}${commercialLedgerFilter}&download=1`, controller), commercialLedgerMismatch);
  const commercialLedgerBasis = commercialLedgerDetail.entries[0].expected;
  const commercialLedgerAccount = commercialLedgerBasis.lines[0].account;
  const commercialLedgerScope = new URLSearchParams({ period: commercialLedgerBasis.period, account: commercialLedgerAccount });
  const commercialScopedLedger = await get(`${commercialLedgerPath}?${commercialLedgerScope}`, controller);
  assert.ok(commercialScopedLedger.entries.some(row => row.sourceEntryId === commercialLedgerDetail.entries[0].sourceEntryId));
  assert.deepEqual(commercialScopedLedger.summary, commercialLedgerDetail.summary);
  assert.equal(commercialScopedLedger.filters.account, commercialLedgerAccount);
  assert.deepEqual(await get(`${commercialLedgerPath}?${commercialLedgerScope}&download=1`, controller), commercialScopedLedger);
  const invoiceBankCoveragePath = commercialInvoicePath.replace(/\/export$/, '/bank-coverage');
  await get(invoiceBankCoveragePath, warehouse, 403);
  const invoiceBankCoverage = await get(invoiceBankCoveragePath, treasury);
  assert.deepEqual(invoiceBankCoverage.records.map(row => [row.kind, row.id, row.status]),
    [['RECEIPT', 'RC-1', 'MATCHED'], ['REFUND', 'REEMB-1', 'UNMATCHED']]);
  const invoiceBankCoverageFile = await app.inject({ url: `${invoiceBankCoveragePath}?download=1`, headers: { cookie: treasury } });
  assert.equal(invoiceBankCoverageFile.headers['content-disposition'], 'attachment; filename="conferencia-bancaria-fatura.json"');
  assert.deepEqual(invoiceBankCoverageFile.json(), invoiceBankCoverage);
  const bankPostedDay = invoiceBankCoverage.records.find(row => row.statement)?.statement.postedOn;
  assert.ok(bankPostedDay);
  const bankPostedQuery = new URLSearchParams({ postedFrom: bankPostedDay, postedTo: bankPostedDay, limit: '1' });
  const datedInvoiceCoverage = await get(`${invoiceBankCoveragePath}?${bankPostedQuery}`, treasury);
  assert.equal(datedInvoiceCoverage.records[0].statement.postedOn, bankPostedDay);
  assert.deepEqual(datedInvoiceCoverage.summary, invoiceBankCoverage.summary);
  assert.deepEqual(await get(`${invoiceBankCoveragePath}?${bankPostedQuery}&download=1`, treasury), datedInvoiceCoverage);
  const datedInvoiceSummaryPath = `${invoiceBankCoveragePath}?${bankPostedQuery}&filteredSummary=1`;
  const datedInvoiceSummary = await get(datedInvoiceSummaryPath, treasury);
  assert.deepEqual(datedInvoiceSummary.filteredSummary, [{ kind: 'RECEIPT', status: 'MATCHED', count: 1,
    amountMinor: datedInvoiceCoverage.records[0].amountMinor }]);
  assert.deepEqual(datedInvoiceSummary.summary, invoiceBankCoverage.summary);
  assert.deepEqual(await get(`${datedInvoiceSummaryPath}&download=1`, treasury), datedInvoiceSummary);
  const receiptAmount = invoiceBankCoverage.records[0].amountMinor;
  const amountInvoicePath = `${invoiceBankCoveragePath}?kind=RECEIPT&minAmountMinor=${receiptAmount}&maxAmountMinor=${receiptAmount}&filteredSummary=1`;
  const amountInvoiceCoverage = await get(amountInvoicePath, treasury);
  assert.deepEqual(amountInvoiceCoverage.records.map(row => row.id), ['RC-1']);
  assert.deepEqual(amountInvoiceCoverage.filteredSummary, datedInvoiceSummary.filteredSummary);
  assert.deepEqual(amountInvoiceCoverage.summary, invoiceBankCoverage.summary);
  assert.deepEqual(await get(`${amountInvoicePath}&download=1`, treasury), amountInvoiceCoverage);
  const receiptBankCoverage = await get(`${invoiceBankCoveragePath}?kind=RECEIPT&limit=1`, treasury);
  assert.deepEqual(receiptBankCoverage.records.map(row => row.id), ['RC-1']);
  assert.deepEqual(await get(`${invoiceBankCoveragePath}?kind=RECEIPT&limit=1&download=1`, treasury), receiptBankCoverage);
  assert.equal((await get(`${invoiceBankCoveragePath}?issue=INVALID`, treasury, 400)).code, 'INVALID_SALES_INVOICE_BANK_FILTER');
  const commercialInvoiceFile = await app.inject({ url: commercialInvoicePath, headers: { cookie: treasury } });
  assert.equal(commercialInvoiceFile.statusCode, 200, commercialInvoiceFile.payload);
  assert.equal(commercialInvoiceFile.headers['content-disposition'], 'attachment; filename="dossie-fatura-comercial.json"');
  assert.equal(commercialInvoiceFile.headers['cache-control'], 'private, no-store');
  const commercialInvoiceDossier = commercialInvoiceFile.json();
  assert.equal(commercialInvoiceDossier.invoice.id, 'FAT-1');
  assert.deepEqual(commercialInvoiceDossier.receipts.map(row => row.id), ['RC-1']);
  assert.deepEqual(commercialInvoiceDossier.returns.map(row => row.id), ['DEV-1']);
  assert.deepEqual(commercialInvoiceDossier.refunds.map(row => row.id), ['REEMB-1']);
  assert.ok(commercialInvoiceDossier.journal.some(row => row.kind === 'INVOICE' && row.reference === 'FAT-1'));
  assert.ok(commercialInvoiceDossier.timeline.some(row => row.action === 'unreconcile' && row.targetType === 'REFUND'));
  await get(commercialInvoicePath, remoteController, 404);
  const commercialInvoiceLedger = commercialInvoicePath.replace(/\/export$/, '/ledger');
  await get(commercialInvoiceLedger, treasury, 403);
  await get(commercialInvoiceLedger, remoteController, 404);
  const commercialInvoiceReview = await get(commercialInvoiceLedger, controller);
  assert.equal(commercialInvoiceReview.status, 'MATCHED');
  assert.deepEqual(commercialInvoiceReview.summary, { matched: 4, missing: 0, extra: 0, mismatched: 0 });
  assert.deepEqual(commercialInvoiceReview.entries.map(row => row.kind), ['INVOICE', 'COLLECTION', 'RETURN', 'REFUND']);
  assert.deepEqual(await get(`${commercialInvoiceLedger}?download=1`, controller), commercialInvoiceReview);
  const salesPostingDate = commercialInvoiceReview.entries[0].expected.occurredAt.slice(0, 10);
  const salesPostingFilters = { kind: 'INVOICE', occurredFrom: salesPostingDate, occurredTo: salesPostingDate, evidenceSide: 'EXPECTED' };
  const salesPostingQuery = new URLSearchParams(salesPostingFilters);
  const salesPostingReview = await get(`${commercialInvoiceLedger}?${salesPostingQuery}`, controller);
  assert.deepEqual(salesPostingReview.entries, [commercialInvoiceReview.entries[0]]);
  assert.equal(salesPostingReview.filteredCount, 1);
  assert.deepEqual(salesPostingReview.summary, commercialInvoiceReview.summary);
  assert.deepEqual(await get(`${commercialInvoiceLedger}?${salesPostingQuery}&download=1`, controller), salesPostingReview);
  const matchedLedgerQuery = '?entryStatus=MATCHED&limit=1';
  const firstInvoiceLedgerPage = await get(`${commercialInvoiceLedger}${matchedLedgerQuery}`, controller);
  assert.equal(firstInvoiceLedgerPage.filteredCount, 4);
  assert.equal(firstInvoiceLedgerPage.entries.length, 1);
  const continuedInvoiceLedger = `${commercialInvoiceLedger}${matchedLedgerQuery}&cursor=${encodeURIComponent(firstInvoiceLedgerPage.nextCursor)}`;
  const secondInvoiceLedgerPage = await get(continuedInvoiceLedger, controller);
  assert.equal(secondInvoiceLedgerPage.entries[0].kind, 'COLLECTION');
  assert.deepEqual(secondInvoiceLedgerPage.summary, commercialInvoiceReview.summary);
  assert.deepEqual(await get(`${continuedInvoiceLedger}&download=1`, controller), secondInvoiceLedgerPage);
  const saleReceiptFile = await app.inject({ url: `${saleSettlementPath}/receipts/RC-1/export`, headers: { cookie: treasury } });
  assert.equal(saleReceiptFile.statusCode, 200, saleReceiptFile.payload);
  assert.equal(saleReceiptFile.headers['content-disposition'], 'attachment; filename="dossie-financeiro-venda.json"');
  assert.equal(saleReceiptFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(saleReceiptFile.json().settlement, relinked.receipts[0]);
  assert.equal(saleReceiptFile.json().registered.role, 'treasury');
  assert.deepEqual(saleReceiptFile.json().journal.map(row => row.kind), ['COLLECTION']);
  const saleRefundReport = await get(`${saleSettlementPath}/refunds/REEMB-1/export`, controller);
  assert.deepEqual(saleRefundReport.settlement, releasedRefund.refunds[0]);
  assert.deepEqual(saleRefundReport.journal.map(row => row.kind), ['REFUND']);
  await get(`${saleSettlementPath}/refunds/RC-1/export`, treasury, 404);
  await get(`${saleSettlementPath}/refunds/REEMB-1/export`, otherBranch, 404);
  const reconciliationExceptionsPath = '/api/sales/returns-review?currency=BRL&exception=RECONCILIATION_PENDING';
  const unsettledReturns = await get(reconciliationExceptionsPath, treasury);
  assert.equal(unsettledReturns.exception, 'RECONCILIATION_PENDING');
  assert.ok(unsettledReturns.returns.some(row => row.orderId === refunded.id && row.returnId === 'DEV-1'));
  const invoiceRefundWorklistPath = '/api/sales/invoice-refund-worklist';
  const invoiceRefundQuery = `?orderId=${refunded.id}&exception=RECONCILIATION_PENDING`;
  await get(invoiceRefundWorklistPath, warehouse, 403);
  const openInvoiceRefunds = await get(`${invoiceRefundWorklistPath}${invoiceRefundQuery}`, treasury);
  assert.equal(openInvoiceRefunds.invoices.length, 1);
  assert.equal(openInvoiceRefunds.invoices[0].orderId, refunded.id);
  assert.equal(openInvoiceRefunds.summary[0].invoiceCount, '1');
  assert.equal(openInvoiceRefunds.invoices[0].allocatedEligibleRefundMinor,
    openInvoiceRefunds.invoices[0].eligibleRefundMinor);
  assert.equal(openInvoiceRefunds.invoices[0].deferredEligibleRefundMinor, '0');
  assert.equal(openInvoiceRefunds.summary[0].partialAllocationInvoiceCount, '0');
  assert.equal(openInvoiceRefunds.summary[0].unknownCeilingInvoiceCount, '0');
  assert.equal(openInvoiceRefunds.summary[0].allocatedEligibleRefundMinor, openInvoiceRefunds.invoices[0].allocatedEligibleRefundMinor);
  assert.equal(openInvoiceRefunds.nextCursor, null);
  assert.equal((await get(`${invoiceRefundWorklistPath}${invoiceRefundQuery}&cursor=invalido`, treasury, 400)).code,
    'SALES_RETURN_REVIEW_INVALID_FILTER');
  const invoiceRefundExportQuery = `${invoiceRefundQuery}&from=${openInvoiceRefunds.from}&to=${openInvoiceRefunds.to}`;
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${invoiceRefundExportQuery}`, treasury),
    { schemaVersion: 1, ...openInvoiceRefunds });
  const awaitingBankLinkQuery = `${invoiceRefundExportQuery}&bankStatus=PENDING`;
  const awaitingBankLink = await get(`${invoiceRefundWorklistPath}${awaitingBankLinkQuery}`, treasury);
  assert.equal(awaitingBankLink.invoices[0].unlinkedRefundMinor, openInvoiceRefunds.invoices[0].pendingRefundMinor);
  assert.equal(awaitingBankLink.invoices[0].unconfirmedRefundMinor, '0');
  assert.equal(awaitingBankLink.summary[0].unlinkedRefundMinor, openInvoiceRefunds.summary[0].pendingRefundMinor);
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${awaitingBankLinkQuery}`, treasury),
    { schemaVersion: 1, ...awaitingBankLink });
  const refundLocalDay = new Intl.DateTimeFormat('sv-SE', { timeZone: openInvoiceRefunds.timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(saleRefundReport.settlement.occurredAt));
  const agedRefundQuery = `${awaitingBankLinkQuery}&agingAsOf=${refundLocalDay}&minimumPendingDays=0`;
  const agedRefund = await get(`${invoiceRefundWorklistPath}${agedRefundQuery}`, treasury);
  assert.equal(agedRefund.invoices[0].agedPendingRefundMinor, awaitingBankLink.invoices[0].unlinkedRefundMinor);
  assert.equal(agedRefund.invoices[0].oldestAgedPendingRefundOn, refundLocalDay);
  assert.equal(agedRefund.summary[0].agedPendingRefundMinor, agedRefund.invoices[0].agedPendingRefundMinor);
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${agedRefundQuery}`, treasury),
    { schemaVersion: 1, ...agedRefund });
  assert.deepEqual((await get(`${invoiceRefundWorklistPath}${agedRefundQuery}`, remoteController)).invoices, []);
  const noLinkIssueQuery = `${agedRefundQuery}&bankIssue=NO_RECORDED_LINK`;
  const noLinkIssueQueue = await get(`${invoiceRefundWorklistPath}${noLinkIssueQuery}`, treasury);
  const noLinkIssue = { code: 'NO_RECORDED_LINK', refundCount: '1', amountMinor: String(saleRefundReport.settlement.amountMinor) };
  assert.deepEqual(noLinkIssueQueue.invoices[0].bankIssues, [noLinkIssue]);
  assert.deepEqual(noLinkIssueQueue.bankIssueSummary, [{ ...noLinkIssue, currency: 'BRL', invoiceCount: '1' }]);
  assert.deepEqual(noLinkIssueQueue.invoices[0].bankAffected, { refundCount: '1', amountMinor: noLinkIssue.amountMinor });
  assert.deepEqual(noLinkIssueQueue.bankAffectedSummary,
    [{ currency: 'BRL', invoiceCount: '1', refundCount: '1', amountMinor: noLinkIssue.amountMinor }]);
  assert.deepEqual(noLinkIssueQueue.summary, agedRefund.summary);
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${noLinkIssueQuery}`, treasury),
    { schemaVersion: 1, ...noLinkIssueQueue });
  assert.deepEqual((await get(`${invoiceRefundWorklistPath}${noLinkIssueQuery}`, remoteController)).bankIssueSummary, []);
  const otherBankIssueQueue = await get(`${invoiceRefundWorklistPath}${agedRefundQuery}&bankIssue=AMOUNT_MISMATCH`, treasury);
  assert.deepEqual(otherBankIssueQueue.bankIssueSummary, noLinkIssueQueue.bankIssueSummary);
  assert.deepEqual(otherBankIssueQueue.summary, []);
  assert.deepEqual(otherBankIssueQueue.invoices, []);
  await get(`${invoiceRefundWorklistPath}${agedRefundQuery}&bankIssue=UNKNOWN`, treasury, 400);
  await get(`${invoiceRefundWorklistPath}${agedRefundQuery}&bankEvidence=0`, treasury, 400);
  assert.deepEqual((await get(`${invoiceRefundWorklistPath}${invoiceRefundExportQuery}&bankStatus=LINK_UNCONFIRMED`, treasury)).invoices, []);
  const unknownCeilingQuery = `?orderId=${refunded.id}&exception=CEILING_UNKNOWN&from=${openInvoiceRefunds.from}&to=${openInvoiceRefunds.to}`;
  const unknownCeiling = await get(`${invoiceRefundWorklistPath}${unknownCeilingQuery}`, treasury);
  assert.equal(unknownCeiling.exception, 'CEILING_UNKNOWN');
  assert.deepEqual(unknownCeiling.invoices, []);
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${unknownCeilingQuery}`, treasury),
    { schemaVersion: 1, ...unknownCeiling });
  const partialRefundQuery = `${invoiceRefundExportQuery}&allocation=PARTIAL`;
  const partialInvoiceRefunds = await get(`${invoiceRefundWorklistPath}${partialRefundQuery}`, treasury);
  assert.equal(partialInvoiceRefunds.allocation, 'PARTIAL');
  assert.deepEqual(partialInvoiceRefunds.invoices, []);
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${partialRefundQuery}`, treasury),
    { schemaVersion: 1, ...partialInvoiceRefunds });
  const deferredRefundQuery = `${invoiceRefundExportQuery}&allocation=DEFERRED`;
  const deferredInvoiceRefunds = await get(`${invoiceRefundWorklistPath}${deferredRefundQuery}`, treasury);
  assert.equal(deferredInvoiceRefunds.allocation, 'DEFERRED');
  assert.deepEqual(deferredInvoiceRefunds.invoices, []);
  assert.deepEqual(await get(`${invoiceRefundWorklistPath}/export${deferredRefundQuery}`, treasury),
    { schemaVersion: 1, ...deferredInvoiceRefunds });
  const relinkedRefund = await saleAction(controller, 'reconcile', refundLink);
  assert.equal(relinkedRefund.refunds[0].reconciliation.version, settledRefund.refunds[0].reconciliation.version + 1);
  assert.deepEqual((await get(`${invoiceRefundWorklistPath}${invoiceRefundQuery}`, treasury)).invoices, []);
  const returnsReviewPath = '/api/sales/returns-review?currency=BRL';
  await get(returnsReviewPath, warehouse, 403);
  const returnsReview = await get(returnsReviewPath, treasury);
  const returnsExportPath = `/api/sales/returns-review/export?${new URLSearchParams({
    currency: 'BRL', from: returnsReview.from, to: returnsReview.to,
  })}`;
  await get(returnsExportPath, warehouse, 403);
  const returnsReviewDownload = await app.inject({ url: returnsExportPath, headers: { cookie: treasury } });
  assert.equal(returnsReviewDownload.statusCode, 200, returnsReviewDownload.payload);
  assert.equal(returnsReviewDownload.headers['content-disposition'], 'attachment; filename="conferencia-devolucoes-reembolsos.json"');
  assert.equal(returnsReviewDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(returnsReviewDownload.json(), { schemaVersion: 1, ...returnsReview });
  const reviewedReturn = returnsReview.returns.find(row => row.orderId === refunded.id && row.returnId === 'DEV-1');
  assert.ok(reviewedReturn, 'A devolução de teste deve constar na conferência de vendas');
  assert.equal(reviewedReturn.refunds.length, 1);
  assert.equal(reviewedReturn.refundProgress, 'FULL');
  assert.equal(reviewedReturn.refundReconciliationStatus, 'RECONCILED');
  const returnStateQuery = `&orderId=${refunded.id}&returnId=DEV-1&refundProgress=FULL&refundReconciliationStatus=RECONCILED`;
  const reconciledReturns = await get(`${returnsReviewPath}${returnStateQuery}`, treasury);
  assert.deepEqual(reconciledReturns.returns, [reviewedReturn]);
  assert.deepEqual(await get(`${returnsExportPath}${returnStateQuery}`, treasury), { schemaVersion: 1, ...reconciledReturns });
  const returnsWithoutLotsQuery = `${returnStateQuery}&lotStockStatus=NO_LOT`;
  const returnsWithoutLots = await get(`${returnsReviewPath}${returnsWithoutLotsQuery}`, treasury);
  assert.equal(returnsWithoutLots.lotStockStatus, 'NO_LOT');
  assert.deepEqual(returnsWithoutLots.returns, [reviewedReturn]);
  assert.deepEqual(await get(`${returnsExportPath}${returnsWithoutLotsQuery}`, treasury), { schemaVersion: 1, ...returnsWithoutLots });
  const skuReturnsQuery = `${returnStateQuery}&sku=${encodeURIComponent(reviewedReturn.items[0].sku.toLowerCase())}`;
  const skuReturns = await get(`${returnsReviewPath}${skuReturnsQuery}`, treasury);
  assert.equal(skuReturns.sku, reviewedReturn.items[0].sku);
  assert.deepEqual(skuReturns.returns, [reviewedReturn]);
  assert.deepEqual(await get(`${returnsExportPath}${skuReturnsQuery}`, treasury), { schemaVersion: 1, ...skuReturns });
  assert.deepEqual((await get(`${returnsReviewPath}${skuReturnsQuery}&lotCode=LOTE-AUSENTE`, treasury)).returns, []);
  const refundDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short' })
    .format(new Date(reviewedReturn.refunds[0].occurredAt));
  const refundDateQuery = `${returnStateQuery}&refundFrom=${refundDay}&refundTo=${refundDay}`;
  const datedReturns = await get(`${returnsReviewPath}${refundDateQuery}`, treasury);
  assert.deepEqual(datedReturns.returns, [reviewedReturn]);
  assert.deepEqual(await get(`${returnsExportPath}${refundDateQuery}`, treasury), { schemaVersion: 1, ...datedReturns });
  assert.equal(reviewedReturn.residualCreditMinor, '0');
  assert.equal(reviewedReturn.eligibleRefundMinor, '0');
  const invoiceReturnsPath = `/api/sales/${refunded.id}/returns-review/invoices/${encodeURIComponent(reviewedReturn.invoiceId)}`;
  await get(invoiceReturnsPath, warehouse, 403);
  const invoiceReturns = await get(invoiceReturnsPath, treasury);
  assert.equal(invoiceReturns.summary.eligibleRefundMinor, '0');
  assert.equal(invoiceReturns.summary.reconciledRefundMinor, String(relinkedRefund.refunds[0].amountMinor));
  assert.deepEqual(invoiceReturns.invoiceSummary, invoiceReturns.summary);
  const reconciledInvoiceRefunds = invoiceReturns.invoiceRefundSummaryByStatus.find(row => row.status === 'RECONCILED');
  assert.equal(reconciledInvoiceRefunds.amountMinor, String(relinkedRefund.refunds[0].amountMinor));
  const invoiceExceptions = await get(`${invoiceReturnsPath}?exception=RECONCILIATION_PENDING`, treasury);
  assert.equal(invoiceExceptions.summary.returnCount, '0');
  assert.equal(invoiceExceptions.invoiceSummary.returnCount, invoiceReturns.invoiceSummary.returnCount);
  assert.deepEqual(invoiceReturns.refundAllocation, {
    strategy: 'OLDEST_FIRST', scope: 'INVOICE', totalAllocatedMinor: '0', unallocatedCeilingMinor: invoiceReturns.invoice.refundableMinor,
  });
  assert.equal(invoiceReturns.returns[0].allocatedRefundMinor, '0');
  assert.deepEqual(invoiceExceptions.refundAllocation, invoiceReturns.refundAllocation);
  assert.ok(invoiceReturns.returns[0].refunds[0].reconciliationHistory.length > 0);
  assert.equal(invoiceReturns.returnMovements, undefined);
  const returnMovementPath = `${invoiceReturnsPath}?returnMovementEvidence=1`;
  await get(returnMovementPath, warehouse, 403);
  const returnMovementDossier = await get(returnMovementPath, treasury);
  assert.deepEqual(returnMovementDossier.returnMovements, { scope: 'ORDER', rows: [
    { sku: 'CAIXA', expectedQuantity: '60', recordedQuantity: '60', differenceQuantity: '0', movementCount: '1', status: 'MATCHED' },
  ] });
  assert.deepEqual(await get(`${invoiceReturnsPath}/export?returnMovementEvidence=1`, treasury), returnMovementDossier);
  const refundEvidence = await get(`${invoiceReturnsPath}?bankEvidence=1`, treasury);
  const confirmedRefundEvidence = refundEvidence.returns.flatMap(row => row.refunds)
    .find(refund => refund.refundId === relinkedRefund.refunds[0].id);
  assert.deepEqual(confirmedRefundEvidence.bankEvidence,
    { recordedStatementEntryId: relinkedRefund.refunds[0].reconciliation.statementEntryId, issues: [] });
  assert.deepEqual(refundEvidence.invoiceSummary, invoiceReturns.invoiceSummary);
  assert.deepEqual(await get(`${invoiceReturnsPath}/export?bankEvidence=1`, treasury), refundEvidence);
  const unconfirmedAmountDossier = await get(`${invoiceReturnsPath}?bankIssue=AMOUNT_MISMATCH`, treasury);
  assert.equal(unconfirmedAmountDossier.bankIssue, 'AMOUNT_MISMATCH');
  assert.deepEqual(unconfirmedAmountDossier.bankIssueSummary, refundEvidence.bankIssueSummary);
  assert.deepEqual(unconfirmedAmountDossier.returns, []);
  assert.deepEqual(await get(`${invoiceReturnsPath}/export?bankIssue=AMOUNT_MISMATCH`, controller), unconfirmedAmountDossier);
  await get(`${invoiceReturnsPath}?bankIssue=UNKNOWN`, treasury, 400);
  await get(`${invoiceReturnsPath}?bankEvidence=0`, treasury, 400);
  const invoiceDossierFile = await app.inject({ url: `${invoiceReturnsPath}/export`, headers: { cookie: treasury } });
  assert.equal(invoiceDossierFile.statusCode, 200, invoiceDossierFile.payload);
  assert.equal(invoiceDossierFile.headers['content-disposition'], 'attachment; filename="dossie-devolucoes-fatura.json"');
  assert.deepEqual(invoiceDossierFile.json(), invoiceReturns);
  const invoiceRefundFilters = `?refundProgress=${reviewedReturn.refundProgress}&refundReconciliationStatus=${reviewedReturn.refundReconciliationStatus}`;
  const invoiceRefundDossier = await get(`${invoiceReturnsPath}${invoiceRefundFilters}`, treasury);
  assert.ok(invoiceRefundDossier.returns.some(row => row.returnId === reviewedReturn.returnId));
  assert.deepEqual(invoiceRefundDossier.invoiceSummary, invoiceReturns.invoiceSummary);
  assert.deepEqual(await get(`${invoiceReturnsPath}/export${invoiceRefundFilters}`, treasury), invoiceRefundDossier);
  const olderDossierQuery = `?before=${reviewedReturn.returnedOn}`;
  const olderInvoiceDossier = await get(`${invoiceReturnsPath}${olderDossierQuery}`, treasury);
  assert.equal(olderInvoiceDossier.before, reviewedReturn.returnedOn);
  assert.ok(olderInvoiceDossier.returns.every(row => row.returnedOn < reviewedReturn.returnedOn));
  assert.deepEqual(olderInvoiceDossier.invoiceSummary, invoiceReturns.invoiceSummary);
  assert.deepEqual(await get(`${invoiceReturnsPath}/export${olderDossierQuery}`, treasury), olderInvoiceDossier);
  const invoicePeriodQuery = `?from=${reviewedReturn.returnedOn}&to=${reviewedReturn.returnedOn}`;
  const periodInvoiceDossier = await get(`${invoiceReturnsPath}${invoicePeriodQuery}`, treasury);
  assert.ok(periodInvoiceDossier.returns.some(row => row.returnId === reviewedReturn.returnId));
  assert.ok(periodInvoiceDossier.returns.every(row => row.returnedOn === reviewedReturn.returnedOn));
  assert.deepEqual(periodInvoiceDossier.invoiceSummary, invoiceReturns.invoiceSummary);
  assert.deepEqual(await get(`${invoiceReturnsPath}/export${invoicePeriodQuery}`, treasury), periodInvoiceDossier);
  assert.equal(returnsReview.summary.find(row => row.currency === 'BRL').reconciledRefundMinor,
    String(relinkedRefund.refunds[0].amountMinor));
  const refundOrderSummary = returnsReview.orderSummary.find(row => row.orderId === refunded.id);
  assert.equal(refundOrderSummary.fullRefundCount, '1');
  assert.equal(refundOrderSummary.residualCreditMinor, '0');
  const scopedOrderReturns = await get(`${returnsReviewPath}&orderId=${refunded.id.toUpperCase()}`, treasury);
  assert.equal(scopedOrderReturns.orderId, refunded.id);
  assert.ok(scopedOrderReturns.returns.length > 0 && scopedOrderReturns.returns.every(row => row.orderId === refunded.id));
  assert.deepEqual(scopedOrderReturns.orderSummary, [refundOrderSummary]);
  assert.equal(scopedOrderReturns.nextCursor, null);
  assert.equal((await get(`${returnsReviewPath}&cursor=invalido`, treasury, 400)).code, 'SALES_RETURN_REVIEW_INVALID_FILTER');
  assert.deepEqual((await get(`${returnsReviewPath}&orderId=${randomUUID()}`, treasury)).orderSummary, []);
  assert.deepEqual(await get(`${returnsExportPath}&orderId=${refunded.id}`, treasury), { schemaVersion: 1, ...scopedOrderReturns });
  const settledReturns = await get(reconciliationExceptionsPath, treasury);
  assert.ok(!settledReturns.returns.some(row => row.orderId === refunded.id && row.returnId === 'DEV-1'));
  const refundDue = await get(`${returnsReviewPath}&exception=REFUND_DUE`, treasury);
  assert.ok(refundDue.returns.every(row => BigInt(row.eligibleRefundMinor) > 0n));

  const [fxMaker, fxChecker, regulatoryAnalyst, regulatoryReviewer, regulatoryRelease] = await Promise.all(
    ['fx_maker', 'fx_checker', 'regulatory_analyst', 'regulatory_reviewer', 'regulatory_release'].map(role => login(`horizonte-sp-${role}`)),
  );
  const quoteKey = { baseCurrency: 'USD', quoteCurrency: 'BRL', rateDate: '2026-12-20', source: 'Fonte sintética' };
  const newQuote = await post(fxMaker, '/api/fx/quotes', { ...quoteKey, rate: '5.125' });
  assert.equal(newQuote.statusCode, 201, newQuote.payload);
  const quote = newQuote.json().quote;
  const quoteReview = await post(fxChecker, `/api/fx/quotes/${quote.id}/review`, { decision: 'approve', reason: 'Taxa declarada revisada no piloto' });
  assert.equal(quoteReview.statusCode, 200, quoteReview.payload);
  const fxQuotesQuery = new URLSearchParams(quoteKey);
  const fxQuoteReport = await get(`/api/fx/quotes?${fxQuotesQuery}`, fxChecker);
  const fxExportPath = `/api/fx/quotes/export?${fxQuotesQuery}`;
  await get(fxExportPath, requester, 403);
  const fxDownload = await app.inject({ url: fxExportPath, headers: { cookie: fxChecker } });
  assert.equal(fxDownload.statusCode, 200, fxDownload.payload);
  assert.equal(fxDownload.headers['content-disposition'], 'attachment; filename="historico-cotacoes-cambiais.json"');
  assert.equal(fxDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fxDownload.json(), { schemaVersion: 1, ...fxQuoteReport, filters: { ...quoteKey, cursor: null, limit: 100 } });
  const approvedFxQuotes = await get(`/api/fx/quotes?${fxQuotesQuery}&status=APPROVED`, fxChecker);
  const fxPageQuery = `${fxQuotesQuery}&limit=1&status=APPROVED`;
  const fxPage = await get(`/api/fx/quotes?${fxPageQuery}`, fxChecker);
  assert.equal(fxPage.total, '1');
  assert.deepEqual(fxPage.quotes, approvedFxQuotes.quotes);
  const fxPageExport = await get(`/api/fx/quotes/export?${fxPageQuery}`, fxChecker);
  assert.equal(fxPageExport.filters.limit, 1);
  assert.equal(fxPageExport.total, fxPage.total);
  assert.deepEqual(fxPageExport.quotes, fxPage.quotes);
  const fxReviewedDay = approvedFxQuotes.quotes[0].reviewedAt.slice(0, 10);
  const fxReviewedFilters = { reviewedFrom: fxReviewedDay, reviewedTo: fxReviewedDay };
  const fxReviewedQuery = `${fxPageQuery}&${new URLSearchParams(fxReviewedFilters)}`;
  assert.deepEqual(await get(`/api/fx/quotes?${fxReviewedQuery}`, fxChecker), fxPage);
  assert.deepEqual(await get(`/api/fx/quotes/export?${fxReviewedQuery}`, fxChecker), {
    ...fxPageExport, filters: { ...fxPageExport.filters, ...fxReviewedFilters },
  });
  assert.deepEqual(approvedFxQuotes.quotes.map(row => row.id), [quote.id]);
  assert.deepEqual(await get(`${fxExportPath}&status=APPROVED`, fxChecker),
    { schemaVersion: 1, ...approvedFxQuotes, filters: { ...quoteKey, cursor: null, limit: 100, status: 'APPROVED' } });
  assert.equal((await get('/api/fx/quotes?status=INVALID', fxChecker, 400)).code, 'FX_INVALID_STATUS');
  const fxWindow = { rateFrom: quoteKey.rateDate, rateTo: quoteKey.rateDate, status: 'APPROVED', source: quoteKey.source };
  const fxWindowQuery = new URLSearchParams(fxWindow);
  const fxWindowReport = await get(`/api/fx/quotes?${fxWindowQuery}`, fxChecker);
  assert.deepEqual(fxWindowReport.quotes.map(row => row.id), [quote.id]);
  assert.deepEqual(await get(`/api/fx/quotes/export?${fxWindowQuery}`, fxChecker), {
    schemaVersion: 1, ...fxWindowReport, filters: { baseCurrency: null, quoteCurrency: null, rateDate: null, cursor: null, limit: 100, ...fxWindow },
  });
  const fxDossierPath = `/api/fx/quotes/${quote.id}/export`;
  const fxDossier = await app.inject({ url: fxDossierPath, headers: { cookie: fxChecker } });
  assert.equal(fxDossier.statusCode, 200, fxDossier.payload);
  assert.equal(fxDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fxDossier.json(), { schemaVersion: 1, quote: quoteReview.json().quote });
  await get(fxDossierPath, requester, 403);
  const converted = await post(controller, '/api/fx/conversions', { ...quoteKey, quoteId: quote.id, amountMinor: '-100', baseScale: 2, quoteScale: 2 });
  assert.equal(converted.statusCode, 200, converted.payload);
  assert.equal(converted.json().conversion.outputMinor, '-513');
  assert.equal(converted.json().conversion.quote.id, quote.id);
  const updatedFxQuote = await post(fxMaker, '/api/fx/quotes', { ...quoteKey, rate: '5.25' });
  assert.equal(updatedFxQuote.statusCode, 201, updatedFxQuote.payload);
  const updatedFxId = updatedFxQuote.json().quote.id;
  const currentFx = `${fxQuotesQuery}&approvalUse=CURRENT`;
  assert.deepEqual((await get(`/api/fx/quotes?${currentFx}`, fxChecker)).quotes.map(row => row.id), [quote.id]);
  const updatedFxReview = await post(fxChecker, `/api/fx/quotes/${updatedFxId}/review`, { decision: 'approve', reason: 'Versão de teste revisada' });
  assert.equal(updatedFxReview.statusCode, 200, updatedFxReview.payload);
  const fxVersionComparisonPath = `/api/fx/quotes/${updatedFxId}/comparison`;
  const fxVersionComparison = await get(fxVersionComparisonPath, fxChecker);
  assert.equal(fxVersionComparison.previousApproval.id, quote.id);
  assert.equal(fxVersionComparison.difference, '0.125');
  await get(fxVersionComparisonPath, requester, 403);
  const fxVersionFile = await app.inject({ url: `${fxVersionComparisonPath}?download=1`, headers: { cookie: fxChecker } });
  assert.match(fxVersionFile.headers['content-disposition'], /comparacao-versoes-cambiais\.json/);
  assert.deepEqual(fxVersionFile.json(), fxVersionComparison);
  assert.deepEqual((await get(`/api/fx/quotes?${currentFx}`, fxChecker)).quotes.map(row => row.id), [updatedFxId]);
  const historicalFx = `${fxQuotesQuery}&approvalUse=HISTORICAL`;
  const historicalFxPage = await get(`/api/fx/quotes?${historicalFx}`, fxChecker);
  assert.deepEqual(historicalFxPage.quotes.map(row => [row.id, row.approvalUse]), [[quote.id, 'HISTORICAL']]);
  assert.deepEqual(await get(`/api/fx/quotes/export?${historicalFx}`, fxChecker), {
    schemaVersion: 1, ...historicalFxPage, filters: { ...quoteKey, cursor: null, limit: 100, approvalUse: 'HISTORICAL' },
  });
  const historicalFxCutQuery = `${fxQuotesQuery}&asOf=2000-01-01&limit=1`;
  const historicalFxCut = await get(`/api/fx/quotes?${historicalFxCutQuery}`, fxChecker);
  assert.deepEqual(historicalFxCut, { quotes: [], nextCursor: null, total: '0' });
  assert.deepEqual(await get(`/api/fx/quotes/export?${historicalFxCutQuery}`, fxChecker), {
    schemaVersion: 1, ...historicalFxCut, filters: { ...quoteKey, cursor: null, limit: 1, asOf: '2000-01-01' },
  });
  assert.equal((await get(`/api/fx/quotes?${fxQuotesQuery}&asOf=2026-02-30`, fxChecker, 400)).code, 'INVALID_FX_REGISTRY_CUTOFF');
  const fxCoverageQuery = new URLSearchParams({ baseCurrency: quoteKey.baseCurrency, quoteCurrency: quoteKey.quoteCurrency,
    source: quoteKey.source, rateFrom: quoteKey.rateDate, rateTo: quoteKey.rateDate });
  const fxCoveragePath = `/api/fx/coverage?${fxCoverageQuery}`;
  await get(fxCoveragePath, requester, 403);
  const fxCoverage = await get(fxCoveragePath, fxChecker);
  assert.equal(fxCoverage.summary.counts.AVAILABLE, 1);
  assert.equal(fxCoverage.days[0].approvedQuote.id, updatedFxId);
  const fxCoverageDownload = await app.inject({ url: `${fxCoveragePath}&download=1`, headers: { cookie: fxChecker } });
  assert.equal(fxCoverageDownload.statusCode, 200, fxCoverageDownload.payload);
  assert.equal(fxCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-cambial.json"');
  assert.deepEqual(fxCoverageDownload.json(), fxCoverage);
  const sourceComparisonPath = `/api/fx/coverage/comparison?${fxCoverageQuery}&compareSource=Fonte%20sem%20cota%C3%A7%C3%A3o`;
  await get(sourceComparisonPath, requester, 403);
  const fxSourceComparison = await get(sourceComparisonPath, fxChecker);
  assert.equal(fxSourceComparison.summary.primaryOnly, 1);
  assert.equal(fxSourceComparison.days[0].primary.approvedQuote.id, updatedFxId);
  assert.equal(fxSourceComparison.days[0].difference, null);
  const fxSourceComparisonFile = await app.inject({ url: `${sourceComparisonPath}&download=1`, headers: { cookie: fxChecker } });
  assert.equal(fxSourceComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-fontes-cambiais.json"');
  assert.deepEqual(fxSourceComparisonFile.json(), fxSourceComparison);
  const fxGapCoverage = await get(`${fxCoveragePath}&gapsOnly=1`, fxChecker);
  assert.deepEqual(fxGapCoverage.days, []);
  assert.deepEqual(fxGapCoverage.summary, fxCoverage.summary);
  assert.deepEqual(await get(`${fxCoveragePath}&gapsOnly=1&download=1`, fxChecker), fxGapCoverage);
  const fxComparisonGaps = await get(`${sourceComparisonPath}&gapsOnly=1`, fxChecker);
  assert.deepEqual(fxComparisonGaps, { ...fxSourceComparison, filters: { ...fxSourceComparison.filters, gapsOnly: '1' } });
  const fxDifferenceFilter = `${sourceComparisonPath}&minAbsoluteDifference=0.010`;
  const fxDifferences = await get(fxDifferenceFilter, fxChecker);
  assert.deepEqual(fxDifferences, { ...fxSourceComparison, filters: { ...fxSourceComparison.filters, minAbsoluteDifference: '0.01' },
    summary: { ...fxSourceComparison.summary, atOrAboveMinimum: 0 }, days: [] });
  assert.deepEqual(await get(`${fxDifferenceFilter}&download=1`, fxChecker), fxDifferences);
  await get(`${fxCoveragePath}&minAbsoluteDifference=0.01`, fxChecker, 400);
  const historicalFxCoveragePath = `${fxCoveragePath}&asOf=2000-01-01`;
  const historicalFxCoverage = await get(historicalFxCoveragePath, fxChecker);
  assert.equal(historicalFxCoverage.filters.asOf, '2000-01-01');
  assert.equal(historicalFxCoverage.days[0].status, 'MISSING');
  assert.deepEqual(await get(`${historicalFxCoveragePath}&download=1`, fxChecker), historicalFxCoverage);
  const historicalFxComparison = await get(`${sourceComparisonPath}&asOf=2000-01-01`, fxChecker);
  assert.equal(historicalFxComparison.filters.asOf, '2000-01-01');
  assert.equal(historicalFxComparison.summary.neither, 1);

  const regulatoryUrl = '/api/regulatory/changes';
  const submittedChange = await post(regulatoryAnalyst, regulatoryUrl, { title: 'Alteração sintética de leiaute', jurisdiction: 'BR',
    effectiveDate: localDay.format(new Date()), sourceUrl: 'https://example.com/synthetic', impact: 'Alteração de campos no cenário de teste' });
  assert.equal(submittedChange.statusCode, 201, submittedChange.payload);
  const changePath = `${regulatoryUrl}/${submittedChange.json().change.id}`;
  for (const [actor, action, fields] of [
    [regulatoryAnalyst, 'prepare', { evidenceReference: 'PREP-01' }], [regulatoryAnalyst, 'simulate', { evidenceReference: 'SIM-01' }],
    [regulatoryAnalyst, 'submit', {}], [regulatoryReviewer, 'approve', {}],
    [regulatoryRelease, 'record_activation', { evidenceReference: 'REG-01' }],
  ]) {
    const advanced = await post(actor, `${changePath}/actions/${action}`, { ...fields, reason: 'Decisão do piloto' });
    assert.equal(advanced.statusCode, 200, advanced.payload);
    if (action === 'simulate') {
      const deadlines = await get(`${regulatoryUrl}/deadlines?days=30`, regulatoryAnalyst);
      const inQueue = deadlines.changes.find(change => change.id === submittedChange.json().change.id);
      assert.ok(['DUE_TODAY', 'OVERDUE'].includes(inQueue.deadlineStatus));
      assert.deepEqual(inQueue.evidence, { preparation: 'PREP-01', simulation: 'SIM-01' });
      const nationalDeadlines = await get(`${regulatoryUrl}/deadlines?days=30&jurisdiction=br`, regulatoryAnalyst);
      assert.ok(nationalDeadlines.changes.some(row => row.id === inQueue.id));
      assert.ok(nationalDeadlines.changes.every(row => row.jurisdiction === 'BR'));
      const regulatoryExportPath = `${regulatoryUrl}/deadlines/export?days=30&jurisdiction=br`;
      await get(regulatoryExportPath, requester, 403);
      const regulatoryDownload = await app.inject({ url: regulatoryExportPath, headers: { cookie: regulatoryAnalyst } });
      assert.equal(regulatoryDownload.statusCode, 200, regulatoryDownload.payload);
      assert.equal(regulatoryDownload.headers['content-disposition'], 'attachment; filename="fila-prazos-regulatorios.json"');
      assert.equal(regulatoryDownload.headers['cache-control'], 'private, no-store');
      assert.deepEqual(regulatoryDownload.json(), { schemaVersion: 1, ...nationalDeadlines, filters: { days: 30, jurisdiction: 'BR' } });
      const stateDeadlines = await get(`${regulatoryUrl}/deadlines?days=30&jurisdiction=BR-SP`, regulatoryAnalyst);
      assert.ok(!stateDeadlines.changes.some(row => row.id === inQueue.id));
      const regulatoryDeadlineQuery = `?days=30&jurisdiction=BR&status=SIMULATED&deadlineStatus=${inQueue.deadlineStatus}`;
      const regulatoryDeadlineSelection = await get(`${regulatoryUrl}/deadlines${regulatoryDeadlineQuery}`, regulatoryAnalyst);
      assert.ok(regulatoryDeadlineSelection.changes.some(row => row.id === inQueue.id));
      assert.ok(regulatoryDeadlineSelection.changes.every(row => row.status === 'SIMULATED' && row.deadlineStatus === inQueue.deadlineStatus));
      assert.deepEqual(await get(`${regulatoryUrl}/deadlines/export${regulatoryDeadlineQuery}`, regulatoryAnalyst), {
        schemaVersion: 1, ...regulatoryDeadlineSelection,
        filters: { days: 30, jurisdiction: 'BR', status: 'SIMULATED', deadlineStatus: inQueue.deadlineStatus },
      });
      const deadlinePage = await get(`${regulatoryUrl}/deadlines${regulatoryDeadlineQuery}&limit=1`, regulatoryAnalyst);
      const overdueRangePath = `${regulatoryUrl}/deadlines/export?days=30&overdueFrom=1&overdueTo=3650`;
      const overdueRange = await get(overdueRangePath, regulatoryAnalyst);
      assert.equal(overdueRange.filters.overdueFrom, 1);
      assert.equal(overdueRange.filters.overdueTo, 3650);
      assert.ok(overdueRange.changes.every(row => row.deadlineStatus === 'OVERDUE'));
      assert.equal(deadlinePage.changes.length, 1);
      assert.deepEqual(deadlinePage.summary, regulatoryDeadlineSelection.summary);
      const deadlineExportPage = await get(`${regulatoryUrl}/deadlines/export${regulatoryDeadlineQuery}&limit=1`, regulatoryAnalyst);
      assert.equal(deadlineExportPage.filters.limit, 1);
      assert.deepEqual(deadlineExportPage.changes, deadlinePage.changes);
      assert.deepEqual(deadlineExportPage.summary, deadlinePage.summary);
      const deadlineTitleQuery = new URLSearchParams({ jurisdiction: 'BR', status: 'SIMULATED', title: inQueue.title.toLowerCase(),
        effectiveFrom: inQueue.effectiveDate, effectiveTo: inQueue.effectiveDate, limit: '1' });
      const deadlineTitlePage = await get(`${regulatoryUrl}/deadlines?${deadlineTitleQuery}`, regulatoryAnalyst);
      assert.equal(deadlineTitlePage.changes[0].id, inQueue.id);
      const deadlineTitleFile = await get(`${regulatoryUrl}/deadlines/export?${deadlineTitleQuery}`, regulatoryAnalyst);
      assert.deepEqual(deadlineTitleFile.changes, deadlineTitlePage.changes);
      assert.deepEqual(deadlineTitleFile.summary, deadlineTitlePage.summary);
      assert.equal(deadlineTitleFile.filters.effectiveTo, inQueue.effectiveDate);
      const deadlineEvidenceQuery = `${deadlineTitleQuery}&evidenceStatus=COMPLETE`;
      const deadlineCompleteEvidence = await get(`${regulatoryUrl}/deadlines?${deadlineEvidenceQuery}`, regulatoryAnalyst);
      assert.deepEqual(deadlineCompleteEvidence.changes.map(row => [row.id, row.evidenceStatus]), [[inQueue.id, 'COMPLETE']]);
      assert.deepEqual(await get(`${regulatoryUrl}/deadlines/export?${deadlineEvidenceQuery}`, regulatoryAnalyst), {
        ...deadlineTitleFile, changes: deadlineCompleteEvidence.changes, filters: { ...deadlineTitleFile.filters, evidenceStatus: 'COMPLETE' },
      });
      await get(`${regulatoryUrl}/deadlines?jurisdiction=BR%21`, regulatoryAnalyst, 400);
    }
  }
  const historyChange = await app.inject({ url: changePath, headers: { cookie: regulatoryRelease } });
  assert.equal(historyChange.json().change.status, 'ACTIVATION_RECORDED');
  const recordedRegulatoryChanges = await get(`${regulatoryUrl}?status=ACTIVATION_RECORDED`, regulatoryAnalyst);
  assert.ok(recordedRegulatoryChanges.changes.some(row => row.id === submittedChange.json().change.id));
  assert.ok(recordedRegulatoryChanges.changes.every(row => row.status === 'ACTIVATION_RECORDED'));
  assert.ok(!(await get(`${regulatoryUrl}?status=DRAFT`, regulatoryAnalyst)).changes.some(row => row.id === submittedChange.json().change.id));
  assert.equal((await get(`${regulatoryUrl}?status=INVALID`, regulatoryAnalyst, 400)).code, 'INVALID_REGULATORY_STATUS');
  await get(`${regulatoryUrl}?status=ACTIVATION_RECORDED`, requester, 403);
  const registryExportPath = `${regulatoryUrl}/export?status=ACTIVATION_RECORDED`;
  await get(registryExportPath, requester, 403);
  const regulatoryRegistryDownload = await app.inject({ url: registryExportPath, headers: { cookie: regulatoryAnalyst } });
  assert.equal(regulatoryRegistryDownload.statusCode, 200, regulatoryRegistryDownload.payload);
  assert.equal(regulatoryRegistryDownload.headers['content-disposition'], 'attachment; filename="mudancas-regulatorias.json"');
  assert.equal(regulatoryRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(regulatoryRegistryDownload.json(), { schemaVersion: 1, filters: { status: 'ACTIVATION_RECORDED' },
    ...recordedRegulatoryChanges, truncated: false });
  const regulatoryRecorded = historyChange.json().change;
  const regulatoryFilters = { status: 'ACTIVATION_RECORDED', jurisdiction: regulatoryRecorded.jurisdiction,
    effectiveFrom: regulatoryRecorded.effectiveDate, effectiveTo: regulatoryRecorded.effectiveDate };
  const regulatoryQuery = new URLSearchParams(regulatoryFilters);
  const regulatoryScoped = await get(`${regulatoryUrl}?${regulatoryQuery}`, regulatoryAnalyst);
  assert.deepEqual(regulatoryScoped.changes.map(change => change.id), [regulatoryRecorded.id]);
  assert.deepEqual(await get(`${regulatoryUrl}/export?${regulatoryQuery}`, regulatoryAnalyst), {
    schemaVersion: 1, filters: regulatoryFilters, ...regulatoryScoped, truncated: false,
  });
  const regulatoryEvidenceQuery = '?evidenceReference=sim-01&limit=1';
  const regulatoryEvidence = await get(`${regulatoryUrl}${regulatoryEvidenceQuery}`, regulatoryAnalyst);
  assert.deepEqual(regulatoryEvidence.changes.map(change => change.id), [regulatoryRecorded.id]);
  assert.equal(regulatoryEvidence.filteredCount, '1');
  assert.equal(regulatoryEvidence.nextCursor, null);
  assert.deepEqual(await get(`${regulatoryUrl}/export${regulatoryEvidenceQuery}`, regulatoryAnalyst), {
    schemaVersion: 1, filters: { status: null, evidenceReference: 'sim-01', limit: 1 }, ...regulatoryEvidence,
  });
  const regulatoryDecisionDay = regulatoryRecorded.history.findLast(event => event.action === 'approve').occurredAt.slice(0, 10);
  const regulatoryDecisionFilters = { ...regulatoryFilters, decidedFrom: regulatoryDecisionDay, decidedTo: regulatoryDecisionDay };
  const regulatoryDecisionQuery = new URLSearchParams({ ...regulatoryDecisionFilters, limit: '1' });
  const datedRegulatory = await get(`${regulatoryUrl}?${regulatoryDecisionQuery}`, regulatoryAnalyst);
  const approvedRegulatoryQuery = new URLSearchParams(regulatoryDecisionQuery);
  approvedRegulatoryQuery.set('reviewOutcome', 'APPROVED');
  const approvedRegulatory = await get(`${regulatoryUrl}?${approvedRegulatoryQuery}`, regulatoryAnalyst);
  assert.deepEqual(approvedRegulatory.changes.map(row => [row.id, row.status, row.latestReview.outcome]),
    [[regulatoryRecorded.id, 'ACTIVATION_RECORDED', 'APPROVED']]);
  assert.deepEqual(await get(`${regulatoryUrl}/export?${approvedRegulatoryQuery}`, regulatoryAnalyst),
    { schemaVersion: 1, filters: { ...regulatoryDecisionFilters, reviewOutcome: 'APPROVED', limit: 1 }, ...approvedRegulatory });
  assert.deepEqual(datedRegulatory.changes.map(change => change.id), [regulatoryRecorded.id]);
  assert.equal(datedRegulatory.filteredCount, '1');
  assert.deepEqual(await get(`${regulatoryUrl}/export?${regulatoryDecisionQuery}`, regulatoryAnalyst), {
    schemaVersion: 1, filters: { ...regulatoryDecisionFilters, limit: 1 }, ...datedRegulatory,
  });
  const summarizedRegulatory = await get(`${regulatoryUrl}?${regulatoryDecisionQuery}&summary=1`, regulatoryAnalyst);
  assert.deepEqual(summarizedRegulatory, { ...datedRegulatory, summary: {
    total: '1', groups: [{ jurisdiction: regulatoryRecorded.jurisdiction, status: 'ACTIVATION_RECORDED', total: '1' }],
  } });
  assert.deepEqual(await get(`${regulatoryUrl}/export?${regulatoryDecisionQuery}&summary=1`, regulatoryAnalyst), {
    schemaVersion: 1, filters: { ...regulatoryDecisionFilters, limit: 1, summary: '1' }, ...summarizedRegulatory,
  });
  const regulatoryDossier = await app.inject({ url: `${changePath}/export`, headers: { cookie: regulatoryAnalyst } });
  assert.equal(regulatoryDossier.statusCode, 200, regulatoryDossier.payload);
  assert.equal(regulatoryDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(regulatoryDossier.json(), { schemaVersion: 1, change: regulatoryRecorded });
  assert.equal(regulatoryRecorded.activationTiming.timeZone, 'America/Sao_Paulo');
  assert.equal(regulatoryRecorded.activationTiming.daysFromEffective, Math.round((
    Date.parse(regulatoryRecorded.activationTiming.localDate) - Date.parse(regulatoryRecorded.effectiveDate)
  ) / 86_400_000));
  await get(`${changePath}/export`, requester, 403);
  const regulatoryComparisonPath = `${changePath}/review-comparison`;
  await get(regulatoryComparisonPath, requester, 403);
  const regulatoryComparison = await get(regulatoryComparisonPath, regulatoryReviewer);
  assert.equal(regulatoryComparison.changeId, regulatoryRecorded.id);
  assert.equal(regulatoryComparison.currentCycle.number, 1);
  assert.equal(regulatoryComparison.currentCycle.simulation.evidenceReference, 'SIM-01');
  assert.equal(regulatoryComparison.currentCycle.activation.evidenceReference, 'REG-01');
  assert.equal(regulatoryComparison.returnedCycle, null);
  const regulatoryComparisonDownload = await app.inject({ url: `${regulatoryComparisonPath}?download=1`, headers: { cookie: regulatoryAnalyst } });
  assert.equal(regulatoryComparisonDownload.headers['content-disposition'], 'attachment; filename="ciclos-revisao-regulatoria.json"');
  assert.equal(regulatoryComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(regulatoryComparisonDownload.json(), regulatoryComparison);
  const timedRegulatory = await get(`${regulatoryComparisonPath}?includeTiming=1`, regulatoryReviewer);
  assert.equal(timedRegulatory.timing.returned, null);
  assert.ok(Number.isInteger(timedRegulatory.timing.current.approvalToActivationMinutes));
  assert.deepEqual(await get(`${regulatoryComparisonPath}?includeTiming=1&download=1`, regulatoryAnalyst), timedRegulatory);
  assert.ok(!(await get(`${regulatoryUrl}/deadlines`, regulatoryRelease)).changes.some(row => row.id === submittedChange.json().change.id));
  assert.ok(historyChange.json().change.history.some(event => event.actorId === 'horizonte-sp-regulatory_reviewer'));

  const [taxMaker, taxChecker, fiscalReviewer, privacyIntake, privacyOfficer, privacyDecider, privacyCloser] = await Promise.all([
    'tax_rule_maker', 'tax_rule_checker', 'fiscal_reviewer', 'privacy_intake', 'privacy_officer', 'privacy_decider', 'privacy_closer',
  ].map(role => login(`horizonte-sp-${role}`)));
  const taxUrl = '/api/tax-rules';
  const environment = { country: 'BR', jurisdiction: 'BR-SP', capability: 'taxDetermination', operation: 'COMPRA_INTERNA', regime: 'SIMULADO' };
  const newTaxRule = await post(taxMaker, taxUrl, { ...environment, ruleKey: 'COMPRA-PILOTO', effectiveFrom: '2027-01-01',
    sourceReference: 'Cenário sintético de regressão', rateBasisPoints: 1250 });
  assert.equal(newTaxRule.statusCode, 201, newTaxRule.payload);
  const taxPath = `${taxUrl}/${newTaxRule.json().rule.id}`;
  assert.equal((await post(taxChecker, `${taxPath}/review`, { decision: 'approve', reason: 'Somente para teste' })).statusCode, 200);
  const taxRegistry = await get(`${taxUrl}?ruleKey=COMPRA-PILOTO`, taxChecker);
  assert.ok(taxRegistry.rules.some(row => row.id === newTaxRule.json().rule.id));
  const taxRegistryExport = `${taxUrl}/export?ruleKey=COMPRA-PILOTO`;
  await get(taxRegistryExport, requester, 403);
  const taxRegistryDownload = await app.inject({ url: taxRegistryExport, headers: { cookie: taxChecker } });
  assert.equal(taxRegistryDownload.statusCode, 200, taxRegistryDownload.payload);
  assert.equal(taxRegistryDownload.headers['content-disposition'], 'attachment; filename="regras-tributarias-sinteticas.json"');
  assert.equal(taxRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(taxRegistryDownload.json(), { schemaVersion: 1, filters: { ruleKey: 'COMPRA-PILOTO', cursor: null }, ...taxRegistry });
  const approvedTaxRules = await get(`${taxUrl}?ruleKey=COMPRA-PILOTO&status=APPROVED`, taxChecker);
  assert.deepEqual(approvedTaxRules.rules.map(row => row.id), [newTaxRule.json().rule.id]);
  assert.deepEqual((await get(`${taxUrl}?ruleKey=COMPRA-PILOTO&status=PENDING`, taxChecker)).rules, []);
  assert.equal((await get(`${taxUrl}?status=INVALID`, taxChecker, 400)).code, 'TAX_RULE_INVALID_STATUS');
  assert.deepEqual(await get(`${taxRegistryExport}&status=APPROVED`, taxChecker),
    { schemaVersion: 1, filters: { ruleKey: 'COMPRA-PILOTO', cursor: null, status: 'APPROVED' }, ...approvedTaxRules });
  const catalogPublicationPath = `${taxUrl}/publications`;
  const publicationInput = { ruleVersionId: newTaxRule.json().rule.id, reference: 'CAT-TST-01', evidenceReference: 'EVID-SIM-01', reason: 'Evidência da versão sintética' };
  const wrongJurisdiction = await post(taxMaker, catalogPublicationPath, { ...publicationInput, regulatoryChangeId: submittedChange.json().change.id });
  assert.equal(wrongJurisdiction.statusCode, 409, wrongJurisdiction.payload);
  const rejectedPublication = await post(taxMaker, catalogPublicationPath, { ...publicationInput, reference: 'CAT-TST-REJEITADA' });
  assert.equal(rejectedPublication.statusCode, 201, rejectedPublication.payload);
  const rejectedPublicationId = rejectedPublication.json().publication.id;
  const rejection = await post(taxChecker, `${catalogPublicationPath}/${rejectedPublicationId}/review`, {
    decision: 'reject', reason: 'Evidência de teste insuficiente',
  });
  assert.equal(rejection.statusCode, 200, rejection.payload);
  const pendingPublication = await post(taxMaker, catalogPublicationPath, publicationInput);
  assert.equal(pendingPublication.statusCode, 201, pendingPublication.payload);
  const catalogPublicationId = pendingPublication.json().publication.id;
  const publicationConfirmed = await post(taxChecker, `${catalogPublicationPath}/${catalogPublicationId}/review`, {
    decision: 'confirm', reason: 'Evidência da publicação no ambiente de testes conferida',
  });
  assert.equal(publicationConfirmed.statusCode, 200, publicationConfirmed.payload);
  const publicationRegistry = await get(`${catalogPublicationPath}?ruleVersionId=${publicationInput.ruleVersionId}`, controller);
  assert.equal(publicationRegistry.publications[0].status, 'CONFIRMED');
  assert.equal(publicationRegistry.publications[0].environment, 'sandbox');
  const publicationExportPath = `${catalogPublicationPath}/export?ruleVersionId=${publicationInput.ruleVersionId}`;
  await get(publicationExportPath, requester, 403);
  const publicationDownload = await app.inject({ url: publicationExportPath, headers: { cookie: controller } });
  assert.equal(publicationDownload.statusCode, 200, publicationDownload.payload);
  assert.equal(publicationDownload.headers['content-disposition'], 'attachment; filename="publicacoes-catalogo-tributario-teste.json"');
  assert.equal(publicationDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(publicationDownload.json(), { schemaVersion: 1, filters: { ruleVersionId: publicationInput.ruleVersionId }, ...publicationRegistry });
  const confirmedPublications = await get(`${catalogPublicationPath}?ruleVersionId=${publicationInput.ruleVersionId}&status=CONFIRMED`, controller);
  assert.deepEqual(confirmedPublications.publications.map(row => row.id), [catalogPublicationId]);
  assert.deepEqual(await get(`${publicationExportPath}&status=CONFIRMED`, controller),
    { schemaVersion: 1, filters: { ruleVersionId: publicationInput.ruleVersionId, status: 'CONFIRMED' }, ...confirmedPublications });
  const publicationPageQuery = new URLSearchParams({ ruleVersionId: publicationInput.ruleVersionId, status: 'CONFIRMED',
    cursor: catalogPublicationId, limit: '1' });
  const nextPublicationPage = await get(`${catalogPublicationPath}?${publicationPageQuery}`, controller);
  assert.deepEqual(nextPublicationPage, { publications: [], truncated: false });
  assert.deepEqual(await get(`${catalogPublicationPath}/export?${publicationPageQuery}`, controller), {
    schemaVersion: 1, filters: { ruleVersionId: publicationInput.ruleVersionId, status: 'CONFIRMED', cursor: catalogPublicationId, limit: 1 },
    ...nextPublicationPage,
  });
  const publicationReference = 'cat-tst-01';
  const publicationReferenceQuery = new URLSearchParams({ reference: publicationReference });
  assert.deepEqual(await get(`${catalogPublicationPath}?${publicationReferenceQuery}`, controller), confirmedPublications);
  assert.deepEqual(await get(`${catalogPublicationPath}/export?${publicationReferenceQuery}`, controller), {
    schemaVersion: 1, filters: { ruleVersionId: null, reference: publicationReference }, ...confirmedPublications,
  });
  const catalogDossierPath = `${catalogPublicationPath}/${catalogPublicationId}/export`;
  const catalogDossier = await app.inject({ url: catalogDossierPath, headers: { cookie: controller } });
  assert.equal(catalogDossier.statusCode, 200, catalogDossier.payload);
  assert.equal(catalogDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(catalogDossier.json(), { schemaVersion: 1, publication: publicationConfirmed.json().publication, linkedRegulatoryChange: null });
  await get(catalogDossierPath, requester, 403);
  assert.equal((await get(`${catalogPublicationPath}?status=INVALID`, controller, 400)).code, 'TAX_CATALOG_PUBLICATION_INVALID_STATUS');
  const { rows: historicalPublications } = await pool.query(`
    INSERT INTO erp_tax_catalog_publication (id, company_id, branch_id, rule_version_id,
      reference, evidence_reference, reason, status, created_by, created_at, reviewed_by, reviewed_at, review_reason)
    SELECT gen_random_uuid(), publication.company_id, publication.branch_id, publication.rule_version_id,
      fixture.reference, 'EVID-CORTE', 'Publicação sintética', 'REJECTED', publication.created_by,
      fixture.created_at, publication.reviewed_by, '2002-01-02T00:00:00Z', 'Parecer posterior ao primeiro corte'
    FROM erp_tax_catalog_publication publication
    CROSS JOIN (VALUES ('CAT-CORTE-01', '2002-01-01T23:59:59.999999Z'::timestamptz),
      ('CAT-CORTE-02', '2002-01-02T00:00:00Z'::timestamptz)) fixture(reference, created_at)
    WHERE publication.id = $1 RETURNING id, reference`, [catalogPublicationId]);
  const publicationBeforeCutoff = historicalPublications.find(row => row.reference === 'CAT-CORTE-01');
  const publicationAtCutoff = historicalPublications.find(row => row.reference === 'CAT-CORTE-02');
  const historicalPublicationPath = `${catalogPublicationPath}?reference=CAT-CORTE`;
  const beforeReviewPublication = await get(`${historicalPublicationPath}&asOf=2002-01-01&status=PENDING`, controller);
  assert.deepEqual(beforeReviewPublication.publications.map(({ id, status, reviewedAt, reviewedBy, reviewReason }) =>
    [id, status, reviewedAt, reviewedBy, reviewReason]), [[publicationBeforeCutoff.id, 'PENDING', null, null, null]]);
  assert.deepEqual((await get(`${historicalPublicationPath}&asOf=2002-01-01&status=REJECTED`, controller)).publications, []);
  assert.deepEqual((await get(`${historicalPublicationPath}&asOf=2002-01-01&cursor=${publicationAtCutoff.id}`, controller)).publications, []);
  const reviewedPublicationQuery = 'reference=CAT-CORTE&asOf=2002-01-02&status=REJECTED&limit=1';
  const reviewedPublicationPage = await get(`${catalogPublicationPath}?${reviewedPublicationQuery}`, controller);
  assert.deepEqual(reviewedPublicationPage.publications.map(row => [row.id, row.status, row.reviewedAt]),
    [[publicationAtCutoff.id, 'REJECTED', '2002-01-02T00:00:00.000Z']]);
  assert.equal(reviewedPublicationPage.nextCursor, publicationAtCutoff.id);
  assert.deepEqual((await get(`${catalogPublicationPath}?${reviewedPublicationQuery}&cursor=${reviewedPublicationPage.nextCursor}`, controller))
    .publications.map(row => row.id), [publicationBeforeCutoff.id]);
  assert.deepEqual(await get(`${catalogPublicationPath}/export?${reviewedPublicationQuery}`, controller), {
    schemaVersion: 1, filters: { ruleVersionId: null, reference: 'CAT-CORTE', asOf: '2002-01-02', status: 'REJECTED', limit: 1 },
    ...reviewedPublicationPage,
  });
  assert.deepEqual((await get(`${catalogPublicationPath}?${reviewedPublicationQuery}`, remoteController)).publications, []);
  assert.equal((await get(`${historicalPublicationPath}&asOf=2002-02-29`, controller, 400)).code, 'TAX_CATALOG_PUBLICATION_INVALID_CUTOFF');
  const taxResult = await post(controller, `${taxPath}/simulate`, { ...environment, taxDate: '2027-01-02', baseMinor: '1001' });
  assert.equal(taxResult.statusCode, 200, taxResult.payload);
  assert.equal(taxResult.json().trace.output.taxMinor, '125');
  assert.equal(taxResult.json().trace.output.synthetic, true);
  const revisedTaxRule = await post(taxMaker, taxUrl, { ...environment, ruleKey: 'COMPRA-PILOTO', effectiveFrom: '2027-02-01',
    sourceReference: 'Variação para comparação interna', rateBasisPoints: 1500 });
  assert.equal(revisedTaxRule.statusCode, 201, revisedTaxRule.payload);
  const taxComparisonPath = `${taxUrl}/${revisedTaxRule.json().rule.id}/comparison?baseMinor=1001`;
  await get(taxComparisonPath, requester, 403);
  const taxComparison = await get(taxComparisonPath, taxChecker);
  assert.equal(taxComparison.baseline.id, newTaxRule.json().rule.id);
  assert.equal(taxComparison.version.status, 'PENDING');
  assert.deepEqual(taxComparison.impact, { baseMinor: '1001', currentTaxMinor: '150', previousTaxMinor: '125', differenceMinor: '25' });
  const taxComparisonDownload = await app.inject({ url: `${taxComparisonPath}&download=1`, headers: { cookie: taxChecker } });
  assert.equal(taxComparisonDownload.statusCode, 200, taxComparisonDownload.payload);
  assert.equal(taxComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-versao-tributaria.json"');
  assert.equal(taxComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(taxComparisonDownload.json(), taxComparison);
  const pinnedTaxComparisonPath = `${taxComparisonPath}&baselineVersion=${newTaxRule.json().rule.version}`;
  assert.deepEqual(await get(`${pinnedTaxComparisonPath}&download=1`, taxChecker), taxComparison);
  assert.equal((await get(`${taxComparisonPath}&baselineVersion=2147483648`, taxChecker, 400)).code, 'INVALID_TAX_RULE_BASELINE_VERSION');
  assert.equal((await get(`${taxComparisonPath}&baselineVersion=${revisedTaxRule.json().rule.version}`, taxChecker, 404)).code,
    'TAX_RULE_BASELINE_NOT_FOUND');
  assert.deepEqual(await get(pinnedTaxComparisonPath, remoteController), taxComparison);
  assert.equal((await get(pinnedTaxComparisonPath, externalController, 404)).code, 'TAX_RULE_VERSION_NOT_FOUND');

  const brazilianCustomer = await post(masterData, partnerRevisions, { version: 2, kind: 'both' });
  assert.equal(brazilianCustomer.statusCode, 200, brazilianCustomer.payload);
  const domesticSale = await post(seller, '/api/sales', { customerId: partner.id,
    items: [{ sku: 'CAIXA', quantity: 1, unitPriceMinor: 1600 }] });
  assert.equal(domesticSale.statusCode, 201, domesticSale.payload);
  const domesticId = domesticSale.json().order.id;
  const domesticActions = `/api/sales/${domesticId}/actions`;
  for (const [actor, action, payload] of [
    [salesManager, 'confirm', {}],
    [warehouse, 'allocate', { allocationId: 'FD-RES', items: [{ sku: 'CAIXA', positionId: 'principal', quantity: 1 }] }],
    [warehouse, 'ship', { shipmentId: 'FD-SAI', items: [{ allocationId: 'FD-RES', sku: 'CAIXA', positionId: 'principal', quantity: 1 }] }],
    [billing, 'invoice', { invoiceId: 'FD-FAT', items: [{ shipmentId: 'FD-SAI', sku: 'CAIXA', quantity: 1 }] }],
  ]) {
    const result = await post(actor, `${domesticActions}/${action}`, payload);
    assert.equal(result.statusCode, 200, result.payload);
  }
  const domesticSalePath = `/api/sales/${domesticId}`;
  const salesTimelinePath = `${domesticSalePath}/timeline/export`;
  await get(salesTimelinePath, otherBranch, 404);
  await get(salesTimelinePath, otherCompany, 404);
  assert.equal((await app.inject({ url: salesTimelinePath })).statusCode, 401);
  const { order: domesticSaleDetail } = await get(domesticSalePath, seller);
  const salesTimelineDownload = await app.inject({ url: salesTimelinePath, headers: { cookie: seller } });
  assert.equal(salesTimelineDownload.statusCode, 200, salesTimelineDownload.payload);
  assert.equal(salesTimelineDownload.headers['content-disposition'], 'attachment; filename="historico-venda.json"');
  assert.equal(salesTimelineDownload.headers['cache-control'], 'private, no-store');
  assert.ok(domesticSaleDetail.timeline.some(event => event.action === 'invoice' && event.actorId));
  assert.deepEqual(salesTimelineDownload.json(), {
    schemaVersion: 1, orderId: domesticId, status: domesticSaleDetail.status, timeline: domesticSaleDetail.timeline,
  });
  const eligibility = await app.inject({ url: '/api/fiscal/outbound/eligible-invoices', headers: { cookie: billing } });
  assert.ok(eligibility.json().invoices.some(row => row.saleId === domesticId && row.invoiceId === 'FD-FAT'));
  const fiscalDraft = await post(billing, '/api/fiscal/outbound/drafts', { saleId: domesticId, invoiceId: 'FD-FAT' });
  assert.equal(fiscalDraft.statusCode, 201, fiscalDraft.payload);
  const reviewedDraft = await post(fiscalReviewer, `/api/fiscal/outbound/drafts/${fiscalDraft.json().draft.id}/actions/ready`, { reason: 'Dados conferidos no cenário sintético' });
  assert.equal(reviewedDraft.statusCode, 200, reviewedDraft.payload);
  assert.equal(reviewedDraft.json().draft.status, 'READY');
  assert.equal(reviewedDraft.json().draft.verification, 'unverified');
  const fiscalListPath = '/api/fiscal/outbound/drafts';
  const readyFiscalDrafts = await get(`${fiscalListPath}?saleId=${domesticId}&status=READY`, billing);
  assert.ok(readyFiscalDrafts.drafts.some(row => row.id === reviewedDraft.json().draft.id));
  assert.ok(readyFiscalDrafts.drafts.every(row => row.status === 'READY'));
  assert.deepEqual((await get(`${fiscalListPath}?saleId=${domesticId}&status=DRAFT`, billing)).drafts, []);
  assert.equal((await get(`${fiscalListPath}?status=INVALID`, billing, 400)).code, 'INVALID_FISCAL_OUT_STATUS');
  await get(`${fiscalListPath}?status=READY`, requester, 403);
  const outboundRegistryPath = `${fiscalListPath}/export?saleId=${domesticId}&status=READY`;
  await get(outboundRegistryPath, requester, 403);
  const outboundRegistryFile = await app.inject({ url: outboundRegistryPath, headers: { cookie: billing } });
  assert.equal(outboundRegistryFile.statusCode, 200, outboundRegistryFile.payload);
  assert.equal(outboundRegistryFile.headers['content-disposition'], 'attachment; filename="rascunhos-fiscais-saida.json"');
  assert.equal(outboundRegistryFile.headers['cache-control'], 'private, no-store');
  const outboundMetadata = readyFiscalDrafts.drafts.map(({ id, saleId, status, environment, createdAt, reviewedAt, cancelledAt }) =>
    ({ id, saleId, status, environment, createdAt, reviewedAt, cancelledAt }));
  assert.deepEqual(outboundRegistryFile.json(), { schemaVersion: 1, filters: { saleId: domesticId, status: 'READY' }, drafts: outboundMetadata, truncated: false });
  const outboundPageQuery = `saleId=${domesticId}&status=READY&limit=1&cursor=${reviewedDraft.json().draft.id}`;
  const outboundTerminal = await get(`${fiscalListPath}?${outboundPageQuery}`, billing);
  assert.deepEqual(outboundTerminal, { drafts: [], filteredCount: '1', nextCursor: null, truncated: false });
  assert.deepEqual(await get(`${fiscalListPath}/export?${outboundPageQuery}`, billing), {
    schemaVersion: 1, ...outboundTerminal,
    filters: { saleId: domesticId, status: 'READY', limit: 1, cursor: reviewedDraft.json().draft.id },
  });
  const outboundDossierPath = `${fiscalListPath}/${reviewedDraft.json().draft.id}/export`;
  const outboundDossierFile = await app.inject({ url: outboundDossierPath, headers: { cookie: billing } });
  assert.equal(outboundDossierFile.statusCode, 200, outboundDossierFile.payload);
  assert.equal(outboundDossierFile.headers['content-disposition'], 'attachment; filename="dossie-preparacao-fiscal-saida.json"');
  assert.equal(outboundDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(outboundDossierFile.json(), { schemaVersion: 1, draft: reviewedDraft.json().draft });
  const historicalOutboundDay = reviewedDraft.json().draft.reviewedAt.slice(0, 10);
  const historicalOutboundQuery = `asOf=${historicalOutboundDay}&saleId=${domesticId}&status=READY`;
  const historicalOutboundPage = await get(`${fiscalListPath}?${historicalOutboundQuery}`, billing);
  assert.equal(historicalOutboundPage.asOf, historicalOutboundDay);
  assert.equal(historicalOutboundPage.filteredCount, '1');
  assert.deepEqual((await get(`${fiscalListPath}/export?${historicalOutboundQuery}`, billing)).drafts, outboundMetadata);
  assert.deepEqual(await get(`${outboundDossierPath}?asOf=${historicalOutboundDay}`, billing),
    { ...outboundDossierFile.json(), asOf: historicalOutboundDay });
  assert.equal((await get(`${outboundDossierPath}?asOf=2000-01-01`, billing, 404)).code, 'FISCAL_OUT_DRAFT_NOT_FOUND');
  const outboundComparisonPath = `${fiscalListPath}/${reviewedDraft.json().draft.id}/comparison`;
  const outboundComparison = await get(outboundComparisonPath, fiscalReviewer);
  const reviewedOutboundLines = reviewedDraft.json().draft.lines;
  assert.deepEqual(outboundComparison, { schemaVersion: 1, draftId: reviewedDraft.json().draft.id,
    status: 'READY', environment: 'sandbox', verification: 'unverified',
    comparisonStatus: 'MATCHED', originIssue: null, changedSections: [], canReview: false, lineComparison: {
      summary: { matched: reviewedOutboundLines.length, changed: 0, added: 0, removed: 0 },
      rows: reviewedOutboundLines.map(line => ({ sku: line.sku, shipmentId: line.shipmentId,
        status: 'MATCHED', changedFields: [], recorded: line, current: line })),
    } });
  await get(outboundComparisonPath, requester, 403);
  const outboundComparisonFile = await app.inject({ url: `${outboundComparisonPath}?download=1`, headers: { cookie: fiscalReviewer } });
  assert.equal(outboundComparisonFile.statusCode, 200, outboundComparisonFile.payload);
  assert.equal(outboundComparisonFile.headers['content-disposition'], 'attachment; filename="conferencia-preparacao-fiscal-saida.json"');
  assert.equal(outboundComparisonFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(outboundComparisonFile.json(), outboundComparison);
  const outboundByShipmentPath = `${outboundComparisonPath}?shipmentTotals=1`;
  const outboundByShipment = await get(outboundByShipmentPath, fiscalReviewer);
  assert.ok(outboundByShipment.shipmentComparison.rows.length > 0);
  assert.ok(outboundByShipment.shipmentComparison.rows.every(row => row.changeMinor === '0'));
  assert.deepEqual(await get(`${outboundByShipmentPath}&download=1`, fiscalReviewer), outboundByShipment);
  const outboundLineFilters = { lineStatus: 'MATCHED', shipmentId: reviewedOutboundLines[0].shipmentId };
  const outboundLineQuery = new URLSearchParams(outboundLineFilters);
  const outboundLineSelection = await get(`${outboundByShipmentPath}&${outboundLineQuery}`, fiscalReviewer);
  assert.deepEqual(outboundLineSelection.filters, outboundLineFilters);
  assert.deepEqual(outboundLineSelection.shipmentComparison, outboundByShipment.shipmentComparison);
  assert.deepEqual(outboundLineSelection.lineComparison.summary, outboundByShipment.lineComparison.summary);
  assert.deepEqual(outboundLineSelection.lineComparison.rows, outboundByShipment.lineComparison.rows
    .filter(row => row.shipmentId === outboundLineFilters.shipmentId));
  assert.equal(outboundLineSelection.lineComparison.filteredCount, outboundLineSelection.lineComparison.rows.length);
  assert.deepEqual(await get(`${outboundByShipmentPath}&${outboundLineQuery}&download=1`, fiscalReviewer), outboundLineSelection);
  await get(outboundDossierPath, requester, 403);
  await get(`${fiscalListPath}/${randomUUID()}/export`, fiscalReviewer, 404);

  const privacyUrl = '/api/privacy/requests';
  const requestBody = { externalReference: randomUUID(), requestType: 'ACCESS', receivedDate: '2026-12-20' };
  const unknownField = await post(privacyIntake, privacyUrl, { ...requestBody, extra: 'dado que não pertence ao cadastro' });
  assert.equal(unknownField.statusCode, 400, unknownField.payload);
  const recordedRequest = await post(privacyIntake, privacyUrl, requestBody);
  assert.equal(recordedRequest.statusCode, 201, recordedRequest.payload);
  const requestPath = `${privacyUrl}/${recordedRequest.json().request.id}`;
  for (const [actor, action, payload] of [
    [privacyOfficer, 'verify', { verificationOutcome: 'VERIFIED' }], [privacyDecider, 'decide', { decision: 'APPROVED' }], [privacyCloser, 'close', {}],
  ]) {
    const actionResult = await post(actor, `${requestPath}/actions/${action}`, { ...payload, effectiveDate: '2026-12-20', evidenceReference: randomUUID() });
    assert.equal(actionResult.statusCode, 200, actionResult.payload);
  }
  const closure = await app.inject({ url: requestPath, headers: { cookie: privacyCloser } });
  assert.equal(closure.json().request.status, 'CLOSED');
  await get(`${requestPath}/export`, controller, 403);
  const privacyDossier = await app.inject({ url: `${requestPath}/export`, headers: { cookie: privacyCloser } });
  assert.equal(privacyDossier.statusCode, 200, privacyDossier.payload);
  assert.equal(privacyDossier.headers['content-disposition'], 'attachment; filename="trilha-solicitacao-privacidade.json"');
  assert.equal(privacyDossier.headers['cache-control'], 'private, no-store');
  const privacyDossierReport = privacyDossier.json();
  assert.equal(privacyDossierReport.requestId, closure.json().request.id);
  assert.equal(privacyDossierReport.elapsedToClosureDays, 0);
  assert.deepEqual(privacyDossierReport.stages.map(stage => stage.daysSincePrevious), [null, 0, 0, 0]);
  assert.doesNotMatch(privacyDossier.payload, /externalReference|evidenceReference|actorId|createdBy/);
  const closedPrivacyRequests = await get(`${privacyUrl}?status=CLOSED`, privacyCloser);
  assert.ok(closedPrivacyRequests.requests.some(row => row.id === recordedRequest.json().request.id));
  assert.ok(closedPrivacyRequests.requests.every(row => row.status === 'CLOSED'));
  const closedPrivacyAges = await get(`${privacyUrl}?status=CLOSED&stageAge=1`, privacyCloser);
  assert.ok(closedPrivacyAges.requests.length > 0 && closedPrivacyAges.requests.every(row => row.stageAgeDays === null));
  const closedPrivacyAgeFile = await get(`${privacyUrl}/export?status=CLOSED&stageAge=1`, privacyCloser);
  assert.ok(closedPrivacyAgeFile.requests.every(row => row.stageAgeDays === null));
  const privacySummaryQuery = '?status=CLOSED&limit=1&summary=1';
  const privacySummary = await get(`${privacyUrl}${privacySummaryQuery}`, privacyCloser);
  assert.ok(privacySummary.summary.every(row => row.status === 'CLOSED'));
  assert.equal(privacySummary.summary.reduce((sum, row) => sum + BigInt(row.count), 0n), BigInt(privacySummary.total));
  assert.deepEqual((await get(`${privacyUrl}/export${privacySummaryQuery}`, privacyCloser)).summary, privacySummary.summary);
  const privacyOpenStageQuery = '?limit=1&stageSummary=1';
  await get(`${privacyUrl}${privacyOpenStageQuery}`, controller, 403);
  const privacyOpenStages = await get(`${privacyUrl}${privacyOpenStageQuery}`, privacyCloser);
  assert.ok(privacyOpenStages.stageSummary.every(row => row.status !== 'CLOSED'));
  const privacyStageFile = await get(`${privacyUrl}/export${privacyOpenStageQuery}`, privacyCloser);
  assert.equal(privacyStageFile.filters.stageSummary, '1');
  assert.deepEqual(privacyStageFile.stageSummary, privacyOpenStages.stageSummary);
  const closureDate = closure.json().request.closureDate;
  const closureWindow = `?closedFrom=${closureDate}&closedTo=${closureDate}&limit=1&summary=1`;
  const closureWindowReport = await get(`${privacyUrl}${closureWindow}`, privacyCloser);
  assert.deepEqual(closureWindowReport.requests.map(row => row.id), [recordedRequest.json().request.id]);
  assert.deepEqual((await get(`${privacyUrl}/export${closureWindow}`, privacyCloser)).summary, closureWindowReport.summary);
  const privacyResolutionQuery = `${closureWindow}&resolution=1&minResolutionDays=0`;
  const privacyResolution = await get(`${privacyUrl}${privacyResolutionQuery}`, privacyCloser);
  assert.equal(privacyResolution.resolutionSummary[0].count, '1');
  assert.ok(Number.isInteger(privacyResolution.requests[0].resolutionDays));
  const privacyResolutionExport = await get(`${privacyUrl}/export${privacyResolutionQuery}`, privacyCloser);
  assert.deepEqual(privacyResolutionExport.resolutionSummary, privacyResolution.resolutionSummary);
  assert.equal(privacyResolutionExport.requests[0].resolutionDays, privacyResolution.requests[0].resolutionDays);
  assert.doesNotMatch(JSON.stringify(privacyResolutionExport), /externalReference|createdBy|evidenceReference/);
  const receivedPrivacyQuery = new URLSearchParams({ receivedFrom: requestBody.receivedDate, receivedTo: requestBody.receivedDate,
    requestId: recordedRequest.json().request.id, summary: '1', limit: '1' });
  const receivedPrivacyPage = await get(`${privacyUrl}?${receivedPrivacyQuery}`, privacyCloser);
  assert.equal(receivedPrivacyPage.total, '1');
  const receivedPrivacyFile = await get(`${privacyUrl}/export?${receivedPrivacyQuery}`, privacyCloser);
  assert.deepEqual(receivedPrivacyFile.summary, receivedPrivacyPage.summary);
  assert.equal(receivedPrivacyFile.filters.receivedFrom, requestBody.receivedDate);
  assert.doesNotMatch(JSON.stringify(receivedPrivacyFile), /externalReference|evidenceReference|createdBy/);
  assert.ok(!(await get(`${privacyUrl}?status=RECEIVED`, privacyIntake)).requests.some(row => row.id === recordedRequest.json().request.id));
  assert.equal((await get(`${privacyUrl}?status=INVALID`, privacyIntake, 400)).code, 'INVALID_PRIVACY_STATUS');
  await get(`${privacyUrl}?status=CLOSED`, controller, 403);
  assert.deepEqual(await get(`${privacyUrl}?status=CLOSED&requestType=ACCESS`, privacyCloser), closedPrivacyRequests);
  const correctionRequest = await post(privacyIntake, privacyUrl, {
    ...requestBody, externalReference: randomUUID(), requestType: 'RECTIFICATION', targetDate: '2026-12-26',
  });
  assert.equal(correctionRequest.statusCode, 201, correctionRequest.payload);
  const privacyFirstPage = await get(`${privacyUrl}?limit=1`, privacyIntake);
  assert.ok(privacyFirstPage.nextCursor);
  const privacyPageQuery = `limit=1&cursor=${privacyFirstPage.nextCursor}`;
  const privacySecondPage = await get(`${privacyUrl}?${privacyPageQuery}`, privacyIntake);
  const privacyPagedFile = await get(`${privacyUrl}/export?${privacyPageQuery}`, privacyIntake);
  assert.equal(privacySecondPage.total, privacyFirstPage.total);
  assert.equal(privacyPagedFile.nextCursor, privacySecondPage.nextCursor);
  assert.notEqual(privacySecondPage.requests[0].id, privacyFirstPage.requests[0].id);
  assert.deepEqual(privacyPagedFile.requests.map(row => row.id), privacySecondPage.requests.map(row => row.id));
  const correctionQueue = await get(`${privacyUrl}?status=RECEIVED&requestType=RECTIFICATION`, privacyIntake);
  assert.deepEqual(correctionQueue.requests.map(row => row.id), [correctionRequest.json().request.id]);
  const privacyRegistryExport = `${privacyUrl}/export?status=RECEIVED&requestType=RECTIFICATION`;
  await get(privacyRegistryExport, controller, 403);
  const privacyRegistryFile = await app.inject({ url: privacyRegistryExport, headers: { cookie: privacyIntake } });
  assert.equal(privacyRegistryFile.statusCode, 200, privacyRegistryFile.payload);
  assert.equal(privacyRegistryFile.headers['content-disposition'], 'attachment; filename="solicitacoes-privacidade.json"');
  assert.equal(privacyRegistryFile.headers['cache-control'], 'private, no-store');
  const minimizedRequests = correctionQueue.requests.map(({ id, requestType, status, receivedDate, targetDate, verificationDate, decisionDate, closureDate, targetStatus }) =>
    ({ id, requestType, status, receivedDate, targetDate, verificationDate, decisionDate, closureDate, targetStatus }));
  assert.deepEqual(privacyRegistryFile.json(), { schemaVersion: 1, filters: { status: 'RECEIVED', requestType: 'RECTIFICATION' },
    requests: minimizedRequests, truncated: false });
  const privacyTargetSelection = { requestId: correctionRequest.json().request.id, targetFrom: '2026-12-26', targetTo: '2026-12-26' };
  const privacyTargetQuery = new URLSearchParams(privacyTargetSelection);
  assert.deepEqual(await get(`${privacyUrl}?${privacyTargetQuery}`, privacyIntake), correctionQueue);
  assert.deepEqual(await get(`${privacyUrl}/export?${privacyTargetQuery}`, privacyIntake), {
    schemaVersion: 1, filters: { status: null, requestType: null, ...privacyTargetSelection }, requests: minimizedRequests, truncated: false,
  });
  const selectedTargetStatus = correctionQueue.requests[0].targetStatus;
  assert.ok(['OVERDUE', 'DUE_TODAY', 'UPCOMING'].includes(selectedTargetStatus));
  assert.deepEqual(await get(`${privacyUrl}/export?${privacyTargetQuery}&targetStatus=${selectedTargetStatus}`, privacyIntake), {
    schemaVersion: 1, filters: { status: null, requestType: null, ...privacyTargetSelection, targetStatus: selectedTargetStatus },
    requests: minimizedRequests, truncated: false,
  });
  assert.deepEqual(await get(`${privacyUrl}?status=CLOSED&requestType=RECTIFICATION`, privacyCloser), { requests: [] });
  assert.equal((await get(`${privacyUrl}?requestType=INVALID`, privacyIntake, 400)).code, 'INVALID_PRIVACY_TYPE');
  await get(`${privacyUrl}?requestType=ACCESS`, controller, 403);
  assert.equal((await app.inject({ url: requestPath, headers: { cookie: controller } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/purchases', headers: { cookie: privacyCloser } })).statusCode, 403);

  const preflight = `/api/sped/ecd/preflight?period=${date}&download=1`;
  const packageResponse = await app.inject({ url: preflight, headers: { cookie: controller } });
  assert.equal(packageResponse.statusCode, 200, packageResponse.payload);
  assert.match(packageResponse.headers['content-disposition'], /attachment; filename="conferencia-contabil-[0-9-]+\.json"/);
  assert.equal(packageResponse.headers['cache-control'], 'private, no-store');
  const { report: ecdReport } = packageResponse.json();
  assert.equal(ecdReport.kind, 'ECD_INTERNAL_PREFLIGHT');
  assert.equal(ecdReport.readyForSubmission, false);
  assert.equal(ecdReport.schemaVersion, 2);
  assert.deepEqual(ecdReport.ledgerIntegrity, {
    entryCount: String(ecdReport.entries.length), issueCount: '0', filteredIssueCount: '0', issueSummary: [], issues: [], truncated: false,
  });
  const filteredEcd = await get(`${preflight}&issue=NO_LINES&currency=BRL`, controller);
  assert.deepEqual(filteredEcd.report.ledgerIntegrity, {
    ...ecdReport.ledgerIntegrity, filters: { issue: 'NO_LINES', currency: 'BRL' },
  });
  const pagedEcd = await get(`${preflight}&limit=1`, controller);
  assert.deepEqual(pagedEcd.report.ledgerIntegrity, {
    ...ecdReport.ledgerIntegrity, filters: { limit: 1 }, nextCursor: null,
  });
  assert.equal(ecdReport.openingBalances.status, 'AVAILABLE');
  assert.ok(ecdReport.openingBalances.balances.some(row => row.currency === 'BRL'));
  assert.match(ecdReport.balanceContinuity.previousPeriod, /^\d{4}-\d{2}$/);
  assert.equal(ecdReport.balanceContinuity.differenceCount, 0);
  assert.deepEqual(ecdReport.balanceContinuity.differences, []);
  assert.ok(['MATCHED', 'NO_DATA'].includes(ecdReport.balanceContinuity.status));
  assert.equal(ecdReport.periodStatus, 'OPEN');
  assert.ok(ecdReport.currencyTotals.some(row => row.currency === 'BRL' && row.balanced));
  assert.equal((await app.inject({ url: preflight, headers: { cookie: requester } })).statusCode, 403);
  const companyPreflightPath = `/api/sped/ecd/company-preflight?period=${date}`;
  await get(companyPreflightPath, controller, 403);
  const companyPreflight = await get(companyPreflightPath, localAccountingManager);
  assert.equal(companyPreflight.report.period, date);
  assert.equal(companyPreflight.report.readyForSubmission, false);
  assert.ok(companyPreflight.report.branches.some(branch => branch.id === 'horizonte-sp'));
  const companyPreflightDownload = await app.inject({
    url: `${companyPreflightPath}&download=1`, headers: { cookie: localAccountingManager },
  });
  assert.equal(companyPreflightDownload.statusCode, 200, companyPreflightDownload.payload);
  assert.equal(companyPreflightDownload.headers['content-disposition'], `attachment; filename="conferencia-empresa-${date}.json"`);
  assert.deepEqual(companyPreflightDownload.json(), companyPreflight);
  const companyContinuityPath = `${companyPreflightPath}&continuity=1`;
  const companyContinuity = await get(companyContinuityPath, localAccountingManager);
  assert.equal(companyContinuity.report.previousPeriod, ecdReport.balanceContinuity.previousPeriod);
  assert.ok(companyContinuity.report.branches.find(branch => branch.id === 'horizonte-sp').balanceContinuity);
  assert.deepEqual(await get(`${companyContinuityPath}&download=1`, localAccountingManager), companyContinuity);

  const serviceUrl = '/api/fiscal/services';
  const serviceProfile = await post(fiscalReviewer, `${serviceUrl}/profiles`, { municipalityCode: '3550308', municipalityName: 'São Paulo',
    authorityLabel: 'Emissor declarado para teste', integrationModel: 'NATIONAL_SANDBOX' });
  assert.equal(serviceProfile.statusCode, 201, serviceProfile.payload);
  const stagedService = await post(billing, `${serviceUrl}/drafts`, { profileId: serviceProfile.json().profile.id, customerId: partner.id,
    reference: 'SV-PILOTO-1', description: 'Serviço sintético de teste', performedOn: '2026-12-20', amountMinor: 10000 });
  assert.equal(stagedService.statusCode, 201, stagedService.payload);
  const serviceDraft = stagedService.json().draft;
  assert.equal(serviceDraft.profile.version, 1);
  const servicePreflightPath = `${serviceUrl}/drafts/${serviceDraft.id}/preflight`;
  await get(servicePreflightPath, requester, 403);
  const servicePreflight = await get(servicePreflightPath, fiscalReviewer);
  assert.equal(servicePreflight.canReview, true);
  assert.equal(servicePreflight.municipalProfile.status, 'CURRENT');
  assert.equal(servicePreflight.customer.status, 'CURRENT');
  assert.equal((await get(servicePreflightPath, billing)).canReview, false);
  const servicePreflightDownload = await app.inject({ url: `${servicePreflightPath}?download=1`, headers: { cookie: fiscalReviewer } });
  assert.equal(servicePreflightDownload.statusCode, 200, servicePreflightDownload.payload);
  assert.equal(servicePreflightDownload.headers['content-disposition'], 'attachment; filename="pre-conferencia-servicos.json"');
  assert.equal(servicePreflightDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(servicePreflightDownload.json(), servicePreflight);
  const serviceApproved = await post(fiscalReviewer, `${serviceUrl}/drafts/${serviceDraft.id}/actions/ready`, { reason: 'Dados internos revisados' });
  assert.equal(serviceApproved.statusCode, 200, serviceApproved.payload);
  assert.equal(serviceApproved.json().draft.verification, 'unverified');
  assert.deepEqual(await get(servicePreflightPath, fiscalReviewer), { ...servicePreflight, status: 'READY', canReview: false });
  const serviceDossierPath = `${serviceUrl}/drafts/${serviceDraft.id}/dossier`;
  await get(serviceDossierPath, requester, 403);
  const serviceDossier = await get(serviceDossierPath, billing);
  assert.deepEqual(serviceDossier, { schemaVersion: 1, draft: {
    id: serviceDraft.id, status: 'READY', performedOn: serviceDraft.performedOn, municipalityCode: '3550308', profileVersion: 1,
    integrationModel: 'NATIONAL_SANDBOX', environment: 'sandbox', verification: 'unverified', profileId: serviceDraft.profile.id,
  }, events: [
    { action: 'PREPARED', actorId: serviceDraft.createdBy, occurredAt: serviceDraft.createdAt },
    { action: 'REVIEWED', actorId: serviceApproved.json().draft.reviewedBy, occurredAt: serviceApproved.json().draft.reviewedAt },
  ] });
  const serviceDossierFile = await app.inject({ url: `${serviceDossierPath}?download=1`, headers: { cookie: fiscalReviewer } });
  assert.equal(serviceDossierFile.statusCode, 200, serviceDossierFile.payload);
  assert.equal(serviceDossierFile.headers['content-disposition'], 'attachment; filename="dossie-preparacao-fiscal-servicos.json"');
  assert.equal(serviceDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(serviceDossierFile.json(), serviceDossier);
  const readyMunicipalDrafts = await get(`${serviceUrl}?status=READY`, billing);
  assert.ok(readyMunicipalDrafts.drafts.some(row => row.id === serviceDraft.id));
  assert.ok(readyMunicipalDrafts.drafts.every(row => row.status === 'READY'));
  const currentProfileQuery = '?status=READY&profileState=CURRENT';
  const currentProfileRegistry = await get(`${serviceUrl}${currentProfileQuery}`, billing);
  assert.equal(currentProfileRegistry.drafts.find(row => row.id === serviceDraft.id).profileState, 'CURRENT');
  const currentProfileFile = await get(`${serviceUrl}/drafts/export${currentProfileQuery}`, billing);
  assert.equal(currentProfileFile.filters.profileState, 'CURRENT');
  assert.equal(currentProfileFile.drafts.find(row => row.id === serviceDraft.id).profileState, 'CURRENT');
  const pendingMunicipalDrafts = await get(`${serviceUrl}?status=DRAFT`, billing);
  assert.ok(!pendingMunicipalDrafts.drafts.some(row => row.id === serviceDraft.id));
  assert.deepEqual(pendingMunicipalDrafts.profiles, readyMunicipalDrafts.profiles);
  assert.equal((await get(`${serviceUrl}?status=INVALID`, billing, 400)).code, 'INVALID_SERVICE_FISCAL_STATUS');
  await get(`${serviceUrl}?status=READY`, requester, 403);
  const serviceDraftRegistryPath = `${serviceUrl}/drafts/export?status=READY`;
  await get(serviceDraftRegistryPath, requester, 403);
  const serviceDraftRegistryFile = await app.inject({ url: serviceDraftRegistryPath, headers: { cookie: billing } });
  assert.equal(serviceDraftRegistryFile.statusCode, 200, serviceDraftRegistryFile.payload);
  assert.equal(serviceDraftRegistryFile.headers['content-disposition'], 'attachment; filename="preparacoes-fiscais-servicos.json"');
  assert.equal(serviceDraftRegistryFile.headers['cache-control'], 'private, no-store');
  const serviceDraftMetadata = readyMunicipalDrafts.drafts.map(({ id, status, performedOn, profile, environment, verification, createdAt, reviewedAt, cancelledAt }) => ({
    id, status, performedOn, municipalityCode: profile.municipalityCode, profileVersion: profile.version,
    integrationModel: profile.integrationModel, environment, verification, createdAt, reviewedAt, cancelledAt,
  }));
  assert.deepEqual(serviceDraftRegistryFile.json(), { schemaVersion: 1, filters: { status: 'READY' }, drafts: serviceDraftMetadata, truncated: false });
  const serviceReadyPage = await get(`${serviceUrl}?status=READY&limit=1`, billing);
  assert.equal(serviceReadyPage.filteredCount, String(readyMunicipalDrafts.drafts.length));
  assert.equal(serviceReadyPage.drafts[0].id, readyMunicipalDrafts.drafts[0].id);
  const serviceReadyExport = await get(`${serviceDraftRegistryPath}&limit=1`, billing);
  assert.deepEqual(serviceReadyExport.drafts, serviceDraftMetadata.slice(0, 1));
  assert.equal(serviceReadyExport.nextCursor, serviceReadyPage.nextCursor);
  const serviceSummaryQuery = 'status=READY&municipalityCode=3550308&summary=1&limit=1';
  const serviceSummaryPage = await get(`${serviceUrl}?${serviceSummaryQuery}`, billing);
  assert.deepEqual(serviceSummaryPage.summary, [
    { status: 'READY', integrationModel: 'NATIONAL_SANDBOX', profileState: 'CURRENT', count: '1' },
  ]);
  const serviceSummaryFile = await get(`${serviceUrl}/drafts/export?${serviceSummaryQuery}`, billing);
  assert.equal(serviceSummaryFile.filters.summary, '1');
  assert.deepEqual(serviceSummaryFile.summary, serviceSummaryPage.summary);
  assert.equal((await get(`${serviceUrl}?summary=0`, billing, 400)).code, 'INVALID_SERVICE_FISCAL_DRAFT_SUMMARY');
  const serviceHistoricalQuery = '?asOf=2000-01-01&limit=1';
  const serviceHistoricalRegistry = await get(`${serviceUrl}${serviceHistoricalQuery}`, billing);
  assert.equal(serviceHistoricalRegistry.asOf, '2000-01-01');
  assert.equal(serviceHistoricalRegistry.filteredCount, '0');
  assert.deepEqual(serviceHistoricalRegistry.drafts, []);
  const serviceHistoricalFile = await get(`${serviceUrl}/drafts/export${serviceHistoricalQuery}`, billing);
  assert.equal(serviceHistoricalFile.filters.asOf, '2000-01-01');
  assert.deepEqual(serviceHistoricalFile.drafts, serviceHistoricalRegistry.drafts);
  const serviceDraftFilters = { status: 'READY', municipalityCode: '3550308', integrationModel: 'NATIONAL_SANDBOX',
    performedFrom: '2026-12-20', performedTo: '2026-12-20' };
  const serviceDraftQuery = new URLSearchParams(serviceDraftFilters);
  const selectedMunicipalDrafts = await get(`${serviceUrl}?${serviceDraftQuery}`, billing);
  assert.deepEqual(selectedMunicipalDrafts.drafts.map(row => row.id), [serviceDraft.id]);
  assert.deepEqual(selectedMunicipalDrafts.profiles, readyMunicipalDrafts.profiles);
  assert.deepEqual(await get(`${serviceUrl}/drafts/export?${serviceDraftQuery}`, billing), {
    schemaVersion: 1, filters: serviceDraftFilters, drafts: serviceDraftMetadata.filter(row => row.id === serviceDraft.id), truncated: false,
  });
  const serviceProfilesExportPath = `${serviceUrl}/profiles/export`;
  await get(serviceProfilesExportPath, requester, 403);
  const serviceProfilesDownload = await app.inject({ url: serviceProfilesExportPath, headers: { cookie: billing } });
  assert.equal(serviceProfilesDownload.statusCode, 200, serviceProfilesDownload.payload);
  assert.equal(serviceProfilesDownload.headers['content-disposition'], 'attachment; filename="perfis-municipais-servicos-teste.json"');
  assert.equal(serviceProfilesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(serviceProfilesDownload.json(), { schemaVersion: 1, profiles: readyMunicipalDrafts.profiles.map(({
    id, municipalityCode, municipalityName, authorityLabel, integrationModel, version, current,
  }) => ({ id, municipalityCode, municipalityName, authorityLabel, integrationModel, version, current })) });

  const [rolloutPlanner, rolloutApprover] = await Promise.all(['rollout_planner', 'rollout_approver'].map(role => login(`horizonte-sp-${role}`)));
  const rolloutUrl = '/api/rollout/waves';
  const wave = await post(rolloutPlanner, rolloutUrl, { name: 'Onda piloto de São Paulo', plannedStartDate: '2027-01-10' });
  assert.equal(wave.statusCode, 201, wave.payload);
  const wavePath = `${rolloutUrl}/${wave.json().wave.id}`;
  const cutoverBundlePath = `${wavePath}/evidence-bundle`;
  const pilotAcceptancePath = `${wavePath}/pilot-acceptance-readiness`;
  const pilotAcceptance = await get(pilotAcceptancePath, rolloutPlanner);
  assert.equal(pilotAcceptance.status, 'BLOCKED');
  assert.ok(pilotAcceptance.blockers.includes('WAVE_NOT_CONCLUDED'));
  assert.ok(pilotAcceptance.blockers.includes('CONFIRMED_ATTESTATION_MISSING'));
  assert.equal(pilotAcceptance.comparison, null);
  await get(pilotAcceptancePath, requester, 403);
  const pilotAcceptanceFile = await app.inject({ url: `${pilotAcceptancePath}?download=1`, headers: { cookie: rolloutApprover } });
  assert.equal(pilotAcceptanceFile.headers['content-disposition'], 'attachment; filename="prontidao-aceite-piloto.json"');
  assert.equal(pilotAcceptanceFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(pilotAcceptanceFile.json(), pilotAcceptance);
  const branchAcceptancesPath = '/api/rollout/pilot-acceptances';
  const branchAcceptancesQuery = `?waveId=${wave.json().wave.id}&waveStatus=DRAFT`;
  const branchAcceptances = await get(`${branchAcceptancesPath}${branchAcceptancesQuery}`, rolloutPlanner);
  assert.equal(branchAcceptances.filteredCount, '1');
  assert.equal(branchAcceptances.pageSummary.BLOCKED, 1);
  assert.deepEqual(branchAcceptances.entries.map(entry => [entry.waveId, entry.status, entry.acceptanceId]),
    [[wave.json().wave.id, 'BLOCKED', null]]);
  assert.deepEqual(branchAcceptances.pageBlockers, Object.fromEntries(pilotAcceptance.blockers.map(code => [code, 1])));
  const blockedAcceptanceQuery = `${branchAcceptancesQuery}&blocker=WAVE_NOT_CONCLUDED`;
  const filteredBlockedAcceptances = await get(`${branchAcceptancesPath}${blockedAcceptanceQuery}`, rolloutPlanner);
  assert.deepEqual(filteredBlockedAcceptances.entries, branchAcceptances.entries);
  assert.equal(filteredBlockedAcceptances.scannedCount, 1);
  assert.equal(filteredBlockedAcceptances.filters.blocker, 'WAVE_NOT_CONCLUDED');
  assert.deepEqual(await get(`${branchAcceptancesPath}/export${blockedAcceptanceQuery}`, rolloutPlanner), filteredBlockedAcceptances);
  const noMatchingAcceptance = await get(`${branchAcceptancesPath}${branchAcceptancesQuery}&blocker=ATTESTATION_REVIEW_PENDING`, rolloutPlanner);
  assert.deepEqual(noMatchingAcceptance.entries, []);
  assert.equal(noMatchingAcceptance.scannedCount, 1);
  assert.deepEqual(noMatchingAcceptance.pageBlockers, {});
  assert.equal((await get(`${branchAcceptancesPath}?blocker=UNKNOWN`, rolloutPlanner, 400)).code,
    'INVALID_PILOT_ACCEPTANCE_BLOCKER');
  const acceptanceStatusQuery = `${blockedAcceptanceQuery}&acceptanceStatus=BLOCKED`;
  assert.deepEqual(await get(`${branchAcceptancesPath}/export${acceptanceStatusQuery}`, rolloutPlanner),
    { ...filteredBlockedAcceptances, filters: { ...filteredBlockedAcceptances.filters, acceptanceStatus: 'BLOCKED' } });
  assert.equal((await get(`${branchAcceptancesPath}?acceptanceStatus=SUPERSEDED`, rolloutPlanner, 400)).code,
    'INVALID_PILOT_ACCEPTANCE_STATUS');
  const rolloutWaveCreatedOn = branchAcceptances.entries[0].createdAt.slice(0, 10);
  const branchAcceptanceDateQuery = `${branchAcceptancesQuery}&createdFrom=${rolloutWaveCreatedOn}&createdTo=${rolloutWaveCreatedOn}`;
  assert.deepEqual(await get(`${branchAcceptancesPath}/export${branchAcceptanceDateQuery}`, rolloutPlanner),
    { ...branchAcceptances, filters: { ...branchAcceptances.filters, createdFrom: rolloutWaveCreatedOn, createdTo: rolloutWaveCreatedOn } });
  const branchAcceptanceEmpty = await get(`${branchAcceptancesPath}${branchAcceptancesQuery}&createdTo=2000-01-01`, rolloutPlanner);
  assert.equal(branchAcceptanceEmpty.filteredCount, '0');
  assert.deepEqual(branchAcceptanceEmpty.pageBlockers, {});
  assert.equal((await get(`${branchAcceptancesPath}?createdFrom=2026-02-30`, rolloutPlanner, 400)).code,
    'INVALID_PILOT_ACCEPTANCE_CREATION_WINDOW');
  await get(`${branchAcceptancesPath}${branchAcceptancesQuery}`, requester, 403);
  const branchAcceptanceFile = await app.inject({ url: `${branchAcceptancesPath}/export${branchAcceptancesQuery}`,
    headers: { cookie: rolloutApprover } });
  assert.equal(branchAcceptanceFile.headers['content-disposition'], 'attachment; filename="aceites-piloto-filial.json"');
  assert.deepEqual(branchAcceptanceFile.json(), branchAcceptances);
  const pilotAcceptancesPath = `${wavePath}/pilot-acceptances`;
  assert.deepEqual(await get(pilotAcceptancesPath, rolloutPlanner), { schemaVersion: 1, acceptances: [], truncated: false });
  const pilotAcceptancesFile = await app.inject({ url: `${pilotAcceptancesPath}?download=1`, headers: { cookie: rolloutApprover } });
  assert.equal(pilotAcceptancesFile.headers['content-disposition'], 'attachment; filename="aceites-internos-piloto.json"');
  assert.deepEqual(pilotAcceptancesFile.json(), { schemaVersion: 1, acceptances: [], truncated: false });
  await get(`${pilotAcceptancesPath}?validity=1`, requester, 403);
  assert.equal((await get(`${pilotAcceptancesPath}?validity=0`, rolloutPlanner, 400)).code, 'INVALID_PILOT_ACCEPTANCE_VALIDITY');
  assert.deepEqual(await get(`${pilotAcceptancesPath}?validity=1&download=1`, rolloutPlanner), pilotAcceptancesFile.json());
  const blockedAcceptance = await post(rolloutApprover, pilotAcceptancesPath,
    { attestationId: randomUUID(), reason: 'Tentativa antes do aceite' });
  assert.equal(blockedAcceptance.statusCode, 409, blockedAcceptance.payload);
  assert.equal(blockedAcceptance.json().code, 'PILOT_ACCEPTANCE_NOT_READY');
  const rolloutClosurePath = `${wavePath}/closure-readiness`;
  await get(rolloutClosurePath, requester, 403);
  const rolloutClosure = await get(rolloutClosurePath, rolloutApprover);
  assert.equal(rolloutClosure.mode, 'CHECKLIST');
  assert.equal(rolloutClosure.status, 'BLOCKED');
  assert.deepEqual(rolloutClosure.blockers, ['WAVE_NOT_IN_PROGRESS', 'CHECKLIST_INCOMPLETE']);
  assert.equal(rolloutClosure.missingCriteria.length, 4);
  const rolloutClosureDownload = await app.inject({ url: `${rolloutClosurePath}?download=1`, headers: { cookie: rolloutPlanner } });
  assert.equal(rolloutClosureDownload.statusCode, 200, rolloutClosureDownload.payload);
  assert.match(rolloutClosureDownload.headers['content-disposition'], /prontidao-conclusao-onda\.json/);
  assert.equal(rolloutClosureDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(rolloutClosureDownload.json(), rolloutClosure);
  await get(cutoverBundlePath, requester, 403);
  const initialBundle = (await get(cutoverBundlePath, rolloutApprover)).bundle;
  assert.equal(initialBundle.schemaVersion, 1);
  assert.ok(initialBundle.gaps.includes('CHECKLIST_INCOMPLETE'));
  assert.ok(initialBundle.gaps.includes('CUTOVER_AUTHORIZATION_MISSING'));
  const earlyWave = await post(rolloutApprover, `${wavePath}/actions/approve`, { reason: 'Verificar checklist incompleto' });
  assert.equal(earlyWave.statusCode, 409, earlyWave.payload);
  for (const criterion of ['TRAINING', 'MIGRATION', 'RECONCILIATION', 'ROLLBACK']) {
    const evidence = await post(rolloutPlanner, `${wavePath}/actions/record_evidence`, { criterion, evidenceReference: `PILOTO-${criterion}`, reason: 'Evidência de ensaio' });
    assert.equal(evidence.statusCode, 200, evidence.payload);
  }
  for (const action of ['approve', 'start']) {
    const progressed = await post(rolloutApprover, `${wavePath}/actions/${action}`, { reason: 'Validação do ensaio interno' });
    assert.equal(progressed.statusCode, 200, progressed.payload);
  }
  const activeWaves = await get(`${rolloutUrl}?status=IN_PROGRESS`, rolloutPlanner);
  assert.ok(activeWaves.waves.some(row => row.id === wave.json().wave.id));
  assert.ok(activeWaves.waves.every(row => row.status === 'IN_PROGRESS'));
  assert.ok(!(await get(`${rolloutUrl}?status=DRAFT`, rolloutApprover)).waves.some(row => row.id === wave.json().wave.id));
  assert.equal((await get(`${rolloutUrl}?status=INVALID`, rolloutPlanner, 400)).code, 'INVALID_ROLLOUT_WAVE_STATUS');
  await get(`${rolloutUrl}?status=IN_PROGRESS`, requester, 403);
  const wavesExportPath = `${rolloutUrl}/export?status=IN_PROGRESS`;
  await get(wavesExportPath, requester, 403);
  const waveRegistryDownload = await app.inject({ url: wavesExportPath, headers: { cookie: rolloutPlanner } });
  assert.equal(waveRegistryDownload.statusCode, 200, waveRegistryDownload.payload);
  assert.equal(waveRegistryDownload.headers['content-disposition'], 'attachment; filename="ondas-implantacao.json"');
  assert.equal(waveRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(waveRegistryDownload.json(), { schemaVersion: 1, filters: { status: 'IN_PROGRESS' }, ...activeWaves, truncated: false });
  const parallelRunPath = wavePath + '/parallel-run';
  await get(parallelRunPath + '/export', requester, 403);
  const earlyCutover = await post(rolloutApprover, parallelRunPath + '/authorize', { reason: 'Validar pré-requisitos' });
  assert.equal(earlyCutover.statusCode, 409, earlyCutover.payload);
  for (const businessDate of ['2026-12-18', '2026-12-19']) {
    const observation = await post(rolloutPlanner, parallelRunPath + '/observations', {
      businessDate, legacyReference: 'LEG-' + businessDate, erpReference: 'ERP-' + businessDate,
      checks: [{ metric: 'Pedidos conferidos', legacyCount: 120, erpCount: 120 }], reason: 'Comparação diária dos pedidos',
    });
    assert.equal(observation.statusCode, 201, observation.payload);
    const observationPath = parallelRunPath + '/observations/' + observation.json().observation.id;
    const reviewedObservation = await post(rolloutApprover, observationPath + '/review', { decision: 'approve', reason: 'Totais reconciliados' });
    assert.equal(reviewedObservation.statusCode, 200, reviewedObservation.payload);
  }
  const parallelFilters = { from: '2026-12-19', to: '2026-12-19', status: 'APPROVED', reconciliation: 'MATCHED' };
  const parallelQuery = new URLSearchParams(parallelFilters);
  const slicedParallel = await get(`${parallelRunPath}?${parallelQuery}`, rolloutApprover);
  assert.deepEqual(slicedParallel.observations.map(row => row.businessDate), ['2026-12-19']);
  assert.equal(slicedParallel.readiness.reviewedDays, 2);
  assert.deepEqual(slicedParallel.readiness.dayCounts, { total: '2', pending: '0', rejected: '0', divergent: '0', blocked: '0' });
  assert.deepEqual(slicedParallel.readiness.blockingDays, []);
  assert.deepEqual(await get(`${parallelRunPath}/export?${parallelQuery}`, rolloutApprover), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: parallelFilters, ...slicedParallel,
  });
  const metricParallelFilters = { ...parallelFilters, metric: 'CONFERIDOS', metricResult: 'MATCHED' };
  const metricParallelQuery = new URLSearchParams(metricParallelFilters);
  const metricParallelPage = await get(`${parallelRunPath}?${metricParallelQuery}`, rolloutApprover);
  assert.deepEqual(metricParallelPage.observations, slicedParallel.observations);
  assert.deepEqual(metricParallelPage.readiness, slicedParallel.readiness);
  assert.deepEqual(await get(`${parallelRunPath}/export?${metricParallelQuery}`, rolloutApprover), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: metricParallelFilters, ...metricParallelPage,
  });
  const registeredDate = new Date(slicedParallel.observations[0].createdAt).toISOString().slice(0, 10);
  const registeredParallelFilters = { ...parallelFilters, registeredFrom: registeredDate, registeredTo: registeredDate };
  const registeredParallelQuery = new URLSearchParams(registeredParallelFilters);
  const registeredParallelPage = await get(`${parallelRunPath}?${registeredParallelQuery}`, rolloutApprover);
  assert.deepEqual(registeredParallelPage, slicedParallel);
  assert.deepEqual(await get(`${parallelRunPath}/export?${registeredParallelQuery}`, rolloutApprover), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: registeredParallelFilters, ...registeredParallelPage,
  });
  assert.equal((await get(`${parallelRunPath}?registeredTo=2026-02-29`, rolloutApprover, 400)).code, 'INVALID_PARALLEL_RUN_FILTERS');
  const divergentParallel = await get(`${parallelRunPath}?reconciliation=DIVERGENT`, rolloutApprover);
  assert.deepEqual(divergentParallel.observations, []);
  assert.deepEqual(divergentParallel.readiness, slicedParallel.readiness);
  const firstParallelPage = await get(`${parallelRunPath}?limit=1`, rolloutApprover);
  const observationComparisonPath = `${parallelRunPath}/observations/${firstParallelPage.observations[0].id}/comparison`;
  await get(observationComparisonPath, requester, 403);
  const observationComparison = await get(observationComparisonPath, rolloutApprover);
  assert.equal(observationComparison.current.id, firstParallelPage.observations[0].id);
  assert.equal(observationComparison.previous, null);
  assert.deepEqual(observationComparison.metrics, []);
  const observationComparisonFile = await app.inject({ url: `${observationComparisonPath}?download=1`, headers: { cookie: rolloutApprover } });
  assert.equal(observationComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-revisoes-operacao-paralela.json"');
  assert.deepEqual(observationComparisonFile.json(), observationComparison);
  assert.deepEqual(firstParallelPage.observations.map(row => row.businessDate), ['2026-12-19']);
  assert.equal(firstParallelPage.summary.total, '2');
  const secondParallelQuery = `limit=1&cursor=${firstParallelPage.nextCursor}`;
  const secondParallelPage = await get(`${parallelRunPath}?${secondParallelQuery}`, rolloutApprover);
  assert.deepEqual(secondParallelPage.observations.map(row => row.businessDate), ['2026-12-18']);
  assert.deepEqual(secondParallelPage.summary, firstParallelPage.summary);
  assert.deepEqual(secondParallelPage.readiness, firstParallelPage.readiness);
  assert.deepEqual(await get(`${parallelRunPath}/export?${secondParallelQuery}`, rolloutApprover), {
    schemaVersion: 1, waveId: wave.json().wave.id,
    filters: { from: null, to: null, status: null, limit: 1, cursor: firstParallelPage.nextCursor }, ...secondParallelPage,
  });
  const cutover = await post(rolloutApprover, parallelRunPath + '/authorize', { reason: 'Conferência de corte concluída' });
  assert.equal(cutover.statusCode, 200, cutover.payload);
  assert.equal(cutover.json().cutover.observationIds.length, 2);
  const authorizationAuditPath = `${parallelRunPath}/authorization-audit`;
  await get(authorizationAuditPath, requester, 403);
  const authorizationAudit = await get(authorizationAuditPath, rolloutPlanner);
  assert.equal(authorizationAudit.status, 'CONSISTENT');
  assert.equal(authorizationAudit.cutoverId, cutover.json().cutover.id);
  assert.equal(authorizationAudit.eligibleDays, '2');
  const authorizationAuditFile = await app.inject({
    url: `${authorizationAuditPath}?download=1`, headers: { cookie: rolloutPlanner },
  });
  assert.equal(authorizationAuditFile.statusCode, 200, authorizationAuditFile.payload);
  assert.equal(authorizationAuditFile.headers['content-disposition'], 'attachment; filename="conferencia-autorizacao-corte.json"');
  assert.equal(authorizationAuditFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(authorizationAuditFile.json(), authorizationAudit);
  const prematureRolloutClosure = await post(rolloutApprover, `${wavePath}/actions/conclude`, {
    reason: 'Ensaio e janela ainda aguardam confirmação',
  });
  assert.equal(prematureRolloutClosure.statusCode, 409, prematureRolloutClosure.payload);
  assert.equal(prematureRolloutClosure.json().code, 'ROLLOUT_CUTOVER_CLOSE_BLOCKED');
  const rehearsalPath = `${wavePath}/rehearsals`;
  const rehearsal = await post(rolloutPlanner, rehearsalPath, {
    reference: 'PILOTO-RETORNO-01', backupReference: 'BACKUP-01', restorationReference: 'RESTAURO-01',
    baselineCount: '9007199254740993', restoredCount: '9007199254740993', targetMinutes: 30, elapsedMinutes: 27,
    reason: 'Amostra restaurada e conferida',
  });
  assert.equal(rehearsal.statusCode, 201, rehearsal.payload);
  const rehearsalId = rehearsal.json().rehearsal.id;
  assert.equal(rehearsal.json().rehearsal.cutoverId, cutover.json().cutover.id);
  const confirmedRehearsal = await post(rolloutApprover, `${rehearsalPath}/${rehearsalId}/review`, {
    decision: 'confirm', reason: 'Contagem e prazo confirmados por revisão independente',
  });
  assert.equal(confirmedRehearsal.statusCode, 200, confirmedRehearsal.payload);
  assert.equal(confirmedRehearsal.json().rehearsal.status, 'CONFIRMED');
  const rehearsalComparisonPath = `${rehearsalPath}/${rehearsalId}/comparison`;
  await get(rehearsalComparisonPath, requester, 403);
  const rehearsalComparison = await get(rehearsalComparisonPath, rolloutPlanner);
  assert.equal(rehearsalComparison.current.id, rehearsalId);
  assert.equal(rehearsalComparison.previous, null);
  assert.equal(rehearsalComparison.variation, null);
  const rehearsalComparisonFile = await app.inject({ url: `${rehearsalComparisonPath}?download=1`, headers: { cookie: rolloutPlanner } });
  assert.equal(rehearsalComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-ensaios-corte-retorno.json"');
  assert.deepEqual(rehearsalComparisonFile.json(), rehearsalComparison);
  const rehearsalRegistry = await get(rehearsalPath, rolloutPlanner);
  assert.equal(rehearsalRegistry.rehearsals[0].restoredCount, '9007199254740993');
  const rehearsalExportPath = `${rehearsalPath}/export`;
  await get(rehearsalExportPath, requester, 403);
  const rehearsalDownload = await app.inject({ url: rehearsalExportPath, headers: { cookie: rolloutPlanner } });
  assert.equal(rehearsalDownload.statusCode, 200, rehearsalDownload.payload);
  assert.equal(rehearsalDownload.headers['content-disposition'], 'attachment; filename="ensaios-corte-retorno.json"');
  assert.equal(rehearsalDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(rehearsalDownload.json(), { schemaVersion: 1, waveId: wave.json().wave.id, ...rehearsalRegistry });
  const pagedRehearsalQuery = '?status=CONFIRMED&limit=1';
  const pagedRehearsal = await get(`${rehearsalPath}${pagedRehearsalQuery}`, rolloutPlanner);
  assert.equal(pagedRehearsal.filteredCount, 1);
  assert.equal(pagedRehearsal.rehearsals[0].id, rehearsalId);
  assert.deepEqual(await get(`${rehearsalExportPath}${pagedRehearsalQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, ...pagedRehearsal,
  });
  const rehearsalFilterQuery = '?status=CONFIRMED&outcome=WITHIN_TARGET&reference=piloto-retorno-01';
  const filteredRehearsalRegistry = await get(`${rehearsalPath}${rehearsalFilterQuery}`, rolloutPlanner);
  assert.deepEqual(filteredRehearsalRegistry, {
    ...rehearsalRegistry, filters: { status: 'CONFIRMED', outcome: 'WITHIN_TARGET', reference: 'piloto-retorno-01' },
  });
  assert.deepEqual(await get(`${rehearsalExportPath}${rehearsalFilterQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, ...filteredRehearsalRegistry,
  });
  const rehearsalDiagnosisQuery = `${rehearsalFilterQuery}&diagnosis=1`;
  const rehearsalDiagnosis = await get(`${rehearsalPath}${rehearsalDiagnosisQuery}`, rolloutPlanner);
  assert.deepEqual(rehearsalDiagnosis.rehearsals[0].diagnosis, { failureCause: null, countDelta: '0', minutesDelta: -3 });
  assert.deepEqual(await get(`${rehearsalExportPath}${rehearsalDiagnosisQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, ...rehearsalDiagnosis,
  });
  assert.deepEqual((await get(`${rehearsalPath}?failureCause=BOTH&limit=1`, rolloutPlanner)).rehearsals, []);
  const windowPath = `${wavePath}/cutover-windows`;
  const publishedWindow = await post(rolloutPlanner, windowPath, {
    startsAt: '2026-12-20T20:00:00-03:00', endsAt: '2026-12-20T23:00:00-03:00', communicatedAt: '2025-12-19T09:00:00-03:00',
    audience: 'Operação e controladoria', communicationReference: 'COMUNICADO-001', reason: 'Janela comunicada às equipes',
  });
  assert.equal(publishedWindow.statusCode, 201, publishedWindow.payload);
  const windowId = publishedWindow.json().window.id;
  const confirmedWindow = await post(rolloutApprover, `${windowPath}/${windowId}/review`, {
    decision: 'confirm', reason: 'A janela e a comunicação foram conferidas',
  });
  assert.equal(confirmedWindow.statusCode, 200, confirmedWindow.payload);
  const windowRegistry = await get(windowPath, rolloutPlanner);
  assert.equal(windowRegistry.effectiveWindowId, windowId);
  assert.equal(windowRegistry.windows[0].startsAt, '2026-12-20T23:00:00.000Z');
  const windowExportPath = `${windowPath}/export`;
  await get(windowExportPath, requester, 403);
  const windowDownload = await app.inject({ url: windowExportPath, headers: { cookie: rolloutPlanner } });
  assert.equal(windowDownload.statusCode, 200, windowDownload.payload);
  assert.equal(windowDownload.headers['content-disposition'], 'attachment; filename="janelas-comunicacao-corte.json"');
  assert.equal(windowDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(windowDownload.json(), { schemaVersion: 1, waveId: wave.json().wave.id, ...windowRegistry });
  const cutoverWindowFilters = { status: 'CONFIRMED', reference: 'comunicado-001', from: '2026-12-21', to: '2026-12-21' };
  const cutoverWindowQuery = new URLSearchParams(cutoverWindowFilters);
  assert.deepEqual(await get(`${windowPath}?${cutoverWindowQuery}`, rolloutPlanner), windowRegistry);
  assert.deepEqual(await get(`${windowExportPath}?${cutoverWindowQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: cutoverWindowFilters, ...windowRegistry,
  });
  const afterCutoverWindow = `${cutoverWindowQuery}&limit=1&beforeRevision=${windowRegistry.windows[0].revision}`;
  const cutoverNextPage = await get(`${windowPath}?${afterCutoverWindow}`, rolloutPlanner);
  assert.equal(cutoverNextPage.effectiveWindowId, windowId);
  assert.deepEqual(cutoverNextPage.windows, []);
  assert.equal(cutoverNextPage.nextBeforeRevision, null);
  for (const action of ['pause', 'resume', 'conclude']) {
    const progressed = await post(rolloutApprover, `${wavePath}/actions/${action}`, { reason: 'Acompanhar ensaio após o registro da decisão' });
    assert.equal(progressed.statusCode, 200, progressed.payload);
  }
  const completedWave = await app.inject({ url: wavePath, headers: { cookie: rolloutPlanner } });
  assert.equal(completedWave.json().wave.status, 'CONCLUDED');
  assert.ok(completedWave.json().wave.history.some(event => event.action === 'pause'));
  const pendingAcceptanceQuery = `?waveId=${wave.json().wave.id}&minimumPendingDays=0`;
  const pendingAcceptanceReport = await get(`${branchAcceptancesPath}${pendingAcceptanceQuery}`, rolloutPlanner);
  assert.equal(pendingAcceptanceReport.filteredCount, '1');
  assert.equal(pendingAcceptanceReport.entries[0].concludedAt,
    new Date(completedWave.json().wave.history.find(event => event.action === 'conclude').occurredAt).toISOString());
  assert.equal(pendingAcceptanceReport.entries[0].pendingDays, 0);
  assert.deepEqual(await get(`${branchAcceptancesPath}/export${pendingAcceptanceQuery}`, rolloutApprover), pendingAcceptanceReport);
  assert.deepEqual((await get(`${branchAcceptancesPath}?minimumPendingDays=1&waveId=${wave.json().wave.id}`, rolloutPlanner)).entries, []);
  const reacceptanceAgeQuery = `?waveId=${wave.json().wave.id}&minimumReacceptanceDays=0`;
  const reacceptanceAgeReport = await get(`${branchAcceptancesPath}${reacceptanceAgeQuery}`, rolloutPlanner);
  assert.equal(reacceptanceAgeReport.filters.minimumReacceptanceDays, 0);
  assert.equal(reacceptanceAgeReport.filteredCount, '0');
  assert.deepEqual(reacceptanceAgeReport.entries, []);
  assert.deepEqual(await get(`${branchAcceptancesPath}/export${reacceptanceAgeQuery}`, rolloutApprover), reacceptanceAgeReport);
  assert.equal((await get(`${branchAcceptancesPath}${reacceptanceAgeQuery}&minimumPendingDays=0`, rolloutPlanner, 400)).code,
    'INVALID_PILOT_ACCEPTANCE_REACCEPTANCE_AGE');
  const supportPath = `${wavePath}/support`;
  const reportedIssue = await post(rolloutPlanner, supportPath, {
    category: 'DOCUMENT_REJECTION', severity: 'HIGH', reference: 'APOIO-01', summary: 'Documento rejeitado no ensaio',
  });
  assert.equal(reportedIssue.statusCode, 201, reportedIssue.payload);
  const branchSupportPath = '/api/rollout/support/overview?severity=HIGH&status=OPEN&limit=1';
  await get(branchSupportPath, requester, 403);
  const branchSupportOverview = await get(branchSupportPath, rolloutPlanner);
  assert.equal(branchSupportOverview.summary.pending, '1');
  assert.deepEqual(branchSupportOverview.waves.map(row => [row.waveId, row.oldestIssueId]),
    [[wave.json().wave.id, reportedIssue.json().issue.id]]);
  const branchSupportFile = await app.inject({
    url: `${branchSupportPath}&download=1`, headers: { cookie: rolloutPlanner },
  });
  assert.equal(branchSupportFile.statusCode, 200, branchSupportFile.payload);
  assert.equal(branchSupportFile.headers['content-disposition'], 'attachment; filename="pendencias-pos-corte-filial.json"');
  assert.deepEqual(branchSupportFile.json(), branchSupportOverview);
  const idleSupportQuery = 'idleHours=1&minimumIdleHours=0';
  const supportTargetQuery = 'targetHours=24&targetStatus=WITHIN_TARGET';
  const branchSupportTargetPath = `${branchSupportPath}&${supportTargetQuery}`;
  const branchSupportTarget = await get(branchSupportTargetPath, rolloutPlanner);
  assert.deepEqual(branchSupportTarget.targetSummary, { overdue: '0', withinTarget: '1' });
  assert.deepEqual(branchSupportTarget.waves.map(row => [row.waveId, row.targetSummary]), [
    [wave.json().wave.id, { overdue: '0', withinTarget: '1' }],
  ]);
  assert.deepEqual(await get(`${branchSupportTargetPath}&download=1`, rolloutPlanner), branchSupportTarget);
  const supportTarget = await get(`${supportPath}?${supportTargetQuery}`, rolloutPlanner);
  assert.deepEqual(supportTarget.targetSummary, { overdue: '0', withinTarget: '1' });
  assert.deepEqual(supportTarget.issues.map(row => [row.id, row.targetStatus]), [[reportedIssue.json().issue.id, 'WITHIN_TARGET']]);
  assert.deepEqual(await get(`${supportPath}/export?${supportTargetQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { targetHours: 24, targetStatus: 'WITHIN_TARGET' }, ...supportTarget,
  });
  const supportBreakdownQuery = `${supportTargetQuery}&targetBreakdown=1`;
  const supportBreakdown = await get(`${supportPath}?${supportBreakdownQuery}`, rolloutPlanner);
  assert.deepEqual(supportBreakdown.targetBreakdown, [
    { severity: 'HIGH', status: 'OPEN', pendingRole: 'rollout_planner', overdue: '0', withinTarget: '1', oldestOverdue: null },
  ]);
  assert.deepEqual(await get(`${supportPath}/export?${supportBreakdownQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { targetHours: 24, targetStatus: 'WITHIN_TARGET', targetBreakdown: '1' },
    ...supportBreakdown,
  });
  const idleSupport = await get(`${supportPath}?${idleSupportQuery}`, rolloutPlanner);
  assert.deepEqual(idleSupport.issues.map(row => [row.id, row.idleHours, row.lastActivityAt]),
    [[reportedIssue.json().issue.id, '0', reportedIssue.json().issue.createdAt]]);
  assert.deepEqual(await get(`${supportPath}/export?${idleSupportQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { idleHours: '1', minimumIdleHours: 0 }, ...idleSupport,
  });
  const supportTimingQuery = 'stageTiming=1&pendingRole=rollout_planner';
  const supportTiming = await get(`${supportPath}?${supportTimingQuery}`, rolloutPlanner);
  assert.deepEqual(supportTiming.issues.map(row => [row.id, row.pendingRole, row.stageMinutes]),
    [[reportedIssue.json().issue.id, 'rollout_planner', { open: '0', inProgress: '0', resolved: '0' }]]);
  assert.deepEqual(await get(`${supportPath}/export?${supportTimingQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { stageTiming: '1', pendingRole: 'rollout_planner' }, ...supportTiming,
  });
  const supportTriageQuery = 'triageSummary=1&severity=HIGH&limit=1';
  const supportTriage = await get(`${supportPath}?${supportTriageQuery}`, rolloutPlanner);
  const [{ leastRecentActivityAt, ...triageGroup }] = supportTriage.triageSummary;
  assert.equal(supportTriage.triageSummary.length, 1);
  assert.equal(new Date(leastRecentActivityAt).toISOString(), reportedIssue.json().issue.createdAt);
  assert.deepEqual(triageGroup, { severity: 'HIGH', status: 'OPEN', pendingRole: 'rollout_planner', count: '1',
    leastRecentIssueId: reportedIssue.json().issue.id, leastRecentReference: 'APOIO-01', maxIdleHours: '0' });
  assert.deepEqual(await get(`${supportPath}/export?${supportTriageQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { severity: 'HIGH', limit: 1, triageSummary: '1' }, ...supportTriage,
  });
  const supportTrendDay = reportedIssue.json().issue.createdAt.slice(0, 10);
  const supportTrendPath = `${supportPath}/trend?from=${supportTrendDay}&to=${supportTrendDay}&severity=HIGH`;
  const supportTrend = await get(supportTrendPath, rolloutPlanner);
  assert.equal(supportTrend.backlogAtStart, '0');
  assert.deepEqual(supportTrend.days, [
    { day: supportTrendDay, opened: '1', reopened: '0', resolved: '0', closed: '0', backlogAtEnd: '1' },
  ]);
  const supportTrendDownload = await app.inject({
    url: `${supportTrendPath}&download=1`, headers: { cookie: rolloutPlanner },
  });
  assert.equal(supportTrendDownload.headers['content-disposition'], 'attachment; filename="evolucao-pos-corte.json"');
  assert.deepEqual(supportTrendDownload.json(), supportTrend);
  const supportStageTrendPath = `${supportTrendPath}&stageBreakdown=1`;
  const supportStageTrend = await get(supportStageTrendPath, rolloutPlanner);
  assert.deepEqual(supportStageTrend.stagesAtStart, { open: '0', inProgress: '0', resolved: '0' });
  assert.deepEqual(supportStageTrend.days[0].stagesAtEnd, { open: '1', inProgress: '0', resolved: '0' });
  assert.deepEqual(await get(`${supportStageTrendPath}&download=1`, rolloutPlanner), supportStageTrend);
  const supportCompletionPath = `${supportTrendPath}&completionTiming=1&targetHours=24`;
  const supportCompletion = await get(supportCompletionPath, rolloutPlanner);
  assert.equal(supportCompletion.filters.targetHours, 24);
  assert.deepEqual(supportCompletion.days[0].completionTiming, { measuredCount: '0', invalidChronologyCount: '0',
    minimumMinutes: null, averageMinutes: null, maximumMinutes: null, overTargetCount: '0' });
  assert.deepEqual(await get(`${supportCompletionPath}&download=1`, rolloutPlanner), supportCompletion);
  const exceptionPath = `${wavePath}/exceptions`;
  const issueIdForDecision = reportedIssue.json().issue.id;
  const highClosurePath = `${rolloutClosurePath}?severeSeverity=HIGH&severeLimit=1`;
  const stagedClosurePath = `${highClosurePath}&severeStatus=OPEN`;
  const stagedClosure = await get(stagedClosurePath, rolloutPlanner);
  assert.equal(stagedClosure.evidence.severeStatus, 'OPEN');
  assert.ok(stagedClosure.evidence.severeIssues.every(issue => issue.status === 'OPEN' && issue.openedAt));
  assert.deepEqual(await get(`${stagedClosurePath}&download=1`, rolloutPlanner), stagedClosure);
  await get(`${highClosurePath}&severeStatus=CLOSED`, rolloutPlanner, 400);
  const highClosure = await get(highClosurePath, rolloutPlanner);
  assert.equal(highClosure.evidence.severeSeverity, 'HIGH');
  assert.equal(highClosure.evidence.severeFilteredCount, '1');
  assert.deepEqual(highClosure.evidence.severeIssues.map(issue => issue.id), [issueIdForDecision]);
  const openingDate = new Date(stagedClosure.evidence.severeIssues[0].openedAt).toISOString().slice(0, 10);
  const openedClosurePath = `${stagedClosurePath}&severeOpenedFrom=${openingDate}&severeOpenedTo=${openingDate}`;
  const openedClosure = await get(openedClosurePath, rolloutPlanner);
  assert.equal(openedClosure.evidence.severeOpenedFrom, openingDate);
  assert.equal(openedClosure.evidence.severeOpenedTo, openingDate);
  assert.equal(openedClosure.evidence.severeFilteredCount, '1');
  assert.deepEqual(openedClosure.evidence.severeIssues.map(issue => issue.id), [issueIdForDecision]);
  assert.deepEqual(await get(`${openedClosurePath}&download=1`, rolloutPlanner), openedClosure);
  await get(`${highClosurePath}&severeOpenedFrom=2026-12-22&severeOpenedTo=2026-12-21`, rolloutPlanner, 400);
  const criticalClosure = await get(`${rolloutClosurePath}?severeSeverity=CRITICAL`, rolloutPlanner);
  assert.deepEqual(criticalClosure.evidence.severeIssues, []);
  assert.deepEqual(criticalClosure.blockers, highClosure.blockers);
  assert.deepEqual(await get(`${highClosurePath}&download=1`, rolloutPlanner), highClosure);
  const proposedStop = await post(rolloutPlanner, exceptionPath, {
    decision: 'INTERRUPT', issueId: issueIdForDecision, evidenceReference: 'EVID-PAUSA-01', reason: 'Ocorrência grave no piloto',
  });
  assert.equal(proposedStop.statusCode, 201, proposedStop.payload);
  const confirmedStop = await post(rolloutApprover, `${exceptionPath}/${proposedStop.json().exception.id}/review`, {
    decision: 'confirm', reason: 'A gravidade da ocorrência justifica a interrupção',
  });
  assert.equal(confirmedStop.statusCode, 200, confirmedStop.payload);
  const attestationPath = `${wavePath}/evidence-attestations`;
  const attestationDraft = await post(rolloutPlanner, attestationPath, { reason: 'Conferir dossiê no estado em que a onda foi interrompida' });
  assert.equal(attestationDraft.statusCode, 201, attestationDraft.payload);
  const attestationId = attestationDraft.json().attestation.id;
  assert.equal(attestationDraft.json().attestation.status, 'PENDING');
  const attestationHistoryQuery = `?status=PENDING&limit=1&cursor=${attestationId}`;
  const attestationHistory = await get(`${attestationPath}${attestationHistoryQuery}`, rolloutPlanner);
  assert.deepEqual(attestationHistory, { attestations: [], truncated: false, nextCursor: null, latestConfirmedId: null, hasPending: true });
  await get(`${attestationPath}/export${attestationHistoryQuery}`, requester, 403);
  assert.deepEqual(await get(`${attestationPath}/export${attestationHistoryQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id,
    filters: { status: 'PENDING', limit: 1, cursor: attestationId }, ...attestationHistory,
  });
  const continuation = { decision: 'CONTINUE', issueId: issueIdForDecision, evidenceReference: 'EVID-RETOMADA-01', reason: 'Correção verificada' };
  assert.equal((await post(rolloutPlanner, exceptionPath, continuation)).statusCode, 409);
  const supportActions = `${supportPath}/${reportedIssue.json().issue.id}/actions`;
  const startedIssue = await post(rolloutPlanner, `${supportActions}/start`, { reason: 'Triagem concluída' });
  assert.equal(startedIssue.statusCode, 200, startedIssue.payload);
  const resolvedIssue = await post(rolloutPlanner, `${supportActions}/resolve`, { reason: 'Dados corrigidos', evidenceReference: 'CORRECAO-01' });
  assert.equal(resolvedIssue.statusCode, 200, resolvedIssue.payload);
  const closedIssue = await post(rolloutApprover, `${supportActions}/close`, { reason: 'Evidência conferida' });
  assert.equal(closedIssue.statusCode, 200, closedIssue.payload);
  const supportRegistry = await get(supportPath, rolloutPlanner);
  assert.equal(supportRegistry.issues[0].status, 'CLOSED');
  assert.deepEqual((await get(`${supportPath}?${idleSupportQuery}`, rolloutPlanner)).issues, []);
  const supportExportPath = `${supportPath}/export`;
  await get(supportExportPath, requester, 403);
  const supportDownload = await app.inject({ url: supportExportPath, headers: { cookie: rolloutPlanner } });
  assert.equal(supportDownload.statusCode, 200, supportDownload.payload);
  assert.equal(supportDownload.headers['content-disposition'], 'attachment; filename="ocorrencias-pos-corte.json"');
  assert.equal(supportDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(supportDownload.json(), { schemaVersion: 1, waveId: wavePath.split('/').at(-1), ...supportRegistry });
  const supportFilters = { status: 'CLOSED', category: 'DOCUMENT_REJECTION', severity: 'HIGH', reference: 'apoio-01' };
  const supportQuery = new URLSearchParams(supportFilters);
  const filteredSupport = await get(`${supportPath}?${supportQuery}`, rolloutPlanner);
  assert.deepEqual(filteredSupport.issues.map(row => row.id), [issueIdForDecision]);
  assert.deepEqual(await get(`${supportExportPath}?${supportQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: supportFilters, ...filteredSupport,
  });
  const supportOpenedDay = filteredSupport.issues[0].createdAt.slice(0, 10);
  const supportDateFilters = { openedFrom: supportOpenedDay, openedTo: supportOpenedDay };
  const supportDateQuery = `${supportQuery}&${new URLSearchParams(supportDateFilters)}`;
  assert.deepEqual(await get(`${supportPath}?${supportDateQuery}`, rolloutPlanner), filteredSupport);
  assert.deepEqual(await get(`${supportExportPath}?${supportDateQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { ...supportFilters, ...supportDateFilters }, ...filteredSupport,
  });
  const lastSupportActivity = new Date(filteredSupport.issues[0].history.at(-1).occurredAt).toISOString();
  const supportActivityDay = lastSupportActivity.slice(0, 10);
  const supportActivityFilters = { ...supportFilters, activityFrom: supportActivityDay, activityTo: supportActivityDay };
  const supportActivityQuery = new URLSearchParams(supportActivityFilters);
  const supportActivity = await get(`${supportPath}?${supportActivityQuery}`, rolloutPlanner);
  assert.deepEqual(supportActivity.issues.map(issue => [issue.id, issue.lastActivityAt]), [[issueIdForDecision, lastSupportActivity]]);
  assert.deepEqual(supportActivity.counts, filteredSupport.counts);
  assert.deepEqual(await get(`${supportExportPath}?${supportActivityQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: supportActivityFilters, ...supportActivity,
  });
  const supportCursorQuery = new URLSearchParams({ ...supportFilters, cursor: issueIdForDecision, limit: '1' });
  const emptySupportPage = await get(`${supportPath}?${supportCursorQuery}`, rolloutPlanner);
  assert.deepEqual(emptySupportPage, { issues: [], truncated: false, counts: filteredSupport.counts });
  assert.deepEqual(emptySupportPage.counts, { total: '1', open: '0', inProgress: '0', resolved: '0', closed: '1' });
  assert.deepEqual(await get(`${supportExportPath}?${supportCursorQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { ...supportFilters, cursor: issueIdForDecision, limit: 1 }, ...emptySupportPage,
  });
  const supportReopenQuery = `${supportQuery}&minimumReopens=0`;
  const supportWithReopens = await get(`${supportPath}?${supportReopenQuery}`, rolloutPlanner);
  assert.equal(supportWithReopens.issues[0].reopenCount, '0');
  assert.equal(supportWithReopens.counts.reopenedIssues, '0');
  assert.deepEqual(await get(`${supportExportPath}?${supportReopenQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { ...supportFilters, minimumReopens: 0 }, ...supportWithReopens,
  });
  const proposedContinuation = await post(rolloutPlanner, exceptionPath, continuation);
  assert.equal(proposedContinuation.statusCode, 201, proposedContinuation.payload);
  const confirmedContinuation = await post(rolloutApprover, `${exceptionPath}/${proposedContinuation.json().exception.id}/review`, {
    decision: 'confirm', reason: 'Correção e encerramento verificados',
  });
  assert.equal(confirmedContinuation.statusCode, 200, confirmedContinuation.payload);
  const rolloutExceptionRegistry = await get(exceptionPath, rolloutPlanner);
  assert.equal(rolloutExceptionRegistry.effectiveDecision.decision, 'CONTINUE');
  const rolloutExceptionExportPath = `${exceptionPath}/export`;
  const firstExceptionPage = await get(`${exceptionPath}?limit=1`, rolloutPlanner);
  const nextExceptionQuery = `?limit=1&cursor=${firstExceptionPage.nextCursor}`;
  const nextExceptionPage = await get(`${exceptionPath}${nextExceptionQuery}`, rolloutPlanner);
  assert.notEqual(nextExceptionPage.exceptions[0].id, firstExceptionPage.exceptions[0].id);
  assert.equal(nextExceptionPage.filteredCount, firstExceptionPage.filteredCount);
  assert.deepEqual(nextExceptionPage.effectiveDecision, firstExceptionPage.effectiveDecision);
  assert.deepEqual((await get(`${rolloutExceptionExportPath}${nextExceptionQuery}`, rolloutPlanner)).exceptions, nextExceptionPage.exceptions);
  await get(rolloutExceptionExportPath, requester, 403);
  const rolloutExceptionDownload = await app.inject({ url: rolloutExceptionExportPath, headers: { cookie: rolloutPlanner } });
  assert.equal(rolloutExceptionDownload.statusCode, 200, rolloutExceptionDownload.payload);
  assert.equal(rolloutExceptionDownload.headers['content-disposition'], 'attachment; filename="decisoes-excecao-corte.json"');
  assert.equal(rolloutExceptionDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(rolloutExceptionDownload.json(), { schemaVersion: 1, waveId: wave.json().wave.id, ...rolloutExceptionRegistry });
  const interruptionFilters = { decision: 'INTERRUPT', status: 'CONFIRMED', issueId: issueIdForDecision };
  const interruptionQuery = new URLSearchParams(interruptionFilters);
  const interruptionRegistry = await get(`${exceptionPath}?${interruptionQuery}`, rolloutPlanner);
  assert.deepEqual(interruptionRegistry.exceptions.map(item => item.id), [proposedStop.json().exception.id]);
  assert.equal(interruptionRegistry.effectiveDecision.id, confirmedContinuation.json().exception.id);
  assert.deepEqual(await get(`${rolloutExceptionExportPath}?${interruptionQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: interruptionFilters, ...interruptionRegistry,
  });
  const exceptionReviewedDay = interruptionRegistry.exceptions[0].reviewedAt.slice(0, 10);
  const exceptionReviewFilters = { reviewedFrom: exceptionReviewedDay, reviewedTo: exceptionReviewedDay };
  const exceptionReviewQuery = `${interruptionQuery}&${new URLSearchParams(exceptionReviewFilters)}`;
  assert.deepEqual(await get(`${exceptionPath}?${exceptionReviewQuery}`, rolloutPlanner), interruptionRegistry);
  assert.deepEqual(await get(`${rolloutExceptionExportPath}?${exceptionReviewQuery}`, rolloutPlanner), {
    schemaVersion: 1, waveId: wave.json().wave.id, filters: { ...interruptionFilters, ...exceptionReviewFilters }, ...interruptionRegistry,
  });
  const interruptionDossierPath = `${exceptionPath}/${proposedStop.json().exception.id}/export`;
  const interruptionDossier = await app.inject({ url: interruptionDossierPath, headers: { cookie: rolloutPlanner } });
  assert.equal(interruptionDossier.statusCode, 200, interruptionDossier.payload);
  assert.equal(interruptionDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(interruptionDossier.json(), { schemaVersion: 1, waveId: wave.json().wave.id, exception: interruptionRegistry.exceptions[0],
    linkedIssue: { id: issueIdForDecision, reference: 'APOIO-01', category: 'DOCUMENT_REJECTION', severity: 'HIGH', status: 'CLOSED' },
    effectiveDecisionId: confirmedContinuation.json().exception.id,
  });
  await get(interruptionDossierPath, requester, 403);
  const cutoverDownload = await app.inject({ url: `${cutoverBundlePath}?download=1`, headers: { cookie: rolloutPlanner } });
  assert.equal(cutoverDownload.statusCode, 200, cutoverDownload.payload);
  assert.match(cutoverDownload.headers['content-disposition'], /^attachment; filename="dossie-corte-/);
  const completeBundle = cutoverDownload.json().bundle;
  assert.equal(completeBundle.wave.id, wave.json().wave.id);
  assert.ok(completeBundle.parallelRun.cutover);
  assert.deepEqual(completeBundle.gaps, []);
  const severeClosurePage = await get(`${rolloutClosurePath}?severeLimit=1`, rolloutPlanner);
  assert.equal(severeClosurePage.evidence.nextSevereCursor, null);
  assert.deepEqual(severeClosurePage.evidence.severeIssues, []);
  assert.deepEqual(await get(`${rolloutClosurePath}?severeLimit=1&download=1`, rolloutPlanner), severeClosurePage);
  const closureWithSupport = await get(`${rolloutClosurePath}?supportSummary=1`, rolloutPlanner);
  assert.equal(closureWithSupport.evidence.supportSummary.reduce((sum, row) => sum + BigInt(row.count), 0n),
    BigInt(closureWithSupport.summary.openIssues));
  assert.deepEqual(await get(`${rolloutClosurePath}?supportSummary=1&download=1`, rolloutPlanner), closureWithSupport);
  const closureWithReviews = await get(`${rolloutClosurePath}?evidenceReview=1`, rolloutPlanner);
  assert.deepEqual(closureWithReviews.evidence.evidenceReview.map(row => row.type), ['REHEARSAL', 'WINDOW', 'EXCEPTION']);
  assert.equal(closureWithReviews.evidence.evidenceReview.find(row => row.type === 'WINDOW').latest.status, 'CONFIRMED');
  assert.deepEqual(await get(`${rolloutClosurePath}?evidenceReview=1&download=1`, rolloutPlanner), closureWithReviews);
  const reviewedAttestation = await post(rolloutApprover, `${attestationPath}/${attestationId}/review`, {
    decision: 'confirm', reason: 'O retrato registra corretamente as pendências à época da conferência',
  });
  assert.equal(reviewedAttestation.statusCode, 200, reviewedAttestation.payload);
  const { attestation: frozenAttestation } = await get(`${attestationPath}/${attestationId}`, rolloutPlanner);
  assert.equal(frozenAttestation.status, 'CONFIRMED');
  assert.ok(frozenAttestation.bundle.gaps.includes('INTERRUPTION_IN_EFFECT'));
  assert.ok(frozenAttestation.bundle.gaps.includes('SEVERE_ISSUES_OPEN'));
  assert.ok((await get(attestationPath, rolloutApprover)).attestations.some(row => row.id === attestationId && row.status === 'CONFIRMED'));
  const attestationComparisonPath = `${attestationPath}/${attestationId}/comparison`;
  await get(attestationComparisonPath, requester, 403);
  const { comparison } = await get(attestationComparisonPath, rolloutApprover);
  assert.equal(comparison.status, 'OUTDATED');
  assert.ok(comparison.changedSections.includes('SUPPORT'));
  assert.ok(comparison.resolvedGaps.includes('INTERRUPTION_IN_EFFECT'));
  assert.ok(comparison.resolvedGaps.includes('SEVERE_ISSUES_OPEN'));
  const attestationComparisonExport = `${attestationComparisonPath}/export`;
  await get(attestationComparisonExport, requester, 403);
  const otherBranchRolloutPlanner = await login('horizonte-mg-rollout_planner');
  await get(attestationComparisonExport, otherBranchRolloutPlanner, 404);
  await get(`${attestationPath}/${randomUUID()}/comparison/export`, rolloutApprover, 404);
  await get(`/api/rollout/waves/${randomUUID()}/evidence-attestations/${attestationId}/comparison/export`, rolloutPlanner, 404);
  const comparisonDownload = await app.inject({ url: attestationComparisonExport, headers: { cookie: rolloutPlanner } });
  assert.equal(comparisonDownload.statusCode, 200, comparisonDownload.payload);
  assert.equal(comparisonDownload.headers['content-disposition'], `attachment; filename="comparacao-conferencia-corte-${attestationId}.json"`);
  assert.equal(comparisonDownload.headers['cache-control'], 'private, no-store');
  const { provenance: { comparisonStartedAt: consultedAt, ...provenance }, ...consultedComparison } = comparison;
  const { schemaVersion: comparisonVersion, comparison: {
    provenance: { comparisonStartedAt: downloadedAt, ...downloadedProvenance }, ...exportedComparison
  } } = comparisonDownload.json();
  assert.equal(comparisonVersion, 1);
  assert.deepEqual(exportedComparison, consultedComparison);
  assert.deepEqual(downloadedProvenance, provenance);
  assert.deepEqual(provenance, {
    capturedBy: frozenAttestation.createdBy, capturedAt: frozenAttestation.createdAt,
    reviewedBy: frozenAttestation.reviewedBy, reviewedAt: frozenAttestation.reviewedAt,
  });
  assert.equal(new Date(consultedAt).toISOString(), consultedAt);
  assert.equal(new Date(downloadedAt).toISOString(), downloadedAt);
  assert.ok(Date.parse(downloadedAt) >= Date.parse(consultedAt));
  const driftWorklistPath = '/api/rollout/evidence-attestation-worklist';
  await get(driftWorklistPath, requester, 403);
  const driftWorklist = await get(driftWorklistPath, rolloutPlanner);
  const driftEntry = driftWorklist.entries.find(row => row.waveId === wave.json().wave.id);
  assert.equal(driftEntry.status, 'OUTDATED');
  assert.equal(driftEntry.attestationId, attestationId);
  assert.ok(driftWorklist.summary.byStatus.OUTDATED >= 1);
  assert.equal(Object.values(driftWorklist.summary.byStatus).reduce((sum, count) => sum + count, 0), driftWorklist.scannedCount);
  const driftExportPath = `${driftWorklistPath}/export`;
  await get(driftExportPath, requester, 403);
  const driftDownload = await app.inject({ url: driftExportPath, headers: { cookie: rolloutPlanner } });
  assert.equal(driftDownload.statusCode, 200, driftDownload.payload);
  assert.equal(driftDownload.headers['content-disposition'], 'attachment; filename="fila-conferencia-corte.json"');
  assert.equal(driftDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(driftDownload.json(), { schemaVersion: 1, ...driftWorklist });
  const driftFilters = { reviewStatus: driftEntry.pendingAttestationId ? 'PENDING' : 'NONE', waveId: driftEntry.waveId };
  const filteredDriftQuery = new URLSearchParams(driftFilters);
  const filteredDrift = await get(`${driftWorklistPath}?${filteredDriftQuery}`, rolloutPlanner);
  assert.deepEqual(filteredDrift.entries, [driftEntry]);
  assert.deepEqual(filteredDrift.filters, driftFilters);
  assert.equal(filteredDrift.scannedCount, 1);
  assert.deepEqual(await get(`${driftExportPath}?${filteredDriftQuery}`, rolloutPlanner), { schemaVersion: 1, ...filteredDrift });

  const openingUrl = '/api/stock/opening-batches';
  const opening = { reference: 'CORTE-01', cutoffDate: '2026-12-20', entries: [{ sku: 'CX-01', quantity: 8 }] };
  const openingPreview = await post(warehouse, openingUrl + '/preview', opening);
  assert.equal(openingPreview.statusCode, 200, openingPreview.payload);
  assert.equal(openingPreview.json().preview.ready, true);
  const openingBatch = await post(warehouse, openingUrl, opening);
  assert.equal(openingBatch.statusCode, 201, openingBatch.payload);
  const applied = await post(controller, openingUrl + '/' + openingBatch.json().batch.id + '/actions/apply', { reason: 'Saldo de corte conciliado' });
  assert.equal(applied.statusCode, 200, applied.payload);
  assert.equal(applied.json().batch.status, 'APPLIED');
  const cutEvidencePath = `${openingUrl}/${applied.json().batch.id}/current-evidence?sku=CX-01&result=MATCHED`;
  await get(cutEvidencePath, requester, 403);
  const cutEvidence = await get(cutEvidencePath, warehouse);
  assert.deepEqual(cutEvidence.rows.map(row => [row.sku, row.actualQuantity, row.result]), [['CX-01', '8', 'MATCHED']]);
  assert.equal(cutEvidence.summary.filteredCount, '1');
  const cutEvidenceFile = await app.inject({ url: `${cutEvidencePath}&download=1`, headers: { cookie: controller } });
  assert.equal(cutEvidenceFile.headers['content-disposition'], 'attachment; filename="evidencia-atual-estoque-inicial.json"');
  assert.deepEqual(cutEvidenceFile.json(), cutEvidence);
  const cutDiagnosis = await get(`${cutEvidencePath}&diagnostics=1`, warehouse);
  assert.deepEqual(cutDiagnosis.causeCounts, {});
  assert.deepEqual(cutDiagnosis.rows[0].causes, []);
  assert.deepEqual(cutDiagnosis.directionCounts, { shortage: '0', excess: '0', balanced: '1' });
  assert.equal(cutDiagnosis.rows[0].quantityDelta, '0');
  const cutShortages = await get(`${cutEvidencePath}&direction=SHORTAGE`, warehouse);
  assert.equal(cutShortages.summary.filteredCount, '0');
  assert.deepEqual(cutShortages.rows, []);
  assert.deepEqual(await get(`${cutEvidencePath}&diagnostics=1&download=1`, controller), cutDiagnosis);
  const openingStockRegistry = await get(openingUrl, controller);
  const openingStockExportPath = `${openingUrl}/export`;
  await get(openingStockExportPath, requester, 403);
  const openingStockDownload = await app.inject({ url: openingStockExportPath, headers: { cookie: warehouse } });
  assert.equal(openingStockDownload.statusCode, 200, openingStockDownload.payload);
  assert.equal(openingStockDownload.headers['content-disposition'], 'attachment; filename="lotes-abertura-estoque.json"');
  assert.equal(openingStockDownload.headers['cache-control'], 'private, no-store');
  assert.ok(openingStockRegistry.batches.some(row => row.id === applied.json().batch.id && row.status === 'APPLIED'));
  assert.deepEqual(openingStockDownload.json(), { schemaVersion: 1, ...openingStockRegistry });
  const appliedOpeningStock = await get(`${openingUrl}?status=APPLIED`, controller);
  assert.ok(appliedOpeningStock.batches.some(row => row.id === applied.json().batch.id));
  assert.ok(appliedOpeningStock.batches.every(row => row.status === 'APPLIED'));
  assert.ok(!(await get(`${openingUrl}?status=DRAFT`, warehouse)).batches.some(row => row.id === applied.json().batch.id));
  assert.deepEqual(await get(`${openingStockExportPath}?status=APPLIED`, warehouse), { schemaVersion: 1, ...appliedOpeningStock });
  const stockByReference = await get(`${openingUrl}?status=APPLIED&q=corte-01`, warehouse);
  assert.deepEqual(stockByReference.batches.map(row => row.id), [applied.json().batch.id]);
  assert.deepEqual(await get(`${openingStockExportPath}?status=APPLIED&q=corte-01`, warehouse),
    { schemaVersion: 1, filters: { status: 'APPLIED', q: 'corte-01' }, ...stockByReference });
  assert.equal((await get(`${openingUrl}?q=%00`, controller, 400)).code, 'INVALID_OPENING_STOCK_SEARCH');
  assert.equal((await get(`${openingUrl}?status=INVALID`, controller, 400)).code, 'INVALID_OPENING_STOCK_STATUS');
  const balances = await app.inject({ url: '/api/stock', headers: { cookie: warehouse } });
  assert.equal(balances.json().positions.find(row => row.sku === 'CX-01').onHand, 8);
  const repeatedOpening = await post(warehouse, openingUrl + '/preview', { ...opening, reference: 'CORTE-02' });
  assert.equal(repeatedOpening.json().preview.ready, false);
  const stockReconciliationPath = `${openingUrl}/${openingBatch.json().batch.id}/reconciliations`;
  const openingEvidence = await post(warehouse, stockReconciliationPath, { evidenceReference: 'CONTAGEM-CORTE-01', reason: 'Movimento da abertura cotejado' });
  assert.equal(openingEvidence.statusCode, 201, openingEvidence.payload);
  assert.equal(openingEvidence.json().reconciliation.differenceCount, 0);
  const openingEvidenceId = openingEvidence.json().reconciliation.id;
  const confirmedStockReconciliation = await post(localAccountingManager, `${stockReconciliationPath}/${openingEvidenceId}/review`, {
    decision: 'approve', reason: 'Movimento de abertura e quantidade de origem conferidos',
  });
  assert.equal(confirmedStockReconciliation.statusCode, 200, confirmedStockReconciliation.payload);
  const openingComparisonPath = `${stockReconciliationPath}/${openingEvidenceId}/comparison`;
  await get(openingComparisonPath, requester, 403);
  await get(openingComparisonPath, remoteController, 404);
  const openingComparison = await get(openingComparisonPath, localAccountingManager);
  assert.equal(openingComparison.comparisonStatus, 'MATCHED');
  assert.equal(openingComparison.reconciliationStatus, 'APPROVED');
  assert.deepEqual(openingComparison.recorded, openingComparison.current);
  assert.deepEqual(openingComparison.changes, []);
  const openingComparisonDownload = await app.inject({ url: `${openingComparisonPath}?download=1`, headers: { cookie: warehouse } });
  assert.equal(openingComparisonDownload.statusCode, 200, openingComparisonDownload.payload);
  assert.equal(openingComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.equal(openingComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-conferencia-estoque-inicial.json"');
  assert.deepEqual(openingComparisonDownload.json(), openingComparison);
  const stockReconciliations = await get('/api/stock/opening-reconciliations', localAccountingManager);
  const confirmedOpeningEvidence = stockReconciliations.reconciliations.find(row => row.id === openingEvidenceId);
  assert.equal(confirmedOpeningEvidence.status, 'APPROVED');
  assert.equal(confirmedOpeningEvidence.rows[0].actualQuantity, '8');
  const openingReviewQueue = '/api/stock/opening-reconciliations';
  const approvedOpeningReviews = await get(`${openingReviewQueue}?status=APPROVED`, localAccountingManager);
  assert.ok(approvedOpeningReviews.reconciliations.some(row => row.id === openingEvidenceId));
  assert.ok(approvedOpeningReviews.reconciliations.every(row => row.status === 'APPROVED'));
  assert.ok(!(await get(`${openingReviewQueue}?status=PENDING`, localAccountingManager)).reconciliations.some(row => row.id === openingEvidenceId));
  assert.equal((await get(`${openingReviewQueue}?status=INVALID`, localAccountingManager, 400)).code, 'INVALID_OPENING_STOCK_RECONCILIATION_STATUS');
  await get(`${openingReviewQueue}?status=APPROVED`, warehouse, 403);
  const openingQueueExport = `${openingReviewQueue}/export?status=APPROVED`;
  await get(openingQueueExport, warehouse, 403);
  const openingQueueDownload = await app.inject({ url: openingQueueExport, headers: { cookie: localAccountingManager } });
  assert.equal(openingQueueDownload.statusCode, 200, openingQueueDownload.payload);
  assert.equal(openingQueueDownload.headers['content-disposition'], 'attachment; filename="fila-conferencias-estoque-inicial.json"');
  assert.equal(openingQueueDownload.headers['cache-control'], 'private, no-store');
  const summarizedOpeningReviews = approvedOpeningReviews.reconciliations.map(({ id, batchId, cutoffDate, differenceCount, status, createdAt, reviewedAt }) =>
    ({ id, batchId, cutoffDate, differenceCount, status, createdAt, reviewedAt }));
  assert.deepEqual(openingQueueDownload.json(), { schemaVersion: 1, filters: { status: 'APPROVED' },
    reconciliations: summarizedOpeningReviews, truncated: approvedOpeningReviews.truncated });
  const openingQueueFilters = { status: 'APPROVED', batchId: openingBatch.json().batch.id, differences: 'WITHOUT_DIFFERENCES' };
  const openingQueueQuery = new URLSearchParams(openingQueueFilters);
  const openingQueueFiltered = await get(`${openingReviewQueue}?${openingQueueQuery}`, localAccountingManager);
  assert.deepEqual(openingQueueFiltered.reconciliations.map(row => row.id), [openingEvidenceId]);
  assert.deepEqual(await get(`${openingReviewQueue}/export?${openingQueueQuery}`, localAccountingManager), {
    schemaVersion: 1, filters: openingQueueFilters, reconciliations: summarizedOpeningReviews.filter(row => row.id === openingEvidenceId), truncated: false,
  });
  const cutoffDate = confirmedOpeningEvidence.cutoffDate;
  const cutoffQueueQuery = `${openingQueueQuery}&cutoffFrom=${cutoffDate}&cutoffTo=${cutoffDate}&limit=1`;
  const cutoffQueuePage = await get(`${openingReviewQueue}?${cutoffQueueQuery}`, localAccountingManager);
  assert.deepEqual(cutoffQueuePage, { ...openingQueueFiltered, total: '1', nextCursor: null });
  const cutoffQueueFile = await get(`${openingReviewQueue}/export?${cutoffQueueQuery}`, localAccountingManager);
  assert.deepEqual(cutoffQueueFile.filters, { ...openingQueueFilters, cutoffFrom: cutoffDate, cutoffTo: cutoffDate, limit: 1 });
  assert.deepEqual(cutoffQueueFile.reconciliations.map(row => row.id), [openingEvidenceId]);
  assert.equal(cutoffQueueFile.total, cutoffQueuePage.total);
  const historicalOpeningQueue = `${cutoffQueueQuery}&asOf=2000-01-01`;
  const emptyHistoricalOpeningQueue = await get(`${openingReviewQueue}?${historicalOpeningQueue}`, localAccountingManager);
  assert.deepEqual(emptyHistoricalOpeningQueue, { reconciliations: [], truncated: false, total: '0', nextCursor: null });
  assert.deepEqual(await get(`${openingReviewQueue}/export?${historicalOpeningQueue}`, localAccountingManager), {
    schemaVersion: 1, filters: { ...cutoffQueueFile.filters, asOf: '2000-01-01' }, ...emptyHistoricalOpeningQueue,
  });
  await get(`${openingReviewQueue}?asOf=2000-02-30`, localAccountingManager, 400);
  const openingExportPath = `${stockReconciliationPath}/export`;
  await get(openingExportPath, requester, 403);
  const openingReconciliations = await get(stockReconciliationPath, localAccountingManager);
  const openingDownload = await app.inject({ url: openingExportPath, headers: { cookie: localAccountingManager } });
  assert.equal(openingDownload.statusCode, 200, openingDownload.payload);
  assert.equal(openingDownload.headers['content-disposition'], 'attachment; filename="conferencia-estoque-inicial.json"');
  assert.equal(openingDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(openingDownload.json(), { schemaVersion: 1, batchId: openingBatch.json().batch.id, ...openingReconciliations });
  const openingCoveragePath = '/api/stock/opening-coverage?status=APPROVED';
  await get(openingCoveragePath, requester, 403);
  const openingCoverage = await get(openingCoveragePath, localAccountingManager);
  assert.ok(openingCoverage.batches.some(row => row.batchId === openingBatch.json().batch.id && row.reconciliationId === openingEvidenceId
    && row.status === 'APPROVED' && row.differenceCount === 0));
  const openingCoverageDownload = await app.inject({ url: `${openingCoveragePath}&download=1`, headers: { cookie: warehouse } });
  assert.equal(openingCoverageDownload.statusCode, 200, openingCoverageDownload.payload);
  assert.equal(openingCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-abertura-estoque.json"');
  assert.equal(openingCoverageDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(openingCoverageDownload.json(), openingCoverage);
  const openingLivePath = `${openingCoveragePath}&liveStatus=MATCHED`;
  const openingLive = await get(openingLivePath, localAccountingManager);
  assert.ok(BigInt(openingLive.liveSummary.matched) >= 1n);
  assert.ok(openingLive.batches.some(row => row.batchId === openingBatch.json().batch.id
    && row.liveStatus === 'MATCHED' && row.liveDifferenceCount === '0'));
  assert.equal(openingLive.filters.liveStatus, 'MATCHED');
  assert.deepEqual(await get(`${openingLivePath}&download=1`, warehouse), openingLive);
  const openingLiveCausesPath = `${openingLivePath}&liveCauses=1`;
  const openingLiveCauses = await get(openingLiveCausesPath, localAccountingManager);
  assert.deepEqual(openingLiveCauses.batches.find(row => row.batchId === openingBatch.json().batch.id).liveCauseCounts, {});
  assert.deepEqual(await get(`${openingLiveCausesPath}&download=1`, warehouse), openingLiveCauses);
  const openingTrendPath = `${openingCoveragePath}&differenceTrend=SAME_COUNT`;
  const openingTrend = await get(openingTrendPath, warehouse);
  const openingTrendRow = openingTrend.batches.find(row => row.batchId === openingBatch.json().batch.id);
  assert.equal(openingTrendRow.differenceDelta, '0');
  assert.ok(BigInt(openingTrend.differenceTrendSummary.SAME_COUNT) >= 1n);
  assert.deepEqual(await get(`${openingTrendPath}&download=1`, warehouse), openingTrend);
  assert.equal((await get(`${openingCoveragePath}&liveCause=INVALID`, warehouse, 400)).code, 'INVALID_OPENING_STOCK_COVERAGE_FILTER');
  const noOpeningDifferencePath = `${openingCoveragePath}&differences=WITHOUT_DIFFERENCES`;
  const noOpeningDifference = await get(noOpeningDifferencePath, warehouse);
  assert.ok(noOpeningDifference.batches.some(row => row.batchId === openingBatch.json().batch.id));
  assert.ok(BigInt(noOpeningDifference.matchingCount) >= 1n);
  assert.deepEqual(await get(`${noOpeningDifferencePath}&download=1`, warehouse), noOpeningDifference);
  const openingCoverageReviewDay = openingCoverage.batches.find(row => row.reconciliationId === openingEvidenceId).reviewedAt.slice(0, 10);
  const datedOpeningCoveragePath = `${openingCoveragePath}&reviewedFrom=${openingCoverageReviewDay}&reviewedTo=${openingCoverageReviewDay}`;
  const datedOpeningCoverage = await get(datedOpeningCoveragePath, warehouse);
  assert.ok(datedOpeningCoverage.batches.some(row => row.reconciliationId === openingEvidenceId));
  assert.deepEqual(datedOpeningCoverage.summary, openingCoverage.summary);
  assert.deepEqual(await get(`${datedOpeningCoveragePath}&download=1`, warehouse), datedOpeningCoverage);

  const [payrollPreparer, payrollOfficer, transportFiscalPreparer, transportFiscalReviewer] = await Promise.all(
    ['payroll_preparer', 'payroll_officer', 'transport_fiscal_preparer', 'transport_fiscal_reviewer'].map(role => login('horizonte-sp-' + role)),
  );
  async function get(url, cookie, status = 200) {
    const response = await app.inject({ url, headers: { cookie } });
    assert.equal(response.statusCode, status, response.payload);
    return response.json();
  }
  const payrollUrl = '/api/payroll';
  await get(payrollUrl + '/categories', controller, 403);
  await get('/api/purchases', payrollPreparer, 403);
  const category = await post(payrollOfficer, payrollUrl + '/categories', { code: 'H01', name: 'Horas de piloto', unit: 'hours' });
  assert.equal(category.statusCode, 201, category.payload);
  const categoryRegistry = await get(`${payrollUrl}/categories`, payrollPreparer);
  const categoryExportPath = `${payrollUrl}/categories/export`;
  await get(categoryExportPath, controller, 403);
  const categoryDownload = await app.inject({ url: categoryExportPath, headers: { cookie: payrollPreparer } });
  assert.equal(categoryDownload.statusCode, 200, categoryDownload.payload);
  assert.equal(categoryDownload.headers['content-disposition'], 'attachment; filename="categorias-folha.json"');
  assert.equal(categoryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(categoryDownload.json(), {
    schemaVersion: 1, categories: categoryRegistry.categories.map(({ code, name, unit }) => ({ code, name, unit })),
  });
  const { assignments } = await get(payrollUrl + '/assignments?period=2026-12', payrollPreparer);
  const assignment = assignments.find(row => row.collaboratorId === hire.json().collaborator.id && row.startsOn === '2026-12-19');
  assert.ok(assignment);
  const matchingPayrollLinks = new URLSearchParams({ period: '2026-12', collaboratorCode: assignment.collaboratorCode.toLowerCase() });
  const payrollLinksPage = await get(`${payrollUrl}/assignments?${matchingPayrollLinks}`, payrollPreparer);
  assert.ok(payrollLinksPage.assignments.some(row => row.assignmentId === assignment.assignmentId));
  assert.ok(payrollLinksPage.assignments.every(row => row.collaboratorId === assignment.collaboratorId));
  const noPayrollLinks = await get(`${payrollUrl}/assignments?period=2026-12&collaboratorCode=SEM-VINCULO`, payrollPreparer);
  assert.deepEqual(noPayrollLinks.assignments, []);
  const movement = await post(payrollPreparer, payrollUrl + '/inputs', {
    period: '2026-12', collaboratorId: assignment.collaboratorId, assignmentId: assignment.assignmentId,
    categoryCode: 'H01', reference: 'APONT-01', eventDate: '2026-12-20', quantity: '2.5000',
  });
  assert.equal(movement.statusCode, 201, movement.payload);
  assert.equal(movement.json().input.quantity, '2.5');
  const inputActions = payrollUrl + '/inputs/' + movement.json().input.id + '/actions';
  const submittedInput = await post(payrollPreparer, inputActions + '/submit', { version: movement.json().input.version });
  assert.equal(submittedInput.statusCode, 200, submittedInput.payload);
  const payrollTimingQuery = `${payrollUrl}/readiness?period=2026-12&categoryCode=H01&reviewTargetHours=24&reviewTiming=WITHIN_TARGET`;
  const payrollTimingReport = await get(payrollTimingQuery, payrollOfficer);
  assert.equal(payrollTimingReport.filters.reviewTargetHours, 24);
  assert.deepEqual(payrollTimingReport.inputs.map(row => [row.id, row.reviewTiming]),
    [[movement.json().input.id, 'WITHIN_TARGET']]);
  assert.deepEqual(await get(`${payrollTimingQuery}&download=1`, payrollOfficer), payrollTimingReport);
  assert.deepEqual((await get(payrollTimingQuery.replace('WITHIN_TARGET', 'OVER_TARGET'), payrollOfficer)).inputs, []);
  const reviewedInput = await post(payrollOfficer, inputActions + '/review', {
    version: submittedInput.json().input.version, decision: 'approve', reason: 'Apontamento de teste conferido',
  });
  assert.equal(reviewedInput.statusCode, 200, reviewedInput.payload);
  const payrollReport = await get(payrollUrl + '/preview?period=2026-12', payrollOfficer);
  const payrollReviewFlowQuery = '?period=2026-12&reviewFlow=1';
  const payrollReviewFlow = (await get(`${payrollUrl}/preview${payrollReviewFlowQuery}`, payrollOfficer)).preview.reviewFlow;
  assert.ok(payrollReviewFlow.some(row => row.categoryCode === 'H01' && row.approved === '1'));
  assert.deepEqual((await get(`${payrollUrl}/preview/export${payrollReviewFlowQuery}`, payrollOfficer)).reviewFlow, payrollReviewFlow);
  const payrollReviewTargetQuery = '?period=2026-12&reviewTargetHours=24';
  const payrollReviewTarget = (await get(`${payrollUrl}/preview${payrollReviewTargetQuery}`, payrollOfficer)).preview;
  assert.equal(payrollReviewTarget.reviewTargetHours, 24);
  assert.ok(payrollReviewTarget.reviewFlow.some(row => row.categoryCode === 'H01' && row.withinTarget === '1' && row.overTarget === '0'));
  const payrollReviewTargetFile = await get(`${payrollUrl}/preview/export${payrollReviewTargetQuery}`, payrollOfficer);
  assert.equal(payrollReviewTargetFile.reviewTargetHours, 24);
  assert.deepEqual(payrollReviewTargetFile.reviewFlow, payrollReviewTarget.reviewFlow);
  await get(`${payrollUrl}/preview?period=2026-12&reviewTargetHours=0`, payrollOfficer, 400);
  const payrollReadinessPath = `${payrollUrl}/readiness?period=2026-12&blocker=DRAFT_INPUTS`;
  await get(payrollReadinessPath, controller, 403);
  const payrollReadiness = await get(payrollReadinessPath, payrollPreparer);
  assert.equal(payrollReadiness.readyForSubmission, false);
  assert.deepEqual(payrollReadiness.filters, { blocker: 'DRAFT_INPUTS' });
  assert.ok(!payrollReadiness.inputs.some(row => row.id === movement.json().input.id));
  const payrollReadinessExport = await app.inject({ url: `${payrollReadinessPath}&download=1`, headers: { cookie: payrollOfficer } });
  assert.equal(payrollReadinessExport.statusCode, 200, payrollReadinessExport.payload);
  assert.equal(payrollReadinessExport.headers['content-disposition'], 'attachment; filename="pendencias-competencia-folha.json"');
  assert.deepEqual(payrollReadinessExport.json(), payrollReadiness);
  const readinessAgeQuery = '&revisionAge=1&minRevisionDays=0';
  const agedPayrollReadiness = await get(`${payrollReadinessPath}${readinessAgeQuery}`, payrollOfficer);
  assert.equal(agedPayrollReadiness.filters.minRevisionDays, 0);
  assert.deepEqual(agedPayrollReadiness.total, payrollReadiness.total);
  assert.deepEqual(await get(`${payrollReadinessPath}${readinessAgeQuery}&download=1`, payrollOfficer), agedPayrollReadiness);
  const payrollEvidenceFilter = '&categoryCode=H01&eventFrom=2026-12-20&eventTo=2026-12-20';
  const scopedPayrollReadiness = await get(`${payrollReadinessPath}${payrollEvidenceFilter}`, payrollOfficer);
  assert.equal(scopedPayrollReadiness.total, payrollReadiness.total);
  assert.deepEqual(scopedPayrollReadiness.filters, { blocker: 'DRAFT_INPUTS', categoryCode: 'H01', eventFrom: '2026-12-20', eventTo: '2026-12-20' });
  assert.deepEqual(await get(`${payrollReadinessPath}${payrollEvidenceFilter}&download=1`, payrollOfficer), scopedPayrollReadiness);
  const payrollCategorySummaryQuery = `${payrollReadinessPath}${payrollEvidenceFilter}&categorySummary=1`;
  const payrollCategorySummary = await get(payrollCategorySummaryQuery, payrollOfficer);
  assert.equal(payrollCategorySummary.filters.categorySummary, '1');
  assert.equal(payrollCategorySummary.categorySummary.reduce((total, row) => total + BigInt(row.total), 0n),
    BigInt(payrollCategorySummary.filteredTotal));
  assert.deepEqual(await get(`${payrollCategorySummaryQuery}&download=1`, payrollOfficer), payrollCategorySummary);
  const payrollInputsPath = `${payrollUrl}/inputs?period=2026-12`;
  const approvedPayrollInputs = await get(`${payrollInputsPath}&status=APPROVED`, payrollOfficer);
  assert.deepEqual(approvedPayrollInputs.inputs.map(row => row.id), [movement.json().input.id]);
  const payrollSearch = new URLSearchParams({ period: '2026-12', status: 'APPROVED', reference: 'APONT-01', collaboratorCode: assignment.collaboratorCode });
  assert.deepEqual(await get(`${payrollUrl}/inputs?${payrollSearch}`, payrollOfficer), approvedPayrollInputs);
  assert.deepEqual(await get(`${payrollInputsPath}&status=APPROVED&categoryCode=H01&eventFrom=2026-12-20&eventTo=2026-12-20`, payrollOfficer),
    approvedPayrollInputs);
  assert.deepEqual((await get(`${payrollInputsPath}&categoryCode=H01&eventTo=2026-12-19`, payrollOfficer)).inputs, []);
  payrollSearch.set('reference', 'OUTRO-APONTAMENTO');
  assert.deepEqual((await get(`${payrollUrl}/inputs?${payrollSearch}`, payrollOfficer)).inputs, []);
  const payrollDetailPath = `${payrollUrl}/inputs/${movement.json().input.id}`;
  const payrollInputDossier = await app.inject({ url: `${payrollDetailPath}/export`, headers: { cookie: payrollOfficer } });
  assert.equal(payrollInputDossier.statusCode, 200, payrollInputDossier.payload);
  assert.equal(payrollInputDossier.headers['content-disposition'], 'attachment; filename="dossie-apontamento-folha.json"');
  assert.equal(payrollInputDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(payrollInputDossier.json(), { schemaVersion: 1, ...await get(payrollDetailPath, payrollOfficer) });
  await get(`${payrollDetailPath}/export`, controller, 403);
  assert.deepEqual((await get(`${payrollInputsPath}&status=SUBMITTED`, payrollPreparer)).inputs, []);
  assert.equal((await get(`${payrollInputsPath}&status=INVALID`, payrollOfficer, 400)).code, 'PAYROLL_INVALID_STATUS');
  await get(`${payrollInputsPath}&status=APPROVED`, controller, 403);
  assert.equal(payrollReport.preview.counts.APPROVED, 1);
  assert.equal(payrollReport.preview.total, 1);
  assert.equal(payrollReport.preview.counts.SUBMITTED, 0);
  assert.equal(payrollReport.preview.readyForSubmission, false);
  assert.equal(payrollReport.preview.readiness.status, 'REVIEWED');
  assert.deepEqual(payrollReport.preview.readiness.blockers, []);
  assert.deepEqual(payrollReport.preview.readiness.byStatus.find(row => row.status === 'APPROVED'),
    { status: 'APPROVED', valid: 1, invalid: 0 });
  assert.deepEqual(await get(`${payrollInputsPath}&assignmentValidity=VALID`, payrollOfficer), approvedPayrollInputs);
  assert.deepEqual((await get(`${payrollInputsPath}&assignmentValidity=INVALID`, payrollOfficer)).inputs, []);
  assert.equal(payrollReport.preview.categoryTotals[0].validApproved, 1);
  assert.equal(payrollReport.preview.categoryTotals[0].approvedQuantity, reviewedInput.json().input.quantity);
  const payrollMonthExport = `${payrollUrl}/preview/export?period=2026-12`;
  await get(payrollMonthExport, controller, 403);
  const payrollMonthDownload = await app.inject({ url: payrollMonthExport, headers: { cookie: payrollOfficer } });
  assert.equal(payrollMonthDownload.statusCode, 200, payrollMonthDownload.payload);
  assert.equal(payrollMonthDownload.headers['content-disposition'], 'attachment; filename="conferencia-mensal-folha.json"');
  assert.equal(payrollMonthDownload.headers['cache-control'], 'private, no-store');
  const { inputs: payrollPreviewInputs, truncated: payrollPreviewTruncated, ...payrollSummary } = payrollReport.preview;
  assert.deepEqual(payrollMonthDownload.json(), { schemaVersion: 1, ...payrollSummary });

  const transportFiscalUrl = '/api/fiscal/transport';
  const transportId = createdTransport.json().record.id;
  const { sources } = await get(transportFiscalUrl + '/sources', transportFiscalPreparer);
  assert.ok(sources.some(row => row.id === transportId));
  const stagedTransport = await post(transportFiscalPreparer, transportFiscalUrl + '/previews', {
    transportId, model: 'CTE', reason: 'Conferência de transporte de teste',
  });
  assert.equal(stagedTransport.statusCode, 201, stagedTransport.payload);
  const transportPreview = transportFiscalUrl + '/previews/' + stagedTransport.json().preview.id;
  const pendingTransportQuery = `?transportId=${transportId}&minPendingHours=0`;
  const pendingTransport = await get(`${transportFiscalUrl}/previews${pendingTransportQuery}`, transportFiscalReviewer);
  assert.equal(pendingTransport.filteredCount, '1');
  assert.deepEqual(pendingTransport.previews.map(row => row.id), [stagedTransport.json().preview.id]);
  assert.deepEqual(await get(`${transportFiscalUrl}/previews/export${pendingTransportQuery}`, transportFiscalReviewer), {
    schemaVersion: 1, filters: { transportId, status: null, minPendingHours: 0 }, ...pendingTransport,
  });
  const reviewedTransport = await post(transportFiscalReviewer, transportPreview + '/review', { decision: 'APPROVED', reason: 'Dados do despacho conferidos' });
  assert.equal(reviewedTransport.statusCode, 200, reviewedTransport.payload);
  assert.equal((await get(`${transportFiscalUrl}/previews${pendingTransportQuery}`, transportFiscalReviewer)).filteredCount, '0');
  const { preview: approvedTransport } = await get(transportPreview, transportFiscalReviewer);
  assert.equal(approvedTransport.status, 'APPROVED');
  assert.equal(approvedTransport.snapshot.shipmentId, 'EXP-1');
  const fiscalPreviewsPath = `${transportFiscalUrl}/previews`;
  const approvedFiscalPreviews = await get(`${fiscalPreviewsPath}?transportId=${transportId}&status=APPROVED`, transportFiscalReviewer);
  const historicalFiscalPreviewQuery = `?transportId=${transportId}&asOf=2000-01-01`;
  const historicalFiscalPreview = await get(`${fiscalPreviewsPath}${historicalFiscalPreviewQuery}`, transportFiscalReviewer);
  assert.deepEqual(historicalFiscalPreview, { previews: [], truncated: false, filteredCount: '0' });
  assert.deepEqual(await get(`${fiscalPreviewsPath}/export${historicalFiscalPreviewQuery}`, transportFiscalReviewer), {
    schemaVersion: 1, filters: { transportId, status: null, asOf: '2000-01-01' }, ...historicalFiscalPreview,
  });
  assert.ok(approvedFiscalPreviews.previews.some(row => row.id === approvedTransport.id));
  assert.ok(approvedFiscalPreviews.previews.every(row => row.status === 'APPROVED' && row.transportId === transportId));
  assert.deepEqual((await get(`${fiscalPreviewsPath}?transportId=${transportId}&status=DRAFT`, transportFiscalPreparer)).previews, []);
  assert.equal((await get(`${fiscalPreviewsPath}?status=INVALID`, transportFiscalReviewer, 400)).code, 'INVALID_TRANSPORT_FISCAL_STATUS');
  await get(`${fiscalPreviewsPath}?status=APPROVED`, requester, 403);
  const fiscalPreviewRegistry = `${fiscalPreviewsPath}/export?transportId=${transportId}&status=APPROVED`;
  await get(fiscalPreviewRegistry, requester, 403);
  const fiscalPreviewFile = await app.inject({ url: fiscalPreviewRegistry, headers: { cookie: transportFiscalReviewer } });
  assert.equal(fiscalPreviewFile.statusCode, 200, fiscalPreviewFile.payload);
  assert.equal(fiscalPreviewFile.headers['content-disposition'], 'attachment; filename="previas-fiscais-transporte.json"');
  assert.equal(fiscalPreviewFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fiscalPreviewFile.json(), { schemaVersion: 1, filters: { transportId, status: 'APPROVED' }, ...approvedFiscalPreviews, truncated: false });
  const transportReviewDay = approvedTransport.reviewedAt.slice(0, 10);
  const reviewedTransportQuery = `?previewId=${approvedTransport.id}&reviewedFrom=${transportReviewDay}&reviewedTo=${transportReviewDay}`;
  const datedFiscalPreview = await get(`${fiscalPreviewsPath}${reviewedTransportQuery}`, transportFiscalReviewer);
  assert.equal(datedFiscalPreview.filteredCount, '1');
  assert.deepEqual(datedFiscalPreview.previews.map(row => row.id), [approvedTransport.id]);
  const datedFiscalPreviewFile = await get(`${fiscalPreviewsPath}/export${reviewedTransportQuery}`, transportFiscalReviewer);
  assert.equal(datedFiscalPreviewFile.filters.reviewedFrom, transportReviewDay);
  assert.deepEqual(datedFiscalPreviewFile.previews, datedFiscalPreview.previews);
  const fiscalPreviewSelection = { transportId, status: 'APPROVED', model: approvedTransport.model, revision: 'LATEST' };
  const fiscalPreviewQuery = new URLSearchParams(fiscalPreviewSelection);
  const currentFiscalPreviews = await get(`${fiscalPreviewsPath}?${fiscalPreviewQuery}`, transportFiscalReviewer);
  assert.deepEqual(currentFiscalPreviews.previews.map(row => row.id), [approvedTransport.id]);
  assert.deepEqual(await get(`${fiscalPreviewsPath}/export?${fiscalPreviewQuery}`, transportFiscalReviewer), {
    schemaVersion: 1, filters: fiscalPreviewSelection, ...currentFiscalPreviews, truncated: false,
  });
  const exactFiscalPreviewQuery = new URLSearchParams({ ...fiscalPreviewSelection, previewId: approvedTransport.id.toUpperCase() });
  assert.deepEqual(await get(`${fiscalPreviewsPath}?${exactFiscalPreviewQuery}`, transportFiscalReviewer), currentFiscalPreviews);
  exactFiscalPreviewQuery.set('cursor', approvedTransport.id);
  const emptyFiscalPreviewPage = await get(`${fiscalPreviewsPath}?${exactFiscalPreviewQuery}`, transportFiscalReviewer);
  assert.deepEqual(emptyFiscalPreviewPage, { previews: [], truncated: false });
  assert.deepEqual(await get(`${fiscalPreviewsPath}/export?${exactFiscalPreviewQuery}`, transportFiscalReviewer), {
    schemaVersion: 1, filters: { ...fiscalPreviewSelection, previewId: approvedTransport.id, cursor: approvedTransport.id },
    ...emptyFiscalPreviewPage,
  });
  const fiscalPreviewDossier = await app.inject({ url: `${transportPreview}/export`, headers: { cookie: transportFiscalReviewer } });
  assert.equal(fiscalPreviewDossier.statusCode, 200, fiscalPreviewDossier.payload);
  assert.equal(fiscalPreviewDossier.headers['content-disposition'], 'attachment; filename="dossie-previa-fiscal-transporte.json"');
  assert.equal(fiscalPreviewDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(fiscalPreviewDossier.json(), { schemaVersion: 1, preview: approvedTransport });
  await get(`${transportPreview}/export`, requester, 403);
  const transportComparisonPath = `${transportPreview}/comparison`;
  const transportComparison = await get(transportComparisonPath, transportFiscalReviewer);
  assert.equal(transportComparison.previewId, approvedTransport.id);
  assert.equal(transportComparison.comparisonStatus, 'MATCHED');
  assert.deepEqual(transportComparison.changes, []);
  const transportComparisonFile = await app.inject({ url: `${transportComparisonPath}?download=1`, headers: { cookie: transportFiscalPreparer } });
  assert.equal(transportComparisonFile.statusCode, 200, transportComparisonFile.payload);
  assert.equal(transportComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-previa-fiscal-transporte.json"');
  assert.equal(transportComparisonFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(transportComparisonFile.json(), transportComparison);
  await get(transportComparisonPath, requester, 403);

  const accountingOpeningUrl = '/api/accounting/opening-balances';
  const accountingOpening = await post(controller, accountingOpeningUrl, {
    reference: 'ABERTURA-PILOTO', period: '2027-01', currency: 'BRL', lines: [
      { account: 'INVENTORY', debitMinor: 2000, creditMinor: 0 },
      { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: 2000 },
    ],
  });
  assert.equal(accountingOpening.statusCode, 201, accountingOpening.payload);
  const openingApplyUrl = accountingOpeningUrl + '/' + accountingOpening.json().batch.id + '/actions/apply';
  assert.equal((await post(accountingManager, openingApplyUrl, { reason: 'Tentativa de aplicação em outra filial' })).statusCode, 404);
  const appliedOpening = await post(localAccountingManager, openingApplyUrl,
    { reason: 'Conferência independente de abertura' });
  assert.equal(appliedOpening.statusCode, 200, appliedOpening.payload);
  assert.equal(appliedOpening.json().batch.status, 'APPLIED');
  const openingBalanceRegistry = await get(accountingOpeningUrl, controller);
  const openingBalanceExportPath = `${accountingOpeningUrl}/export`;
  await get(openingBalanceExportPath, requester, 403);
  const openingBalanceDownload = await app.inject({ url: openingBalanceExportPath, headers: { cookie: controller } });
  assert.equal(openingBalanceDownload.statusCode, 200, openingBalanceDownload.payload);
  assert.equal(openingBalanceDownload.headers['content-disposition'], 'attachment; filename="saldos-contabeis-abertura.json"');
  assert.equal(openingBalanceDownload.headers['cache-control'], 'private, no-store');
  assert.ok(openingBalanceRegistry.batches.some(row => row.id === appliedOpening.json().batch.id && row.status === 'APPLIED'));
  assert.deepEqual(openingBalanceDownload.json(), { schemaVersion: 1, ...openingBalanceRegistry });
  const openingDossierPath = `${accountingOpeningUrl}/${appliedOpening.json().batch.id}/export`;
  const openingDossierFile = await app.inject({ url: openingDossierPath, headers: { cookie: controller } });
  assert.equal(openingDossierFile.statusCode, 200, openingDossierFile.payload);
  assert.equal(openingDossierFile.headers['content-disposition'], 'attachment; filename="dossie-abertura-contabil.json"');
  assert.equal(openingDossierFile.headers['cache-control'], 'private, no-store');
  const openingDossier = openingDossierFile.json();
  assert.deepEqual(openingDossier.totals, { debitMinor: '2000', creditMinor: '2000' });
  assert.equal(openingDossier.ledgerEntry.sourceEntryId, appliedOpening.json().batch.id);
  assert.equal(openingDossier.ledgerEntry.sourceReference, 'ABERTURA-PILOTO');
  await get(openingDossierPath, requester, 403);
  await get(openingDossierPath, accountingManager, 404);
  const openingReconciliationPath = `${accountingOpeningUrl}/${appliedOpening.json().batch.id}/reconciliation`;
  await get(openingReconciliationPath, requester, 403);
  await get(openingReconciliationPath, accountingManager, 404);
  const openingReconciliation = await get(openingReconciliationPath, localAccountingManager);
  assert.equal(openingReconciliation.status, 'MATCHED');
  assert.equal(openingReconciliation.ledgerEntry.id, openingDossier.ledgerEntry.id);
  assert.equal(openingReconciliation.lines.length, openingDossier.batch.lines.length);
  assert.ok(openingReconciliation.lines.every(line => line.status === 'MATCHED'
    && line.debitDeltaMinor === '0' && line.creditDeltaMinor === '0'));
  const openingReconciliationFile = await app.inject({
    url: `${openingReconciliationPath}?download=1`, headers: { cookie: controller },
  });
  assert.equal(openingReconciliationFile.statusCode, 200, openingReconciliationFile.payload);
  assert.equal(openingReconciliationFile.headers['content-disposition'], 'attachment; filename="conferencia-abertura-contabil.json"');
  assert.equal(openingReconciliationFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(openingReconciliationFile.json(), openingReconciliation);
  const accountingOpeningCoveragePath = `${accountingOpeningUrl}/coverage?periodFrom=2027-01&periodTo=2027-01&currency=BRL`;
  await get(accountingOpeningCoveragePath, requester, 403);
  const accountingOpeningCoverage = await get(accountingOpeningCoveragePath, localAccountingManager);
  assert.equal(accountingOpeningCoverage.groups.length, 1);
  assert.equal(accountingOpeningCoverage.groups[0].matched, '1');
  assert.deepEqual(accountingOpeningCoverage.issues, []);
  assert.deepEqual((await get(accountingOpeningCoveragePath, accountingManager)).groups, []);
  const accountingCoverageFile = await app.inject({
    url: `${accountingOpeningCoveragePath}&download=1`, headers: { cookie: controller },
  });
  assert.equal(accountingCoverageFile.statusCode, 200, accountingCoverageFile.payload);
  assert.equal(accountingCoverageFile.headers['content-disposition'], 'attachment; filename="cobertura-abertura-contabil.json"');
  assert.equal(accountingCoverageFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(accountingCoverageFile.json(), accountingOpeningCoverage);
  const accountingAmountCoveragePath = `${accountingOpeningCoveragePath}&amounts=1`;
  const accountingAmountCoverage = await get(accountingAmountCoveragePath, controller);
  assert.deepEqual(accountingAmountCoverage.groups[0].amounts, {
    expectedDebitMinor: '2000', expectedCreditMinor: '2000', postedDebitMinor: '2000', postedCreditMinor: '2000',
    debitDeltaMinor: '0', creditDeltaMinor: '0',
  });
  assert.deepEqual(await get(`${accountingAmountCoveragePath}&download=1`, localAccountingManager), accountingAmountCoverage);
  const appliedOpeningBalances = await get(`${accountingOpeningUrl}?status=APPLIED`, controller);
  assert.ok(appliedOpeningBalances.batches.some(row => row.id === appliedOpening.json().batch.id));
  assert.ok(appliedOpeningBalances.batches.every(row => row.status === 'APPLIED'));
  assert.ok(!(await get(`${accountingOpeningUrl}?status=DRAFT`, controller)).batches.some(row => row.id === appliedOpening.json().batch.id));
  assert.deepEqual(await get(`${openingBalanceExportPath}?status=APPLIED`, localAccountingManager), { schemaVersion: 1, ...appliedOpeningBalances });
  const balancesByReference = await get(`${accountingOpeningUrl}?status=APPLIED&q=abertura-piloto`, controller);
  assert.deepEqual(balancesByReference.batches.map(row => row.id), [appliedOpening.json().batch.id]);
  assert.deepEqual(await get(`${openingBalanceExportPath}?status=APPLIED&q=abertura-piloto`, localAccountingManager),
    { schemaVersion: 1, filters: { status: 'APPLIED', q: 'abertura-piloto' }, ...balancesByReference });
  const balanceBatch = balancesByReference.batches[0];
  const balancePeriodFilters = { status: 'APPLIED', q: 'abertura-piloto', periodFrom: balanceBatch.period,
    periodTo: balanceBatch.period, currency: balanceBatch.currency };
  const balancePeriodQuery = new URLSearchParams({ ...balancePeriodFilters, limit: '1' });
  const balancePeriodPage = await get(`${accountingOpeningUrl}?${balancePeriodQuery}`, controller);
  assert.deepEqual(balancePeriodPage, { ...balancesByReference, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${openingBalanceExportPath}?${balancePeriodQuery}`, localAccountingManager),
    { schemaVersion: 1, filters: { ...balancePeriodFilters, limit: 1 }, ...balancePeriodPage });
  assert.equal((await get(`${accountingOpeningUrl}?q=%00`, controller, 400)).code, 'INVALID_ACCOUNTING_OPENING_SEARCH');
  assert.equal((await get(`${accountingOpeningUrl}?status=INVALID`, controller, 400)).code, 'INVALID_ACCOUNTING_OPENING_STATUS');
  const openingLedger = await get('/api/accounting/ledger?period=2027-01', controller);
  assert.equal(openingLedger.entries.find(entry => entry.module === 'opening_balance').lines.length, 2);
  const openingPeriodReconciliation = await get('/api/accounting/reconciliation?period=2027-01', controller);
  assert.equal(openingPeriodReconciliation.balanced, true);
  const january = await get('/api/accounting/trial-balance?period=2027-01', controller);
  const januaryInventory = january.balances.find(row => row.account === 'INVENTORY' && row.currency === 'BRL');
  assert.equal(januaryInventory.openingAdjustmentMinor, '2000');
  const balanceClassificationPath = '/api/accounting/trial-balance/by-type?period=2027-01';
  await get(balanceClassificationPath, warehouse, 403);
  const classifiedBalances = await get(balanceClassificationPath, controller);
  assert.equal(classifiedBalances.period, '2027-01');
  assert.ok(classifiedBalances.groups.some(row => row.currency === 'BRL' && row.type === 'ASSET'));
  const classifiedExportPath = '/api/accounting/trial-balance/by-type/export?period=2027-01';
  await get(classifiedExportPath, warehouse, 403);
  const classifiedDownload = await app.inject({ url: classifiedExportPath, headers: { cookie: controller } });
  assert.equal(classifiedDownload.statusCode, 200, classifiedDownload.payload);
  assert.equal(classifiedDownload.headers['content-disposition'], 'attachment; filename="balancete-por-tipo.json"');
  assert.equal(classifiedDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(classifiedDownload.json(), { schemaVersion: 1, ...classifiedBalances });
  const incomeStatementPath = '/api/accounting/monthly-income-statement';
  const incomeStatementQuery = new URLSearchParams({ period: '2027-01', currency: 'BRL' });
  await get(`${incomeStatementPath}?${incomeStatementQuery}`, warehouse, 403);
  const incomeStatement = await get(`${incomeStatementPath}?${incomeStatementQuery}`, controller);
  assert.equal(incomeStatement.period, '2027-01');
  assert.equal(incomeStatement.currency, 'BRL');
  assert.ok(incomeStatement.currencies.every(row => row.currency === 'BRL'));
  assert.deepEqual(await get(`${incomeStatementPath}/export?${incomeStatementQuery}`, controller), incomeStatement);
  const incomeOriginQuery = `${incomeStatementQuery}&originBreakdown=1`;
  const incomeOrigins = await get(`${incomeStatementPath}?${incomeOriginQuery}`, controller);
  assert.equal(incomeOrigins.originBreakdown, '1');
  assert.deepEqual(incomeOrigins.currencies.map(({ origins, ...totals }) => totals), incomeStatement.currencies);
  for (const group of incomeOrigins.currencies) {
    assert.equal(group.origins.reduce((total, row) => total + BigInt(row.resultMinor), 0n), BigInt(group.resultMinor));
  }
  assert.deepEqual(await get(`${incomeStatementPath}/export?${incomeOriginQuery}`, controller), incomeOrigins);
  const incomeComparisonPath = `${incomeStatementPath}/comparison?from=2027-01&to=2027-01&currency=BRL`;
  await get(incomeComparisonPath, warehouse, 403);
  const incomeComparison = await get(incomeComparisonPath, controller);
  assert.equal(incomeComparison.from, '2027-01');
  assert.equal(incomeComparison.to, '2027-01');
  assert.equal(incomeComparison.currency, 'BRL');
  assert.ok(incomeComparison.currencies.every(row => row.resultChangeMinor === '0'));
  const incomeComparisonDownload = await app.inject({ url: `${incomeComparisonPath}&download=1`, headers: { cookie: controller } });
  assert.equal(incomeComparisonDownload.statusCode, 200, incomeComparisonDownload.payload);
  assert.equal(incomeComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-resultados-mensais.json"');
  assert.deepEqual(incomeComparisonDownload.json(), incomeComparison);
  const incomeComparisonDetails = await get(`${incomeComparisonPath}&originBreakdown=1`, controller);
  assert.equal(incomeComparisonDetails.originBreakdown, '1');
  assert.deepEqual(incomeComparisonDetails.currencies.map(({ origins, ...totals }) => totals), incomeComparison.currencies);
  assert.ok(incomeComparisonDetails.currencies.every(row => row.origins.every(origin => origin.resultChangeMinor === '0')));
  assert.deepEqual(await get(`${incomeComparisonPath}&originBreakdown=1&download=1`, controller), incomeComparisonDetails);
  const scopedIncomeStatement = await get(`${incomeStatementPath}?${incomeStatementQuery}&account=nao-existe`, controller);
  assert.deepEqual(scopedIncomeStatement, { ...incomeStatement, account: 'NAO-EXISTE', currencies: [] });
  assert.deepEqual(await get(`${incomeStatementPath}/export?${incomeStatementQuery}&account=nao-existe`, controller), scopedIncomeStatement);
  const scopedIncomeComparison = await get(`${incomeComparisonPath}&account=nao-existe&download=1`, controller);
  assert.deepEqual(scopedIncomeComparison, { ...incomeComparison, account: 'NAO-EXISTE', currencies: [] });
  const accumulatedIncomePath = '/api/accounting/accumulated-income-statement?from=2026-12&to=2027-01&currency=BRL';
  const salesPostingDiagnosisPath = '/api/accounting/sales-revenue-rules/diagnosis?currency=BRL';
  await get(salesPostingDiagnosisPath, warehouse, 403);
  const salesPostingDiagnosis = await get(salesPostingDiagnosisPath, controller);
  assert.deepEqual(salesPostingDiagnosis.operations.map(row => [row.currency, row.ruleId, row.invoiceReady, row.returnReady]),
    [['BRL', null, true, true]]);
  assert.deepEqual(await get(`${salesPostingDiagnosisPath}&download=1`, controller), salesPostingDiagnosis);
  const salesSimulationRulesPath = '/api/accounting/sales-revenue-rules';
  const simulationRule = await post(localAccountingManager, salesSimulationRulesPath, {
    currency: 'USD', revenueAccount: 'SALES', returnAccount: 'SALES_RETURNS', collectionAccount: 'BANK',
    refundAccount: 'BANK',
    reason: 'Validar simulação antes da aprovação',
  });
  assert.equal(simulationRule.statusCode, 201, simulationRule.payload);
  const salesSimulationPath = `${salesSimulationRulesPath}/${simulationRule.json().rule.id}/simulation?amountMinor=1250`;
  await get(salesSimulationPath, warehouse, 403);
  const salesSimulation = await get(salesSimulationPath, controller);
  assert.equal(salesSimulation.selected.status, 'PENDING');
  assert.equal(salesSimulation.current.ruleId, null);
  assert.deepEqual(salesSimulation.selected.returnLines, [
    { account: 'SALES_RETURNS', debitMinor: '1250', creditMinor: '0' },
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '0', creditMinor: '1250' },
  ]);
  assert.deepEqual(salesSimulation.selected.collectionLines, [
    { account: 'BANK', debitMinor: '1250', creditMinor: '0' },
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '0', creditMinor: '1250' },
  ]);
  assert.deepEqual(salesSimulation.selected.refundLines, [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: '1250', creditMinor: '0' },
    { account: 'BANK', debitMinor: '0', creditMinor: '1250' },
  ]);
  assert.deepEqual(await get(`${salesSimulationPath}&download=1`, controller), salesSimulation);
  const salesRuleApplicationPath = `/api/accounting/sales/${refunded.id}/rule-applications`;
  await get(salesRuleApplicationPath, warehouse, 403);
  await get(salesRuleApplicationPath, accountingManager, 404);
  const salesRuleApplication = await get(salesRuleApplicationPath, controller);
  const historicalSaleReturn = salesRuleApplication.entries.find(row => row.reference === 'DEV-1');
  assert.equal(historicalSaleReturn.invoiceId, 'FAT-1');
  assert.equal(historicalSaleReturn.status, 'MATCHED');
  assert.deepEqual(historicalSaleReturn.recordedLines, historicalSaleReturn.postedLines);
  const historicalSaleCollection = salesRuleApplication.entries.find(row => row.kind === 'COLLECTION' && row.reference === 'RC-1');
  assert.equal(historicalSaleCollection.invoiceId, 'FAT-1');
  assert.equal(historicalSaleCollection.status, 'MATCHED');
  assert.deepEqual(historicalSaleCollection.recordedLines, historicalSaleCollection.postedLines);
  const historicalSaleRefund = salesRuleApplication.entries.find(row => row.kind === 'REFUND' && row.reference === 'REEMB-1');
  assert.equal(historicalSaleRefund.invoiceId, 'FAT-1');
  assert.equal(historicalSaleRefund.status, 'MATCHED');
  assert.deepEqual(historicalSaleRefund.recordedLines, historicalSaleRefund.postedLines);
  assert.deepEqual(await get(`${salesRuleApplicationPath}?download=1`, controller), salesRuleApplication);
  const historicalReturnDiagnosisPath = '/api/accounting/sales-revenue-rules/historical-returns?currency=BRL';
  await get(historicalReturnDiagnosisPath, warehouse, 403);
  const historicalReturnDiagnosis = await get(historicalReturnDiagnosisPath, controller);
  assert.ok(historicalReturnDiagnosis.groups.some(row => row.currency === 'BRL' && BigInt(row.invoiceCount) > 0n));
  assert.deepEqual(await get(`${historicalReturnDiagnosisPath}&download=1`, controller), historicalReturnDiagnosis);
  await get(accumulatedIncomePath, warehouse, 403);
  const accumulatedIncome = await get(accumulatedIncomePath, controller);
  assert.deepEqual(accumulatedIncome.months.map(row => row.period), ['2026-12', '2027-01']);
  assert.deepEqual(accumulatedIncome.months[1].currencies, incomeStatement.currencies);
  const accumulatedIncomeDownload = await app.inject({ url: `${accumulatedIncomePath}&download=1`, headers: { cookie: controller } });
  assert.equal(accumulatedIncomeDownload.statusCode, 200, accumulatedIncomeDownload.payload);
  assert.equal(accumulatedIncomeDownload.headers['cache-control'], 'private, no-store');
  assert.equal(accumulatedIncomeDownload.headers['content-disposition'], 'attachment; filename="resultado-contabil-acumulado.json"');
  assert.deepEqual(accumulatedIncomeDownload.json(), accumulatedIncome);
  const accumulatedOriginsPath = `${accumulatedIncomePath}&originBreakdown=1`;
  const accumulatedIncomeOrigins = await get(accumulatedOriginsPath, controller);
  assert.equal(accumulatedIncomeOrigins.originBreakdown, '1');
  assert.deepEqual(accumulatedIncomeOrigins.months, accumulatedIncome.months);
  assert.deepEqual(accumulatedIncomeOrigins.currencies.map(({ origins, ...totals }) => totals), accumulatedIncome.currencies);
  assert.ok(accumulatedIncomeOrigins.currencies[0].origins.some(row => row.module === 'sales'));
  assert.deepEqual(await get(`${accumulatedOriginsPath}&download=1`, controller), accumulatedIncomeOrigins);
  assert.equal((await get(`${accumulatedIncomePath}&originBreakdown=0`, controller, 400)).code,
    'INVALID_INCOME_STATEMENT_ORIGIN_BREAKDOWN');
  const financialPositionPath = '/api/accounting/financial-position';
  await get(`${financialPositionPath}?${incomeStatementQuery}`, warehouse, 403);
  const financialPosition = await get(`${financialPositionPath}?${incomeStatementQuery}`, controller);
  assert.equal(financialPosition.period, '2027-01');
  assert.equal(financialPosition.currency, 'BRL');
  assert.ok(financialPosition.currencies[0].accounts.some(row => row.account === 'INVENTORY' && row.type === 'ASSET'));
  assert.deepEqual(await get(`${financialPositionPath}/export?${incomeStatementQuery}`, controller), financialPosition);
  const positionSeriesPath = `${financialPositionPath}/series?from=2026-12&to=2027-02&currency=BRL`;
  await get(positionSeriesPath, warehouse, 403);
  const positionSeries = await get(positionSeriesPath, controller);
  assert.deepEqual(positionSeries.months.map(row => row.period), ['2026-12', '2027-01', '2027-02']);
  assert.deepEqual(positionSeries.months[1].currencies, financialPosition.currencies.map(({ accounts, ...totals }) => totals));
  const positionSeriesDownload = await app.inject({ url: `${positionSeriesPath}&download=1`, headers: { cookie: controller } });
  assert.equal(positionSeriesDownload.headers['content-disposition'], 'attachment; filename="serie-posicao-patrimonial.json"');
  assert.equal(positionSeriesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(positionSeriesDownload.json(), positionSeries);
  const inventoryAccountSeriesPath = `${positionSeriesPath}&account=inventory`;
  const inventoryAccountSeries = await get(inventoryAccountSeriesPath, controller);
  assert.equal(inventoryAccountSeries.account, 'INVENTORY');
  assert.equal(inventoryAccountSeries.accountType, 'ASSET');
  assert.deepEqual(inventoryAccountSeries.months.map(({ accountBalances, ...month }) => month), positionSeries.months);
  const [inventoryAccountMonth] = inventoryAccountSeries.months[1].accountBalances;
  assert.equal(inventoryAccountMonth.closingMinor, financialPosition.currencies[0].accounts
    .find(row => row.account === 'INVENTORY').balanceMinor);
  assert.equal(BigInt(inventoryAccountMonth.openingMinor) + BigInt(inventoryAccountMonth.movementMinor),
    BigInt(inventoryAccountMonth.closingMinor));
  assert.deepEqual(await get(`${inventoryAccountSeriesPath}&download=1`, controller), inventoryAccountSeries);
  assert.equal((await get(`${positionSeriesPath}&originBreakdown=1`, controller, 400)).code,
    'INVALID_FINANCIAL_POSITION_ORIGIN_BREAKDOWN');
  assert.equal((await get(`${inventoryAccountSeriesPath}&originBreakdown=0`, controller, 400)).code,
    'INVALID_FINANCIAL_POSITION_ORIGIN_BREAKDOWN');
  const inventoryOriginsPath = `${inventoryAccountSeriesPath}&originBreakdown=1`;
  await get(inventoryOriginsPath, warehouse, 403);
  const inventoryOrigins = await get(inventoryOriginsPath, controller);
  assert.equal(inventoryOrigins.originBreakdown, '1');
  assert.deepEqual(inventoryOrigins.months.map(({ currencies }) => currencies), positionSeries.months.map(({ currencies }) => currencies));
  const [inventoryOriginsMonth] = inventoryOrigins.months[1].accountBalances;
  const { origins: inventoryMovementOrigins, ...inventoryBalances } = inventoryOriginsMonth;
  assert.deepEqual(inventoryBalances, inventoryAccountMonth);
  assert.ok(inventoryMovementOrigins.every(row => row.module !== 'opening_balance'));
  assert.equal(inventoryMovementOrigins.reduce((total, row) => total + BigInt(row.netMinor), 0n), BigInt(januaryInventory.movementMinor));
  assert.equal(inventoryOriginsMonth.openingMinor, januaryInventory.openingMinor);
  assert.deepEqual(await get(`${inventoryOriginsPath}&download=1`, controller), inventoryOrigins);
  const equityMovementsPath = `/api/accounting/equity-movements?${incomeStatementQuery}`;
  await get(equityMovementsPath, warehouse, 403);
  const equityMovements = await get(equityMovementsPath, controller);
  assert.equal(equityMovements.period, '2027-01');
  assert.equal(equityMovements.currency, 'BRL');
  assert.equal(equityMovements.currencies[0]?.totals.closingMinor ?? '0', financialPosition.currencies[0].equityMinor);
  const equityMovementsFile = await app.inject({ url: `${equityMovementsPath}&download=1`, headers: { cookie: controller } });
  assert.equal(equityMovementsFile.headers['content-disposition'], 'attachment; filename="mutacoes-patrimonio-liquido.json"');
  assert.deepEqual(equityMovementsFile.json(), equityMovements);
  const equityAccountPath = `${equityMovementsPath}&account=NAO-EXISTE`;
  const equityAccountReport = await get(equityAccountPath, controller);
  assert.equal(equityAccountReport.account, 'NAO-EXISTE');
  assert.deepEqual(equityAccountReport.currencies, []);
  assert.deepEqual(await get(`${equityAccountPath}&download=1`, controller), equityAccountReport);
  const positionComparisonPath = `${financialPositionPath}/comparison?from=2026-12&to=2027-01&currency=BRL`;
  await get(positionComparisonPath, warehouse, 403);
  const positionComparison = await get(positionComparisonPath, controller);
  const [comparedPosition] = positionComparison.currencies;
  assert.equal(comparedPosition.to.assetsMinor, financialPosition.currencies[0].assetsMinor);
  assert.equal(comparedPosition.variation.assetsMinor, String(BigInt(comparedPosition.to.assetsMinor) - BigInt(comparedPosition.from.assetsMinor)));
  const positionComparisonFile = await app.inject({ url: `${positionComparisonPath}&download=1`, headers: { cookie: controller } });
  assert.equal(positionComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-posicao-patrimonial.json"');
  assert.deepEqual(positionComparisonFile.json(), positionComparison);
  const detailedPositionPath = `${positionComparisonPath}&detail=1`;
  const detailedPosition = await get(detailedPositionPath, controller);
  const inventoryPositionDetail = detailedPosition.currencies[0].accounts.find(row => row.account === 'INVENTORY');
  assert.equal(inventoryPositionDetail.type, 'ASSET');
  assert.equal(inventoryPositionDetail.changeMinor, String(BigInt(inventoryPositionDetail.toMinor) - BigInt(inventoryPositionDetail.fromMinor)));
  const [positionDetail] = detailedPosition.currencies;
  const expectedUnclassified = [...new Set([...positionDetail.from.unclassifiedAccounts, ...positionDetail.to.unclassifiedAccounts]
    .map(row => row.account))].sort();
  assert.deepEqual(positionDetail.unclassifiedAccountChanges.map(row => row.account), expectedUnclassified);
  assert.ok(positionDetail.unclassifiedAccountChanges.every(row => row.changeMinor === String(BigInt(row.toMinor) - BigInt(row.fromMinor))));
  assert.deepEqual(await get(`${detailedPositionPath}&download=1`, controller), detailedPosition);
  const assetMovementsPath = '/api/accounting/asset-account-movements?period=2027-01&accounts=INVENTORY&currency=BRL';
  await get(assetMovementsPath, warehouse, 403);
  const assetMovements = await get(assetMovementsPath, controller);
  assert.equal(assetMovements.currencies[0].totals.openingAdjustmentMinor, januaryInventory.openingAdjustmentMinor);
  assert.equal(assetMovements.currencies[0].totals.closingMinor, januaryInventory.closingMinor);
  const assetMovementsDownload = await app.inject({ url: `${assetMovementsPath}&download=1`, headers: { cookie: controller } });
  assert.equal(assetMovementsDownload.statusCode, 200, assetMovementsDownload.payload);
  assert.equal(assetMovementsDownload.headers['content-disposition'], 'attachment; filename="movimentos-contas-ativo.json"');
  assert.deepEqual(assetMovementsDownload.json(), assetMovements);
  const liabilityMovementsPath = '/api/accounting/liability-account-movements?period=2027-01&accounts=ACCOUNTS_PAYABLE&currency=BRL';
  await get(liabilityMovementsPath, warehouse, 403);
  const liabilityMovements = await get(liabilityMovementsPath, controller);
  const payable = january.balances.find(row => row.currency === 'BRL' && row.account === 'ACCOUNTS_PAYABLE');
  assert.equal(liabilityMovements.currencies[0].totals.closingMinor, String(-BigInt(payable.closingMinor)));
  assert.deepEqual(await get(`${liabilityMovementsPath}&download=1`, controller), liabilityMovements);
  const cashMovementsPath = '/api/accounting/cash-movements?period=2027-01&accounts=BANK&currency=BRL';
  await get(cashMovementsPath, warehouse, 403);
  const cashMovements = await get(cashMovementsPath, controller);
  const cashBalance = january.balances.find(row => row.currency === 'BRL' && row.account === 'BANK');
  assert.equal(cashMovements.currencies[0].totals.closingMinor, cashBalance.closingMinor);
  const cashMovementsDownload = await app.inject({ url: `${cashMovementsPath}&download=1`, headers: { cookie: controller } });
  assert.equal(cashMovementsDownload.statusCode, 200, cashMovementsDownload.payload);
  assert.equal(cashMovementsDownload.headers['content-disposition'], 'attachment; filename="movimentos-caixa.json"');
  assert.deepEqual(cashMovementsDownload.json(), cashMovements);
  const cashAccountDetailPath = `${cashMovementsPath}&accountBreakdown=1`;
  const cashAccountDetail = await get(cashAccountDetailPath, controller);
  const [bankAccountBalance] = cashAccountDetail.currencies[0].accountBalances;
  assert.equal(cashAccountDetail.accountBreakdown, '1');
  assert.equal(bankAccountBalance.account, 'BANK');
  assert.equal(bankAccountBalance.closingMinor, cashBalance.closingMinor);
  assert.deepEqual(await get(`${cashAccountDetailPath}&download=1`, controller), cashAccountDetail);
  await get(`${cashMovementsPath}&accountBreakdown=0`, controller, 400);
  const cashEntriesPath = '/api/accounting/cash-movements/entries?period=2027-01&accounts=BANK&currency=BRL';
  await get(cashEntriesPath, warehouse, 403);
  const cashEntries = await get(cashEntriesPath, controller);
  assert.equal(cashEntries.nextCursor, null);
  const netCashEntries = cashEntries.entries.filter(entry => entry.effect !== 'OPENING')
    .reduce((sum, entry) => sum + BigInt(entry.netMinor), 0n);
  assert.equal(String(netCashEntries), cashMovements.currencies[0].totals.netMinor);
  const cashEntriesDownload = await app.inject({ url: `${cashEntriesPath}&download=1`, headers: { cookie: controller } });
  assert.equal(cashEntriesDownload.statusCode, 200, cashEntriesDownload.payload);
  assert.equal(cashEntriesDownload.headers['content-disposition'], 'attachment; filename="partidas-caixa.json"');
  assert.deepEqual(cashEntriesDownload.json(), cashEntries);
  const cashAmountPath = `${cashEntriesPath}&minAbsoluteNetMinor=0`;
  const cashAmountEntries = await get(cashAmountPath, controller);
  assert.equal(cashAmountEntries.minAbsoluteNetMinor, '0');
  assert.deepEqual(cashAmountEntries.entries, cashEntries.entries);
  assert.deepEqual(cashAmountEntries.currencyTotals, cashEntries.entries.length ? [{ currency: 'BRL', count: cashEntries.total,
    ...Object.fromEntries(['debitMinor', 'creditMinor', 'netMinor'].map(key =>
      [key, String(cashEntries.entries.reduce((sum, entry) => sum + BigInt(entry[key]), 0n))])),
  }] : []);
  assert.deepEqual(await get(`${cashAmountPath}&download=1`, controller), cashAmountEntries);
  const cashComparisonPath = '/api/accounting/cash-movements/comparison?from=2026-12&to=2027-01&accounts=BANK&currency=BRL';
  await get(cashComparisonPath, warehouse, 403);
  const cashComparison = await get(cashComparisonPath, controller);
  assert.deepEqual(cashComparison.currencies[0].totals.to, cashMovements.currencies[0].totals);
  const cashComparisonDownload = await app.inject({ url: `${cashComparisonPath}&download=1`, headers: { cookie: controller } });
  assert.equal(cashComparisonDownload.statusCode, 200, cashComparisonDownload.payload);
  assert.equal(cashComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-movimentos-caixa.json"');
  assert.deepEqual(cashComparisonDownload.json(), cashComparison);
  const cashAccountComparisonPath = `${cashComparisonPath}&accountBreakdown=1`;
  const cashAccountComparison = await get(cashAccountComparisonPath, controller);
  const [bankComparison] = cashAccountComparison.currencies[0].accountBalances;
  assert.equal(cashAccountComparison.accountBreakdown, '1');
  assert.equal(bankComparison.account, 'BANK');
  assert.equal(bankComparison.to.closingMinor, cashAccountDetail.currencies[0].accountBalances[0].closingMinor);
  assert.deepEqual(await get(`${cashAccountComparisonPath}&download=1`, controller), cashAccountComparison);
  const cashSeriesPath = '/api/accounting/cash-movements/series?from=2026-12&to=2027-02&accounts=BANK&currency=BRL';
  await get(cashSeriesPath, warehouse, 403);
  const cashSeries = await get(cashSeriesPath, controller);
  const [decemberCash, januaryCash, februaryCash] = cashSeries.currencies[0].periods;
  assert.deepEqual(decemberCash, { period: '2026-12', ...cashComparison.currencies[0].totals.from });
  assert.deepEqual(januaryCash, { period: '2027-01', ...cashMovements.currencies[0].totals });
  assert.equal(februaryCash.previousMinor, januaryCash.closingMinor);
  const cashSeriesDownload = await app.inject({ url: `${cashSeriesPath}&download=1`, headers: { cookie: controller } });
  assert.equal(cashSeriesDownload.statusCode, 200, cashSeriesDownload.payload);
  assert.equal(cashSeriesDownload.headers['content-disposition'], 'attachment; filename="serie-movimentos-caixa.json"');
  assert.deepEqual(cashSeriesDownload.json(), cashSeries);
  const sumBalance = rows => rows.reduce((sum, row) => sum + BigInt(row.closingMinor), 0n);
  assert.equal(sumBalance(classifiedBalances.groups.filter(row => row.currency === 'BRL')),
    sumBalance(january.balances.filter(row => row.currency === 'BRL')));
  const resultClosingPath = '/api/accounting/result-closing-preview?period=2027-01';
  await get(resultClosingPath, warehouse, 403);
  const closingWithoutAccount = await get(resultClosingPath, controller);
  const closingInBRL = closingWithoutAccount.currencies.find(row => row.currency === 'BRL');
  assert.ok(closingInBRL.lines.some(row => row.type === 'REVENUE'));
  assert.equal(closingInBRL.counterpart, null);
  const closingWithAccount = await get(`${resultClosingPath}&equityAccount=3.46`, controller);
  const closingProposal = closingWithAccount.currencies.find(row => row.currency === 'BRL');
  const closingLines = [closingProposal.counterpart, ...closingProposal.lines].filter(Boolean);
  assert.equal(closingLines.reduce((sum, row) => sum + BigInt(row.debitMinor) - BigInt(row.creditMinor), 0n), 0n);
  const closingProposalsPath = '/api/accounting/result-closing-proposals';
  const closingRequest = { period: '2027-01', equityAccount: '3.46', reason: 'Submeter partidas para revisão independente' };
  await get(`${closingProposalsPath}?period=2027-01`, warehouse, 403);
  assert.equal((await post(localAccountingManager, closingProposalsPath, closingRequest)).statusCode, 403);
  const closingDraft = await post(controller, closingProposalsPath, closingRequest);
  assert.equal(closingDraft.statusCode, 201, closingDraft.payload);
  assert.equal(closingDraft.json().proposal.status, 'PENDING');
  assert.deepEqual(closingDraft.json().proposal.snapshot.currencies, closingWithAccount.currencies);
  const closingDraftId = closingDraft.json().proposal.id;
  const closingComparisonPath = `${closingProposalsPath}/${closingDraftId}/comparison`;
  const closingComparison = await get(closingComparisonPath, controller);
  assert.equal(closingComparison.status, 'CURRENT');
  assert.deepEqual(closingComparison.differences, []);
  await get(closingComparisonPath, warehouse, 403);
  const closingComparisonFile = await app.inject({ url: `${closingComparisonPath}?download=1`, headers: { cookie: controller } });
  assert.equal(closingComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-proposta-encerramento.json"');
  assert.deepEqual(closingComparisonFile.json(), closingComparison);
  const reviewedClosing = await post(localAccountingManager, `${closingProposalsPath}/${closingDraftId}/review`, {
    decision: 'approve', reason: 'Partidas e competência conferidas independentemente',
  });
  assert.equal(reviewedClosing.statusCode, 200, reviewedClosing.payload);
  assert.equal(reviewedClosing.json().proposal.status, 'APPROVED');
  assert.ok((await get(`${closingProposalsPath}?period=2027-01`, controller)).proposals.some(row => row.id === closingDraftId));
  assert.deepEqual(await get('/api/accounting/trial-balance?period=2027-01', controller), january);
  const closingPostPath = `${closingProposalsPath}/${closingDraftId}/post`;
  const postingReason = { reason: 'Contabilizar as partidas aprovadas do encerramento' };
  await get('/api/accounting/result-closing-proposals?period=2027-01', warehouse, 403);
  const deniedClosingPosting = await post(controller, closingPostPath, postingReason);
  assert.equal(deniedClosingPosting.statusCode, 403, deniedClosingPosting.payload);
  const closingPostingKey = randomUUID();
  const postedClosing = await post(localAccountingManager, closingPostPath, postingReason, closingPostingKey);
  assert.equal(postedClosing.statusCode, 200, postedClosing.payload);
  assert.equal(postedClosing.json().posting.accountingDate, '2027-01-31');
  assert.equal((await get(closingComparisonPath, controller)).status, 'POSTED');
  const repeatedClosing = await post(localAccountingManager, closingPostPath, postingReason, closingPostingKey);
  assert.equal(repeatedClosing.statusCode, 200, repeatedClosing.payload);
  assert.deepEqual(repeatedClosing.json(), postedClosing.json());
  const ledgerWithClosing = await get('/api/accounting/ledger?period=2027-01', controller);
  const resultEntries = ledgerWithClosing.entries.filter(row => row.module === 'result_closing');
  assert.equal(resultEntries.length, closingWithAccount.currencies.length);
  const closedTrialBalance = await get('/api/accounting/trial-balance?period=2027-01', controller);
  for (const row of closingProposal.lines) {
    assert.equal(closedTrialBalance.balances.find(balance => balance.account === row.account && balance.currency === 'BRL').closingMinor, '0');
  }
  assert.equal((await get('/api/accounting/reconciliation?period=2027-01', controller)).balanced, true);
  const readinessPath = '/api/accounting/result-closing-readiness?period=2027-01';
  await get(readinessPath, warehouse, 403);
  assert.equal((await get(readinessPath, localAccountingManager)).ready, true);
  const { periods: periodsAfterPosting } = await get('/api/accounting/periods', controller);
  assert.equal(periodsAfterPosting.find(row => row.period === '2027-01').status, 'OPEN');
  const laterMovementsPath = `${closingProposalsPath}/${closingDraftId}/later-movements`;
  await get(laterMovementsPath, warehouse, 403);
  const postedMovementReview = await get(laterMovementsPath, controller);
  assert.equal(postedMovementReview.status, 'POSTED');
  assert.equal(postedMovementReview.summary.entryCount, '0');
  await get(`${laterMovementsPath}/export`, warehouse, 403);
  const resultMovementExport = await app.inject({ url: `${laterMovementsPath}/export?impact=RESULT`, headers: { cookie: controller } });
  assert.equal(resultMovementExport.statusCode, 200, resultMovementExport.payload);
  assert.equal(resultMovementExport.headers['content-disposition'], 'attachment; filename="movimentos-apos-encerramento.json"');
  assert.equal(resultMovementExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(resultMovementExport.json(), { schemaVersion: 1, filters: { impact: 'RESULT' },
    ...await get(`${laterMovementsPath}?impact=RESULT`, controller) });
  assert.equal((await get(`${laterMovementsPath}/export?impact=INVALID`, controller, 400)).code, 'INVALID_RESULT_CLOSING_MOVEMENT_IMPACT');
  const closingMovementCursor = postedMovementReview.ledgerBoundaryId;
  assert.deepEqual(await get(`${laterMovementsPath}/export?cursor=${closingMovementCursor}&limit=1`, controller), {
    schemaVersion: 1, filters: { impact: null, cursor: closingMovementCursor, limit: 1 }, ...postedMovementReview,
  });
  assert.equal((await get(`${laterMovementsPath}?cursor=invalid`, controller, 400)).code, 'INVALID_RESULT_CLOSING_MOVEMENT_CURSOR');
  const closingReversalPath = `${closingProposalsPath}/${closingDraftId}/reverse`;
  const closingReversalReason = { reason: 'Estornar integralmente o encerramento para nova conferência' };
  assert.equal((await post(controller, closingReversalPath, closingReversalReason)).statusCode, 403);
  const postedReversal = await post(localAccountingManager, closingReversalPath, closingReversalReason);
  assert.equal(postedReversal.statusCode, 200, postedReversal.payload);
  assert.equal(postedReversal.json().reversal.period, '2027-01');
  const closingAuditPath = `${closingProposalsPath}/${closingDraftId}/posting-audit`;
  await get(closingAuditPath, warehouse, 403);
  const closingAudit = await get(closingAuditPath, controller);
  assert.equal(closingAudit.status, 'CONSISTENT');
  assert.equal(closingAudit.reversalId, postedReversal.json().reversal.id);
  assert.equal(closingAudit.summary.matched, resultEntries.length * 2);
  assert.deepEqual(await get(`${closingAuditPath}?download=1`, controller), closingAudit);
  const reversalLedgerQuery = new URLSearchParams({ period: '2027-01', module: 'result_closing',
    documentId: resultEntries[0].documentId, entryKind: 'REVERSAL', limit: '1' });
  const scopedReversalLedger = await get(`/api/accounting/ledger?${reversalLedgerQuery}`, controller);
  assert.equal(scopedReversalLedger.total, String(resultEntries.length));
  assert.ok(scopedReversalLedger.entries.every(entry => entry.reversalOf && entry.documentId === resultEntries[0].documentId));
  assert.deepEqual(await get(`/api/accounting/ledger/export?${reversalLedgerQuery}`, controller), {
    schemaVersion: 1, ...scopedReversalLedger,
    filters: { ...Object.fromEntries(reversalLedgerQuery), sourceReference: null, limit: 1 },
  });
  const proposalRegistry = await get(`${closingProposalsPath}?period=2027-01`, controller);
  const proposalExportPath = `${closingProposalsPath}/export?period=2027-01`;
  await get(proposalExportPath, warehouse, 403);
  const proposalDownload = await app.inject({ url: proposalExportPath, headers: { cookie: controller } });
  assert.equal(proposalDownload.statusCode, 200, proposalDownload.payload);
  assert.equal(proposalDownload.headers['content-disposition'], 'attachment; filename="propostas-encerramento-resultado.json"');
  assert.equal(proposalDownload.headers['cache-control'], 'private, no-store');
  assert.equal(proposalRegistry.proposals.find(row => row.id === closingDraftId).posting.reversal.id, postedReversal.json().reversal.id);
  assert.deepEqual(proposalDownload.json(), { schemaVersion: 1, filters: { period: '2027-01' }, ...proposalRegistry });
  const approvedClosingProposals = await get(`${closingProposalsPath}?period=2027-01&status=APPROVED`, controller);
  assert.ok(approvedClosingProposals.proposals.some(row => row.id === closingDraftId && row.posting.reversal.id === postedReversal.json().reversal.id));
  assert.deepEqual((await get(`${closingProposalsPath}?period=2027-01&status=PENDING`, controller)).proposals, []);
  assert.deepEqual(await get(`${proposalExportPath}&status=APPROVED`, controller),
    { schemaVersion: 1, filters: { period: '2027-01', status: 'APPROVED' }, ...approvedClosingProposals });
  const reversedClosingQuery = '&status=APPROVED&postingStatus=REVERSED';
  const reversedClosingProposals = await get(`${closingProposalsPath}?period=2027-01${reversedClosingQuery}`, controller);
  assert.deepEqual(reversedClosingProposals.proposals.map(row => row.id), [closingDraftId]);
  assert.deepEqual(await get(`${proposalExportPath}${reversedClosingQuery}`, controller),
    { schemaVersion: 1, filters: { period: '2027-01', status: 'APPROVED', postingStatus: 'REVERSED' }, ...reversedClosingProposals });
  const closingReviewDay = reversedClosingProposals.proposals[0].reviewedAt.slice(0, 10);
  const closingReviewQuery = `${reversedClosingQuery}&reviewedFrom=${closingReviewDay}&reviewedTo=${closingReviewDay}&limit=1`;
  const datedClosingPage = await get(`${closingProposalsPath}?period=2027-01${closingReviewQuery}`, controller);
  assert.deepEqual(datedClosingPage, { ...reversedClosingProposals, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${proposalExportPath}${closingReviewQuery}&cursor=${closingDraftId}`, controller), {
    schemaVersion: 1, filters: { period: '2027-01', status: 'APPROVED', postingStatus: 'REVERSED',
      reviewedFrom: closingReviewDay, reviewedTo: closingReviewDay, limit: 1, cursor: closingDraftId },
    proposals: [], truncated: false, total: '1', nextCursor: null,
  });
  assert.equal((await get(`${proposalExportPath}&postingStatus=INVALID`, controller, 400)).code, 'INVALID_RESULT_CLOSING_POSTING_STATUS');
  assert.equal((await get(`${closingProposalsPath}?status=INVALID`, controller, 400)).code, 'INVALID_RESULT_CLOSING_PROPOSAL_STATUS');
  const duplicateClosingReversal = await post(localAccountingManager, closingReversalPath, closingReversalReason);
  assert.equal(duplicateClosingReversal.statusCode, 409, duplicateClosingReversal.payload);
  assert.equal(duplicateClosingReversal.json().code, 'RESULT_CLOSING_ALREADY_REVERSED');
  const blockedReadiness = await get(readinessPath, localAccountingManager);
  assert.equal(blockedReadiness.ready, false);
  assert.ok(blockedReadiness.branches.some(branch => branch.status === 'POSTING_REQUIRED' && branch.postingId === null));
  const readinessExportPath = '/api/accounting/result-closing-readiness/export?period=2027-01';
  await get(readinessExportPath, warehouse, 403);
  await get('/api/accounting/result-closing-readiness/export?period=2027-13', localAccountingManager, 400);
  const readinessExport = await app.inject({ url: readinessExportPath, headers: { cookie: localAccountingManager } });
  assert.equal(readinessExport.statusCode, 200, readinessExport.payload);
  assert.equal(readinessExport.headers['content-disposition'], 'attachment; filename="encerramento-resultado-2027-01.json"');
  assert.equal(readinessExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(readinessExport.json(), { schemaVersion: 1, ...blockedReadiness });
  const companyClosingPath = '/api/accounting/period-closing-readiness';
  await get(`${companyClosingPath}?period=2027-01`, warehouse, 403);
  await get(`${companyClosingPath}/export?period=2027-01`, controller, 403);
  assert.equal((await get(`${companyClosingPath}?period=2027-13`, localAccountingManager, 400)).code, 'INVALID_ACCOUNTING_PERIOD');
  const companyClosingReport = await get(`${companyClosingPath}?period=2027-01`, localAccountingManager);
  assert.equal(companyClosingReport.periodStatus, 'OPEN');
  assert.equal(companyClosingReport.ready, false);
  assert.equal(companyClosingReport.resultClosingReady, false);
  assert.equal(companyClosingReport.ledgerBalanced, true);
  const reversedClosingBranch = companyClosingReport.branches.find(row => row.resultClosingStatus === 'POSTING_REQUIRED');
  assert.ok(reversedClosingBranch?.ledgerBalanced);
  assert.deepEqual(reversedClosingBranch.blockers, ['RESULT_CLOSING_POSTING_REQUIRED']);
  assert.deepEqual(reversedClosingBranch.ledgerDifferences, []);
  const periodComparisonPath = `${companyClosingPath}/comparison?from=2027-01&to=2035-02`;
  const periodComparison = await get(periodComparisonPath, localAccountingManager);
  assert.deepEqual(periodComparison.from, { period: '2027-01', periodStatus: 'OPEN', ready: false, blockedBranches: 1 });
  assert.deepEqual(periodComparison.branches.find(row => row.branchId === reversedClosingBranch.branchId).resolved,
    reversedClosingBranch.blockers);
  await get(periodComparisonPath, controller, 403);
  const periodComparisonFile = await app.inject({
    url: `${periodComparisonPath}&download=1`, headers: { cookie: localAccountingManager },
  });
  assert.equal(periodComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-fechamento.json"');
  assert.equal(periodComparisonFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(periodComparisonFile.json(), periodComparison);
  const periodModuleComparisonPath = `${periodComparisonPath}&ledgerModuleCoverage=1`;
  const periodModuleComparison = await get(periodModuleComparisonPath, localAccountingManager);
  assert.deepEqual(periodModuleComparison, { ...periodComparison, ledgerModuleComparison: [] });
  assert.deepEqual(await get(`${periodModuleComparisonPath}&download=1`, localAccountingManager), periodModuleComparison);
  const comparisonBlocker = 'RESULT_CLOSING_POSTING_REQUIRED';
  const resolvedComparisonPath = `${periodModuleComparisonPath}&change=RESOLVED&blocker=${comparisonBlocker}`;
  const resolvedComparison = await get(resolvedComparisonPath, localAccountingManager);
  assert.deepEqual(resolvedComparison, { ...periodModuleComparison,
    branches: periodComparison.branches.filter(row => row.resolved.includes(comparisonBlocker)),
    filteredCount: 1, totalBranches: periodComparison.branches.length, filters: { change: 'RESOLVED', blocker: comparisonBlocker } });
  assert.deepEqual(await get(`${resolvedComparisonPath}&download=1`, localAccountingManager), resolvedComparison);
  assert.equal((await get(`${periodComparisonPath}&change=INVALID`, localAccountingManager, 400)).code,
    'INVALID_ACCOUNTING_CLOSING_COMPARISON_CHANGE');
  assert.equal((await get(`${periodComparisonPath}&blocker=INVALID`, localAccountingManager, 400)).code,
    'INVALID_ACCOUNTING_CLOSING_BLOCKER');
  assert.equal((await get(`${periodComparisonPath}&ledgerModuleCoverage=0`, localAccountingManager, 400)).code,
    'INVALID_ACCOUNTING_CLOSING_LEDGER_COVERAGE');
  const unpostedCoverageQuery = 'period=2027-01&resultCoverage=1';
  const unpostedCoverage = await get(`${companyClosingPath}?${unpostedCoverageQuery}`, localAccountingManager);
  assert.equal(unpostedCoverage.resultCoverageSummary.withoutPosting,
    companyClosingReport.branches.filter(row => row.resultClosingStatus === 'NOT_PARTICIPATING').length);
  assert.equal(unpostedCoverage.branches.find(row => row.branchId === reversedClosingBranch.branchId).unpostedResult, null);
  assert.deepEqual(await get(`${companyClosingPath}/export?${unpostedCoverageQuery}`, localAccountingManager),
    { schemaVersion: 1, ...unpostedCoverage });
  const companyClosingDownload = await app.inject({
    url: `${companyClosingPath}/export?period=2027-01`, headers: { cookie: localAccountingManager },
  });
  assert.equal(companyClosingDownload.statusCode, 200, companyClosingDownload.payload);
  assert.equal(companyClosingDownload.headers['content-disposition'], 'attachment; filename="prontidao-fechamento-2027-01.json"');
  assert.equal(companyClosingDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(companyClosingDownload.json(), { schemaVersion: 1, ...companyClosingReport });
  const blockedCompanyClosingQuery = '?period=2027-01&branchStatus=BLOCKED';
  const blockedCompanyClosing = await get(`${companyClosingPath}${blockedCompanyClosingQuery}`, localAccountingManager);
  assert.deepEqual(blockedCompanyClosing.branches, companyClosingReport.branches.filter(row => row.blockers.length));
  assert.equal(blockedCompanyClosing.ready, companyClosingReport.ready);
  assert.equal(blockedCompanyClosing.filteredCount, blockedCompanyClosing.branches.length);
  assert.equal(blockedCompanyClosing.branchSummary.total, companyClosingReport.branches.length);
  assert.deepEqual(await get(`${companyClosingPath}/export${blockedCompanyClosingQuery}`, localAccountingManager),
    { schemaVersion: 1, ...blockedCompanyClosing });
  const closingCoverageQuery = `${blockedCompanyClosingQuery}&proposalCoverage=1`;
  const closingCoverage = await get(`${companyClosingPath}${closingCoverageQuery}`, localAccountingManager);
  assert.equal(closingCoverage.proposalSummary.total, companyClosingReport.branches.length);
  assert.deepEqual(closingCoverage.branches.map(({ latestProposal, ...row }) => row), blockedCompanyClosing.branches);
  const reversedProposalCoverage = closingCoverage.branches.find(row => row.branchId === reversedClosingBranch.branchId).latestProposal;
  assert.deepEqual([reversedProposalCoverage.id, reversedProposalCoverage.status, reversedProposalCoverage.stage],
    [closingDraftId, 'APPROVED', 'REVERSED']);
  assert.deepEqual(await get(`${companyClosingPath}/export${closingCoverageQuery}`, localAccountingManager),
    { schemaVersion: 1, ...closingCoverage });
  const triageFilters = { blocker: 'RESULT_CLOSING_POSTING_REQUIRED', proposalStage: 'REVERSED' };
  const triageQuery = new URLSearchParams({ period: '2027-01', branchStatus: 'BLOCKED', ...triageFilters });
  const closingTriage = await get(`${companyClosingPath}?${triageQuery}`, localAccountingManager);
  assert.deepEqual(closingTriage.branches.map(row => row.branchId), [reversedClosingBranch.branchId]);
  assert.deepEqual(closingTriage.filters, { branchStatus: 'BLOCKED', ...triageFilters });
  assert.deepEqual(closingTriage.branchSummary, closingCoverage.branchSummary);
  assert.deepEqual(closingTriage.proposalSummary, closingCoverage.proposalSummary);
  assert.deepEqual(await get(`${companyClosingPath}/export?${triageQuery}`, localAccountingManager),
    { schemaVersion: 1, ...closingTriage });
  triageQuery.set('proposalStage', 'POSTED');
  assert.deepEqual((await get(`${companyClosingPath}?${triageQuery}`, localAccountingManager)).branches, []);
  const ledgerCoverageQuery = `${closingCoverageQuery}&ledgerModuleCoverage=1`;
  const ledgerCoverageReport = await get(`${companyClosingPath}${ledgerCoverageQuery}`, localAccountingManager);
  assert.deepEqual(ledgerCoverageReport.filters, { ...closingCoverage.filters, ledgerModuleCoverage: '1' });
  assert.deepEqual(ledgerCoverageReport.ledgerModuleSummary, []);
  assert.ok(ledgerCoverageReport.branches.every(branch => branch.ledgerModuleSummary.length === 0));
  assert.deepEqual(await get(`${companyClosingPath}/export${ledgerCoverageQuery}`, localAccountingManager),
    { schemaVersion: 1, ...ledgerCoverageReport });
  assert.equal((await get(`${companyClosingPath}${closingCoverageQuery}&ledgerModuleCoverage=0`,
    localAccountingManager, 400)).code, 'INVALID_ACCOUNTING_CLOSING_LEDGER_COVERAGE');
  const branchReconciliationPath = `${companyClosingPath}/branches/${reversedClosingBranch.branchId}/reconciliation`;
  await get(`${branchReconciliationPath}?period=2027-01`, controller, 403);
  await get(`${companyClosingPath}/branches/vertice-pr/reconciliation?period=2027-01`, localAccountingManager, 404);
  const branchReconciliation = await get(`${branchReconciliationPath}?period=2027-01`, localAccountingManager);
  assert.equal(branchReconciliation.branchId, reversedClosingBranch.branchId);
  assert.equal(branchReconciliation.nextOffset, null);
  assert.deepEqual(await get(`${branchReconciliationPath}/export?period=2027-01`, localAccountingManager),
    { schemaVersion: 1, ...branchReconciliation });
  const branchFilter = '?period=2027-01&status=MISSING';
  const filteredBranch = await get(`${branchReconciliationPath}${branchFilter}`, localAccountingManager);
  assert.deepEqual(filteredBranch.summary, branchReconciliation.summary);
  assert.equal(filteredBranch.filteredCount, branchReconciliation.summary.missing);
  assert.deepEqual(await get(`${branchReconciliationPath}/export${branchFilter}`, localAccountingManager),
    { schemaVersion: 1, ...filteredBranch });
  const unrelatedDocument = randomUUID();
  const documentFilter = `${branchFilter}&documentId=${unrelatedDocument.toUpperCase()}`;
  const documentReconciliation = await get(`${branchReconciliationPath}${documentFilter}`, localAccountingManager);
  assert.deepEqual(documentReconciliation.summary, branchReconciliation.summary);
  assert.equal(documentReconciliation.filteredCount, 0);
  assert.deepEqual(documentReconciliation.filters, { status: 'MISSING', documentId: unrelatedDocument });
  assert.deepEqual(await get(`${branchReconciliationPath}/export${documentFilter}`, localAccountingManager),
    { schemaVersion: 1, ...documentReconciliation });
  const branchAmountFilter = `${documentFilter}&amountSummary=1`;
  const branchAmounts = await get(`${branchReconciliationPath}${branchAmountFilter}`, localAccountingManager);
  assert.deepEqual(branchAmounts.amountSummary, []);
  assert.deepEqual(branchAmounts.filters, { ...documentReconciliation.filters, amountSummary: '1' });
  assert.deepEqual(await get(`${branchReconciliationPath}/export${branchAmountFilter}`, localAccountingManager),
    { schemaVersion: 1, ...branchAmounts });
  const branchAccountSummaryFilter = `${branchAmountFilter}&accountSummary=1`;
  const branchAccountSummary = await get(`${branchReconciliationPath}${branchAccountSummaryFilter}`, localAccountingManager);
  assert.deepEqual(branchAccountSummary.accountSummary, []);
  assert.equal(branchAccountSummary.filters.accountSummary, '1');
  assert.deepEqual(await get(`${branchReconciliationPath}/export${branchAccountSummaryFilter}`, localAccountingManager),
    { schemaVersion: 1, ...branchAccountSummary });
  assert.equal((await get(`${branchReconciliationPath}${branchFilter}&documentId=invalid`, localAccountingManager, 400)).code,
    'INVALID_LEDGER_DIFFERENCE_DOCUMENT');
  const sourceEntryFilter = `${branchFilter}&${new URLSearchParams({ sourceEntryId: 'ID-LANCAMENTO-INEXISTENTE' })}`;
  const sourceEntryReconciliation = await get(`${branchReconciliationPath}${sourceEntryFilter}`, localAccountingManager);
  assert.deepEqual(sourceEntryReconciliation.summary, branchReconciliation.summary);
  assert.equal(sourceEntryReconciliation.filteredCount, 0);
  assert.deepEqual(sourceEntryReconciliation.filters, { status: 'MISSING', sourceEntryId: 'ID-LANCAMENTO-INEXISTENTE' });
  assert.deepEqual(await get(`${branchReconciliationPath}/export${sourceEntryFilter}`, localAccountingManager),
    { schemaVersion: 1, ...sourceEntryReconciliation });
  const ledgerAccountQuery = `${branchFilter}&account=conta-inexistente&currency=brl`;
  const ledgerAccountReconciliation = await get(`${branchReconciliationPath}${ledgerAccountQuery}`, localAccountingManager);
  assert.deepEqual(ledgerAccountReconciliation.summary, branchReconciliation.summary);
  assert.equal(ledgerAccountReconciliation.filteredCount, 0);
  assert.deepEqual(ledgerAccountReconciliation.filters, { status: 'MISSING', account: 'CONTA-INEXISTENTE', currency: 'BRL' });
  assert.deepEqual(await get(`${branchReconciliationPath}/export${ledgerAccountQuery}`, localAccountingManager),
    { schemaVersion: 1, ...ledgerAccountReconciliation });
  const moduleQuery = `${branchFilter}&module=INEXISTENTE`;
  const moduleReconciliation = await get(`${branchReconciliationPath}${moduleQuery}`, localAccountingManager);
  assert.deepEqual(moduleReconciliation.summary, branchReconciliation.summary);
  assert.deepEqual(moduleReconciliation.filters, { status: 'MISSING', module: 'inexistente' });
  assert.deepEqual(moduleReconciliation.moduleSummary, []);
  assert.equal(moduleReconciliation.filteredCount, 0);
  assert.deepEqual(await get(`${branchReconciliationPath}/export${moduleQuery}`, localAccountingManager),
    { schemaVersion: 1, ...moduleReconciliation });
  const mismatchFieldQuery = '?period=2027-01&mismatchField=lines';
  const mismatchFieldReport = await get(`${branchReconciliationPath}${mismatchFieldQuery}`, localAccountingManager);
  assert.deepEqual(mismatchFieldReport.summary, branchReconciliation.summary);
  assert.equal(mismatchFieldReport.filters.mismatchField, 'lines');
  assert.ok(mismatchFieldReport.differences.every(row => row.status === 'MISMATCH' && row.fields.includes('lines')));
  assert.deepEqual(await get(`${branchReconciliationPath}/export${mismatchFieldQuery}`, localAccountingManager), {
    schemaVersion: 1, ...mismatchFieldReport,
  });
  const fieldSummaryQuery = `${mismatchFieldQuery}&fieldSummary=1`;
  const fieldSummaryReport = await get(`${branchReconciliationPath}${fieldSummaryQuery}`, localAccountingManager);
  assert.deepEqual(fieldSummaryReport.summary, branchReconciliation.summary);
  assert.deepEqual(fieldSummaryReport.differences, mismatchFieldReport.differences);
  assert.deepEqual(fieldSummaryReport.filters, { mismatchField: 'lines', fieldSummary: '1' });
  assert.ok(Array.isArray(fieldSummaryReport.fieldSummary));
  assert.deepEqual(await get(`${branchReconciliationPath}/export${fieldSummaryQuery}`, localAccountingManager), {
    schemaVersion: 1, ...fieldSummaryReport,
  });
  assert.equal((await get(`${branchReconciliationPath}?period=2027-01&fieldSummary=0`, localAccountingManager, 400)).code,
    'INVALID_LEDGER_DIFFERENCE_FIELD_SUMMARY');
  const blockedResultClosing = await post(localAccountingManager, '/api/accounting/periods/2027-01/actions/close', {
    reason: 'Tentativa de fechar após estorno de resultado',
  });
  assert.equal(blockedResultClosing.statusCode, 409, blockedResultClosing.payload);
  assert.equal(blockedResultClosing.json().code, 'ACCOUNTING_RESULT_CLOSING_REQUIRED');
  assert.equal((await get('/api/accounting/periods', controller)).periods.find(row => row.period === '2027-01').status, 'OPEN');
  const reversedMovementReview = await get(laterMovementsPath, controller);
  assert.equal(reversedMovementReview.status, 'REVERSED');
  assert.equal(reversedMovementReview.ledgerBoundaryId, postedMovementReview.ledgerBoundaryId);
  assert.equal(reversedMovementReview.summary.entryCount, '0');
  const reversedTrialBalance = await get('/api/accounting/trial-balance?period=2027-01', controller);
  assert.deepEqual(reversedTrialBalance.balances.map(({ account, currency, closingMinor }) => ({ account, currency, closingMinor })),
    january.balances.map(({ account, currency, closingMinor }) => ({ account, currency, closingMinor })));
  assert.equal((await get('/api/accounting/reconciliation?period=2027-01', controller)).balanced, true);
  const february = await get('/api/accounting/trial-balance?period=2027-02', controller);
  const februaryInventory = february.balances.find(row => row.account === 'INVENTORY' && row.currency === 'BRL');
  assert.equal(februaryInventory.openingAdjustmentMinor, '0');
  assert.equal(februaryInventory.previousMinor, januaryInventory.closingMinor);
  const balanceComparisonPath = '/api/accounting/trial-balance/comparison?from=2027-01&to=2027-02';
  await get(balanceComparisonPath, warehouse, 403);
  await get('/api/accounting/trial-balance/comparison?from=2027-02&to=2027-01', controller, 400);
  const balanceComparison = await get(balanceComparisonPath, controller);
  const inventoryComparison = balanceComparison.balances.find(row => row.account === 'INVENTORY' && row.currency === 'BRL');
  assert.equal(inventoryComparison.fromClosingMinor, januaryInventory.closingMinor);
  assert.equal(inventoryComparison.toClosingMinor, februaryInventory.closingMinor);
  assert.equal(inventoryComparison.changeMinor, (BigInt(februaryInventory.closingMinor) - BigInt(januaryInventory.closingMinor)).toString());
  const comparisonExportPath = '/api/accounting/trial-balance/comparison/export?from=2027-01&to=2027-02';
  await get(comparisonExportPath, warehouse, 403);
  await get('/api/accounting/trial-balance/comparison/export?from=2027-02&to=2027-01', controller, 400);
  const balanceComparisonDownload = await app.inject({ url: comparisonExportPath, headers: { cookie: controller } });
  assert.equal(balanceComparisonDownload.statusCode, 200, balanceComparisonDownload.payload);
  assert.equal(balanceComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-balancetes.json"');
  assert.equal(balanceComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(balanceComparisonDownload.json(), { schemaVersion: 1, ...balanceComparison });
  const correctionPath = '/api/accounting/corrections';
  const { sources: correctionSources } = await get(`${correctionPath}/sources`, controller);
  const correctionSource = correctionSources.find(source => source.reference === 'ABERTURA-PILOTO');
  const correctionSourceQuery = new URLSearchParams({ entryId: correctionSource.entryId, period: correctionSource.period, reference: 'abertura-piloto' });
  assert.deepEqual(await get(`${correctionPath}/sources?${correctionSourceQuery}`, controller),
    { sources: [correctionSource], truncated: false });
  await get(`${correctionPath}/sources?${correctionSourceQuery}`, requester, 403);
  assert.ok(correctionSource);
  const correctionDraft = await post(controller, correctionPath, {
    entryId: correctionSource.entryId, period: '2027-03', reason: 'Correção integral da abertura no piloto',
  });
  assert.equal(correctionDraft.statusCode, 201, correctionDraft.payload);
  const correctionReview = await post(localAccountingManager, `${correctionPath}/${correctionDraft.json().correction.id}/review`, {
    decision: 'approve', reason: 'Conferência independente do estorno',
  });
  assert.equal(correctionReview.statusCode, 200, correctionReview.payload);
  assert.equal(correctionReview.json().correction.status, 'APPROVED');
  const correctionRegistry = await get(correctionPath, controller);
  await get(`${correctionPath}/export`, warehouse, 403);
  const correctionDownload = await app.inject({ url: `${correctionPath}/export`, headers: { cookie: controller } });
  assert.equal(correctionDownload.statusCode, 200, correctionDownload.payload);
  assert.equal(correctionDownload.headers['content-disposition'], 'attachment; filename="retificacoes-contabeis.json"');
  assert.equal(correctionDownload.headers['cache-control'], 'private, no-store');
  assert.ok(correctionRegistry.corrections.some(row => row.id === correctionReview.json().correction.id));
  assert.deepEqual(correctionDownload.json(), { schemaVersion: 1, ...correctionRegistry });
  const approvedCorrections = await get(`${correctionPath}?status=APPROVED`, controller);
  assert.ok(approvedCorrections.corrections.some(row => row.id === correctionReview.json().correction.id));
  assert.ok(approvedCorrections.corrections.every(row => row.status === 'APPROVED'));
  assert.deepEqual(await get(`${correctionPath}/export?status=APPROVED`, controller),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedCorrections });
  assert.equal((await get(`${correctionPath}?status=INVALID`, controller, 400)).code, 'INVALID_ACCOUNTING_CORRECTION_STATUS');
  await get(`${correctionPath}/export?status=APPROVED`, warehouse, 403);
  const correctionLedger = await get('/api/accounting/ledger?period=2027-03', controller);
  assert.equal(correctionLedger.entries.find(entry => entry.module === 'correction').lines.find(line => line.account === 'INVENTORY').creditMinor, '2000');
  assert.equal((await get('/api/accounting/reconciliation?period=2027-03', controller)).balanced, true);
  const reversalId = correctionReview.json().correction.id;
  const reconciledOpeningReversal = await get(openingReconciliationPath, localAccountingManager);
  assert.equal(reconciledOpeningReversal.status, 'MATCHED');
  assert.equal(reconciledOpeningReversal.reversal.id, reversalId);
  assert.equal(reconciledOpeningReversal.reversalReconciliation.status, 'MATCHED');
  assert.equal(reconciledOpeningReversal.reversalReconciliation.approvalMatchesOriginal, true);
  assert.deepEqual(await get(`${openingReconciliationPath}?download=1`, controller), reconciledOpeningReversal);
  const openingReversalCoveragePath = `${accountingOpeningCoveragePath}&reversals=1`;
  const openingReversalCoverage = await get(openingReversalCoveragePath, localAccountingManager);
  assert.deepEqual(openingReversalCoverage.reversalGroups, [
    { period: '2027-01', currency: 'BRL', total: '1', matched: '1', divergent: '0', missingEntry: '0' },
  ]);
  assert.deepEqual(openingReversalCoverage.reversalIssues, []);
  assert.deepEqual(await get(`${openingReversalCoveragePath}&download=1`, controller), openingReversalCoverage);
  const correctedSourcesPath = `${accountingOpeningUrl}/corrected-sources`;
  assert.ok((await get(correctedSourcesPath, controller)).sources.some(source => source.id === reversalId));
  const correctedOpeningDraft = await post(controller, accountingOpeningUrl, {
    reference: 'ABERTURA-CORRIGIDA', correctionId: reversalId, period: '2027-04', currency: 'BRL', lines: [
      { account: 'INVENTORY', debitMinor: 1500, creditMinor: 0 },
      { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: 1500 },
    ],
  });
  assert.equal(correctedOpeningDraft.statusCode, 201, correctedOpeningDraft.payload);
  const correctedBatch = correctedOpeningDraft.json().batch;
  assert.equal(correctedBatch.correctionId, reversalId);
  const reappliedOpening = await post(localAccountingManager, `${accountingOpeningUrl}/${correctedBatch.id}/actions/apply`, {
    reason: 'Abertura corrigida conferida pelo aprovador',
  });
  assert.equal(reappliedOpening.statusCode, 200, reappliedOpening.payload);
  assert.equal(reappliedOpening.json().batch.status, 'APPLIED');
  const correctedOpeningQuery = '?origin=CORRECTED&account=inventory&status=APPLIED&limit=1';
  const correctedOpeningPage = await get(`${accountingOpeningUrl}${correctedOpeningQuery}`, controller);
  assert.equal(correctedOpeningPage.total, '1');
  assert.deepEqual(correctedOpeningPage.batches, [reappliedOpening.json().batch]);
  assert.deepEqual(await get(`${accountingOpeningUrl}/export${correctedOpeningQuery}`, controller), {
    schemaVersion: 1, filters: { q: '', origin: 'CORRECTED', account: 'INVENTORY', status: 'APPLIED', limit: 1 },
    ...correctedOpeningPage,
  });
  const correctionFilters = { status: 'APPROVED', period: '2027-03', entryId: correctionSource.entryId };
  const correctionQuery = new URLSearchParams(correctionFilters);
  const selectedCorrections = await get(`${correctionPath}?${correctionQuery}`, controller);
  assert.deepEqual(selectedCorrections.corrections.map(row => row.id), [reversalId]);
  assert.deepEqual(await get(`${correctionPath}/export?${correctionQuery}`, controller), {
    schemaVersion: 1, filters: correctionFilters, ...selectedCorrections,
  });
  correctionQuery.set('limit', '1');
  correctionQuery.set('cursor', reversalId);
  const terminalCorrectionPage = await get(`${correctionPath}?${correctionQuery}`, controller);
  assert.deepEqual(terminalCorrectionPage, { corrections: [], truncated: false, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${correctionPath}/export?${correctionQuery}`, controller), {
    schemaVersion: 1, filters: { ...correctionFilters, cursor: reversalId, limit: 1 }, ...terminalCorrectionPage,
  });
  const correctionDossier = await get(`${correctionPath}/${reversalId}/export`, controller);
  assert.deepEqual(correctionDossier, { schemaVersion: 1, correction: selectedCorrections.corrections[0],
    replacements: [{ id: correctedBatch.id, reference: correctedBatch.reference, period: correctedBatch.period, status: 'APPLIED' }],
    replacementsTruncated: false,
  });
  await get(`${correctionPath}/${reversalId}/export`, warehouse, 403);
  assert.ok(!(await get(correctedSourcesPath, controller)).sources.some(source => source.id === reversalId));
  assert.equal((await get('/api/accounting/reconciliation?period=2027-04', controller)).balanced, true);

  const proposalsUrl = '/api/planning/proposals';
  const scenario = { reference: 'REPOSICAO-01', reason: 'Cobrir demanda piloto', asOf: '2026-12-20',
    demands: [{ sku: 'KIT', quantity: 120, dueDate: '2026-12-25' }] };
  const proposalKey = randomUUID();
  const proposalReplays = await Promise.all([
    post(planner, proposalsUrl, scenario, proposalKey), post(planner, proposalsUrl, scenario, proposalKey),
  ]);
  for (const response of proposalReplays) assert.equal(response.statusCode, 201, response.payload);
  const proposal = proposalReplays[0].json().proposal;
  assert.deepEqual(proposalReplays[1].json().proposal, proposal);
  assert.equal(proposal.plan.policyVersions.find(row => row.sku === 'CAIXA').version, 1);
  const proposalReview = await post(productionManager, proposalsUrl + '/' + proposal.id + '/review',
    { decision: 'approve', reason: 'Sugestões conferidas na filial' });
  assert.equal(proposalReview.statusCode, 200, proposalReview.payload);
  assert.equal(proposalReview.json().proposal.status, 'APPROVED');
  const approvedReplenishment = await get(`${proposalsUrl}?status=APPROVED`, planner);
  assert.ok(approvedReplenishment.proposals.some(row => row.id === proposal.id));
  assert.ok(approvedReplenishment.proposals.every(row => row.status === 'APPROVED'));
  assert.ok(!(await get(`${proposalsUrl}?status=PENDING`, planner)).proposals.some(row => row.id === proposal.id));
  assert.equal((await get(`${proposalsUrl}?status=INVALID`, planner, 400)).code, 'INVALID_REPLENISHMENT_STATUS');
  await get(`${proposalsUrl}?status=APPROVED`, requester, 403);
  const replenishmentRegistryPath = `${proposalsUrl}/export?status=APPROVED`;
  await get(replenishmentRegistryPath, requester, 403);
  const replenishmentRegistryFile = await app.inject({ url: replenishmentRegistryPath, headers: { cookie: planner } });
  assert.equal(replenishmentRegistryFile.statusCode, 200, replenishmentRegistryFile.payload);
  assert.equal(replenishmentRegistryFile.headers['content-disposition'], 'attachment; filename="propostas-reposicao.json"');
  assert.equal(replenishmentRegistryFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(replenishmentRegistryFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedReplenishment });
  const reviewedProposalDay = proposalReview.json().proposal.reviewedAt.slice(0, 10);
  const reviewedProposalQuery = `?status=APPROVED&reviewedFrom=${reviewedProposalDay}&reviewedTo=${reviewedProposalDay}`;
  const reviewedProposals = await get(`${proposalsUrl}${reviewedProposalQuery}`, planner);
  assert.ok(reviewedProposals.proposals.some(row => row.id === proposal.id));
  assert.ok(reviewedProposals.proposals.every(row => row.reviewedAt.startsWith(reviewedProposalDay)));
  assert.deepEqual(await get(`${proposalsUrl}/export${reviewedProposalQuery}`, planner), {
    schemaVersion: 1, filters: { status: 'APPROVED', reviewedFrom: reviewedProposalDay, reviewedTo: reviewedProposalDay },
    ...reviewedProposals,
  });
  assert.equal((await get(`${proposalsUrl}?reviewedFrom=2026-02-30`, planner, 400)).code, 'INVALID_REPLENISHMENT_REVIEW_RANGE');
  const buildLine = proposal.plan.suggestions.findIndex(row => row.action === 'MANUFACTURE' && row.sku === 'KIT') + 1;
  assert.ok(buildLine > 0);
  const conversionUrl = proposalsUrl + '/' + proposal.id + '/production-orders';
  const conversionInput = { lineNumber: buildLine, reason: 'Preparar ordem da proposta aprovada' };
  const stocksBeforeConversion = await get('/api/stock', warehouse);
  const conversionPreviewUrl = `${conversionUrl}/preview`;
  assert.equal((await post(requester, conversionPreviewUrl, conversionInput)).statusCode, 403);
  const conversionPreview = await post(planner, conversionPreviewUrl, conversionInput);
  assert.equal(conversionPreview.statusCode, 200, conversionPreview.payload);
  assert.equal(conversionPreview.headers['cache-control'], 'private, no-store');
  assert.equal(conversionPreview.json().ready, true);
  const previewStock = conversionPreview.json().stock;
  assert.equal(conversionPreview.json().branchId, 'horizonte-sp');
  assert.match(conversionPreview.json().checkedAt, /Z$/);
  assert.equal(previewStock.branchId, 'horizonte-sp');
  assert.equal(previewStock.scope, 'BRANCH_AGGREGATE');
  const expectedPreviewComponents = conversionPreview.json().draft.components.map(({ sku, quantity }) => {
    const position = stocksBeforeConversion.positions.find(item => item.sku === sku);
    const { onHand, reserved } = position ?? { onHand: 0, reserved: 0 };
    const component = materialStructure.components.find(row => row.sku === sku);
    return { sku, unit: 'UN', quantityPerUnit: String(component.quantity), positionRecorded: Boolean(position), onHand: String(onHand), reserved: String(reserved),
      unreserved: String(onHand - reserved), shortfall: String(Math.max(0, quantity - onHand + reserved)) };
  });
  assert.deepEqual(previewStock.components, expectedPreviewComponents);
  assert.deepEqual(previewStock.summary, {
    covered: expectedPreviewComponents.filter(row => row.shortfall === '0').length,
    shortWithPosition: expectedPreviewComponents.filter(row => row.positionRecorded && row.shortfall !== '0').length,
    withoutPosition: expectedPreviewComponents.filter(row => !row.positionRecorded).length,
  });
  assert.deepEqual((await get(`${proposalsUrl}?status=APPROVED`, planner)).proposals.find(row => row.id === proposal.id).productionConversions, []);
  assert.deepEqual(await get('/api/stock', warehouse), stocksBeforeConversion);
  const convertedProposal = await post(planner, conversionUrl, conversionInput);
  assert.equal(convertedProposal.statusCode, 201, convertedProposal.payload);
  const { order: convertedOrder, conversion: orderConversion } = convertedProposal.json();
  assert.equal(convertedOrder.status, 'DRAFT');
  assert.equal(convertedOrder.quantity, proposal.plan.suggestions[buildLine - 1].quantity);
  assert.equal(conversionPreview.json().draft.quantity, convertedOrder.quantity);
  assert.equal(conversionPreview.json().draft.sku, convertedOrder.sku);
  assert.equal(orderConversion.productionOrderId, convertedOrder.id);
  const blockedConversionPreview = await post(planner, conversionPreviewUrl, conversionInput);
  assert.equal(blockedConversionPreview.statusCode, 200, blockedConversionPreview.payload);
  assert.equal(blockedConversionPreview.json().blocker.code, 'REPLENISHMENT_ALREADY_CONVERTED');
  assert.equal((await post(planner, conversionUrl, conversionInput)).statusCode, 409);
  assert.deepEqual(await get('/api/stock', warehouse), stocksBeforeConversion);
  const approvedPurchases = await get(proposalsUrl + '/purchases', requester);
  const purchaseSuggestion = approvedPurchases.proposals.find(row => row.id === proposal.id).lines.find(line => line.sku === 'CAIXA');
  assert.ok(purchaseSuggestion);
  const supplierOptions = await get('/api/catalog/suppliers?search=Fornecedor', requester);
  assert.ok(supplierOptions.suppliers.some(supplier => supplier.id === partner.id));
  const purchaseConversionUrl = proposalsUrl + '/' + proposal.id + '/purchases';
  const purchaseConversion = { lineNumber: purchaseSuggestion.lineNumber, supplierId: partner.id,
    unitPriceMinor: 1200, reason: 'Abrir requisição da necessidade aprovada' };
  assert.equal((await post(warehouse, `${purchaseConversionUrl}/preview`, purchaseConversion)).statusCode, 403);
  const purchasePreview = await post(requester, `${purchaseConversionUrl}/preview`, purchaseConversion);
  assert.equal(purchasePreview.statusCode, 200, purchasePreview.payload);
  assert.equal(purchasePreview.json().ready, true);
  assert.equal(purchasePreview.json().draft.supplierId, partner.id);
  assert.equal(String(purchasePreview.json().draft.totalMinor), String(1200n * BigInt(purchaseSuggestion.quantity)));
  const registryAfterPreview = await get(`${proposalsUrl}/purchases`, requester);
  assert.ok(!registryAfterPreview.proposals.find(row => row.id === proposal.id).purchaseConversions
    .some(row => row.lineNumber === purchaseSuggestion.lineNumber));
  const purchaseConversionKey = randomUUID();
  const convertedPurchase = await post(requester, purchaseConversionUrl, purchaseConversion, purchaseConversionKey);
  assert.equal(convertedPurchase.statusCode, 201, convertedPurchase.payload);
  const draftPurchase = convertedPurchase.json().purchase;
  assert.equal(draftPurchase.status, 'DRAFT');
  assert.equal(draftPurchase.items[0].quantity, purchaseSuggestion.quantity);
  const replenishmentPurchaseRegistry = await get(`${proposalsUrl}/purchases`, requester);
  assert.ok(replenishmentPurchaseRegistry.proposals.find(row => row.id === proposal.id).purchaseConversions
    .some(row => row.lineNumber === purchaseSuggestion.lineNumber && row.purchaseId === draftPurchase.id));
  const replenishmentPurchaseExportPath = `${proposalsUrl}/purchases/export`;
  await get(replenishmentPurchaseExportPath, planner, 403);
  const replenishmentPurchaseDownload = await app.inject({ url: replenishmentPurchaseExportPath, headers: { cookie: requester } });
  assert.equal(replenishmentPurchaseDownload.statusCode, 200, replenishmentPurchaseDownload.payload);
  assert.equal(replenishmentPurchaseDownload.headers['content-disposition'], 'attachment; filename="sugestoes-compra-reposicao.json"');
  assert.equal(replenishmentPurchaseDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(replenishmentPurchaseDownload.json(), { schemaVersion: 1, ...replenishmentPurchaseRegistry });
  const purchaseSuggestionFilters = { sku: purchaseSuggestion.sku, conversionStatus: 'CONVERTED' };
  const convertedSuggestionQuery = new URLSearchParams(purchaseSuggestionFilters);
  const filteredReplenishment = await get(`${proposalsUrl}/purchases?${convertedSuggestionQuery}`, requester);
  assert.deepEqual(filteredReplenishment.filters, purchaseSuggestionFilters);
  assert.ok(filteredReplenishment.proposals.find(row => row.id === proposal.id).purchaseConversions.some(row => row.purchaseId === draftPurchase.id));
  assert.ok(filteredReplenishment.proposals.every(row => row.lines.every(line => line.sku === purchaseSuggestion.sku)));
  assert.deepEqual(await get(`${replenishmentPurchaseExportPath}?${convertedSuggestionQuery}`, requester),
    { schemaVersion: 1, ...filteredReplenishment });
  assert.equal((await post(requester, purchaseConversionUrl, purchaseConversion, purchaseConversionKey)).json().purchase.id, draftPurchase.id);
  assert.equal((await post(requester, purchaseConversionUrl, purchaseConversion)).statusCode, 409);
  assert.deepEqual(await get('/api/stock', warehouse), stocksBeforeConversion);

  const plansUrl = '/api/maintenance/plans';
  const createdPlan = await post(maintenancePlanner, plansUrl, {
    assetCode: 'MONT-01', summary: 'Inspeção preventiva de teste', firstDueOn: '2025-12-01', intervalDays: 15,
  });
  assert.equal(createdPlan.statusCode, 201, createdPlan.payload);
  const maintenancePlan = createdPlan.json().plan;
  const preventivePlanRegistry = await get(plansUrl, technician);
  assert.ok(preventivePlanRegistry.plans.some(row => row.id === maintenancePlan.id));
  const preventivePlanExportPath = `${plansUrl}/export`;
  await get(preventivePlanExportPath, warehouse, 403);
  const preventivePlanDownload = await app.inject({ url: preventivePlanExportPath, headers: { cookie: technician } });
  assert.equal(preventivePlanDownload.statusCode, 200, preventivePlanDownload.payload);
  assert.equal(preventivePlanDownload.headers['content-disposition'], 'attachment; filename="planos-preventivos.json"');
  assert.equal(preventivePlanDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(preventivePlanDownload.json(), { schemaVersion: 1, filters: { cursor: null }, ...preventivePlanRegistry });
  const activePreventivePlans = await get(`${plansUrl}?status=ACTIVE`, technician);
  assert.ok(activePreventivePlans.plans.some(row => row.id === maintenancePlan.id));
  assert.ok(activePreventivePlans.plans.every(row => row.status === 'ACTIVE'));
  assert.ok(!(await get(`${plansUrl}?status=PAUSED`, technician)).plans.some(row => row.id === maintenancePlan.id));
  assert.deepEqual(await get(`${preventivePlanExportPath}?status=ACTIVE`, technician),
    { schemaVersion: 1, filters: { cursor: null, status: 'ACTIVE' }, ...activePreventivePlans });
  const preventivePlanFilters = { status: 'ACTIVE', assetCode: 'MONT-01', dueFrom: '2025-12-01', dueTo: '2025-12-01' };
  const preventivePlanQuery = new URLSearchParams(preventivePlanFilters);
  const selectedPreventivePlans = await get(`${plansUrl}?${preventivePlanQuery}`, technician);
  assert.deepEqual(selectedPreventivePlans.plans.map(row => row.id), [maintenancePlan.id]);
  assert.deepEqual(await get(`${preventivePlanExportPath}?${preventivePlanQuery}`, technician), {
    schemaVersion: 1, filters: { cursor: null, ...preventivePlanFilters }, ...selectedPreventivePlans,
  });
  assert.equal((await get(`${plansUrl}?status=INVALID`, technician, 400)).code, 'INVALID_MAINTENANCE_PLAN_STATUS');
  const coveragePath = `${plansUrl}/coverage?status=ACTIVE_PLAN`;
  await get(coveragePath, warehouse, 403);
  const planCoverage = await get(coveragePath, technician);
  const assetCoverage = planCoverage.assets.find(row => row.assetCode === 'MONT-01');
  assert.equal(assetCoverage.status, 'ACTIVE_PLAN');
  assert.equal(assetCoverage.nextDueOn, '2025-12-01');
  assert.equal(assetCoverage.activePlans, '1');
  const coverageExportPath = `${plansUrl}/coverage/export?status=ACTIVE_PLAN`;
  await get(coverageExportPath, warehouse, 403);
  const coverageDownload = await app.inject({ url: coverageExportPath, headers: { cookie: technician } });
  assert.equal(coverageDownload.statusCode, 200, coverageDownload.payload);
  assert.equal(coverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-planos-manutencao.json"');
  assert.equal(coverageDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(coverageDownload.json(), { schemaVersion: 1, ...planCoverage, filters: { status: 'ACTIVE_PLAN', limit: 100 } });
  const duePlanCoverage = await get(`${coveragePath}&dueOnly=1`, technician);
  assert.ok(duePlanCoverage.assets.some(row => row.assetCode === 'MONT-01'));
  assert.ok(duePlanCoverage.assets.every(row => row.hasDueActivePlan));
  assert.deepEqual(await get(`${coverageExportPath}&dueOnly=1`, technician),
    { schemaVersion: 1, ...duePlanCoverage, filters: { status: 'ACTIVE_PLAN', limit: 100, dueOnly: '1' } });
  const generateUrl = plansUrl + '/' + maintenancePlan.id + '/actions/generate';
  const generated = await post(maintenancePlanner, generateUrl, { version: maintenancePlan.version, reason: 'Ocorrência conferida' });
  assert.equal(generated.statusCode, 200, generated.payload);
  assert.equal(generated.json().plan.nextDueOn, '2025-12-16');
  assert.equal(generated.json().workOrder.type, 'preventive');
  const planDetail = await get(plansUrl + '/' + maintenancePlan.id, technician);
  const planDossierPath = `${plansUrl}/${maintenancePlan.id}/export`;
  const planDossierFile = await app.inject({ url: planDossierPath, headers: { cookie: technician } });
  assert.equal(planDossierFile.statusCode, 200, planDossierFile.payload);
  assert.equal(planDossierFile.headers['content-disposition'], 'attachment; filename="dossie-plano-preventivo.json"');
  assert.equal(planDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(planDossierFile.json(), { schemaVersion: 1, ...planDetail });
  await get(planDossierPath, warehouse, 403);
  assert.ok(planDetail.plan.history.some(event => event.action === 'generate' && event.orderId === generated.json().workOrder.id));
  await get(`${plansUrl}/deadlines`, warehouse, 403);
  const maintenanceQueue = await get(`${plansUrl}/deadlines?days=15`, technician);
  assert.equal(maintenanceQueue.days, 15);
  assert.ok(maintenanceQueue.deadlines.some(row => row.planId === maintenancePlan.id && row.orderId === generated.json().workOrder.id
    && row.dueOn === '2025-12-01' && row.deadlineStatus === 'OVERDUE'));
  assert.ok(maintenanceQueue.deadlines.some(row => row.planId === maintenancePlan.id && row.orderId === null && row.dueOn === '2025-12-16'));
  assert.ok(BigInt(maintenanceQueue.totals.toGenerateThrough) >= BigInt(maintenanceQueue.totals.dueToGenerate));
  assert.ok(BigInt(maintenanceQueue.totals.rows) >= BigInt(maintenanceQueue.deadlines.length));
  const maintenancePageQuery = `days=15&assetCode=${encodeURIComponent(maintenancePlan.assetCode)}&limit=1`;
  const maintenanceFirstPage = await get(`${plansUrl}/deadlines?${maintenancePageQuery}`, technician);
  assert.ok(maintenanceFirstPage.nextCursor);
  const maintenanceContinuation = `${maintenancePageQuery}&cursor=${encodeURIComponent(maintenanceFirstPage.nextCursor)}`;
  const maintenanceSecondPage = await get(`${plansUrl}/deadlines?${maintenanceContinuation}`, technician);
  assert.deepEqual(maintenanceSecondPage.totals, maintenanceFirstPage.totals);
  assert.notDeepEqual(maintenanceSecondPage.deadlines, maintenanceFirstPage.deadlines);
  assert.deepEqual(await get(`${plansUrl}/deadlines/export?${maintenanceContinuation}`, technician), {
    schemaVersion: 1, ...maintenanceSecondPage,
    filters: { assetCode: maintenancePlan.assetCode, limit: 1, cursor: maintenanceFirstPage.nextCursor },
  });
  const maintenanceDeadlinesExportPath = `${plansUrl}/deadlines/export?days=15`;
  await get(maintenanceDeadlinesExportPath, warehouse, 403);
  const maintenanceDeadlinesDownload = await app.inject({ url: maintenanceDeadlinesExportPath, headers: { cookie: technician } });
  assert.equal(maintenanceDeadlinesDownload.statusCode, 200, maintenanceDeadlinesDownload.payload);
  assert.equal(maintenanceDeadlinesDownload.headers['content-disposition'], 'attachment; filename="prazos-manutencao-preventiva.json"');
  assert.equal(maintenanceDeadlinesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(maintenanceDeadlinesDownload.json(), { schemaVersion: 1, ...maintenanceQueue });
  const maintenanceDeadlineFilters = { assetCode: maintenancePlan.assetCode, deadlineStatus: 'OVERDUE', orderStatus: 'REQUESTED' };
  const maintenanceFilteredQuery = new URLSearchParams({ days: '15', ...maintenanceDeadlineFilters });
  const maintenanceFilteredQueue = await get(`${plansUrl}/deadlines?${maintenanceFilteredQuery}`, technician);
  assert.deepEqual(maintenanceFilteredQueue.deadlines.map(row => row.orderId), [generated.json().workOrder.id]);
  assert.deepEqual(await get(`${plansUrl}/deadlines/export?${maintenanceFilteredQuery}`, technician), {
    schemaVersion: 1, ...maintenanceFilteredQueue, filters: maintenanceDeadlineFilters,
  });
  const maintenanceDelayDays = -maintenanceFilteredQueue.deadlines[0].daysUntilDue;
  const maintenanceDelayQuery = `${maintenanceFilteredQuery}&minOverdueDays=${maintenanceDelayDays}`;
  const maintenanceDelayed = await get(`${plansUrl}/deadlines?${maintenanceDelayQuery}`, technician);
  assert.deepEqual(maintenanceDelayed, maintenanceFilteredQueue);
  assert.deepEqual(await get(`${plansUrl}/deadlines/export?${maintenanceDelayQuery}`, technician), {
    schemaVersion: 1, ...maintenanceDelayed, filters: { ...maintenanceDeadlineFilters, minOverdueDays: maintenanceDelayDays },
  });
  assert.equal((await get(`${plansUrl}/deadlines?${maintenanceFilteredQuery}&minOverdueDays=${maintenanceDelayDays + 1}`, technician)).totals.rows, '0');
  assert.equal((await get(`${plansUrl}/deadlines?minOverdueDays=0`, technician, 400)).code, 'INVALID_MAINTENANCE_DEADLINE_OVERDUE_DAYS');

  const worklistUrl = '/api/bank/reconciliation-worklist?asOf=2026-12-21&direction=DEBIT&currency=BRL';
  const worklist = await get(worklistUrl, controller);
  assert.ok(worklist.lines.some(line => line.statementEntryId === wrongEntry.id && line.ageDays === 1));
  assert.ok(!worklist.lines.some(line => line.statementEntryId === correctEntry.id));
  assert.ok(worklist.summary.some(row => row.source === 'STATEMENT' && row.amountMinor === '2001'));
  const amountWorklistQuery = '&source=STATEMENT&minAmountMinor=2001&maxAmountMinor=2001';
  const amountWorklist = await get(`${worklistUrl}${amountWorklistQuery}`, controller);
  assert.ok(amountWorklist.lines.some(row => row.statementEntryId === wrongEntry.id));
  assert.ok(amountWorklist.lines.every(row => row.amountMinor === '2001'));
  const amountWorklistFile = await get(`${worklistUrl.replace('/reconciliation-worklist?', '/reconciliation-worklist/export?')}${amountWorklistQuery}`, controller);
  assert.deepEqual(amountWorklistFile.lines, amountWorklist.lines);
  assert.equal(amountWorklistFile.filters.minAmountMinor, '2001');
  assert.ok(worklist.agingBuckets.some(row => row.source === 'STATEMENT' && row.direction === 'DEBIT' && row.currency === 'BRL'
    && row.bucket === 'DAYS_0_7' && row.amountMinor === '2001' && row.count === '1'));
  await get(worklistUrl, planner, 403);
  const youngWorklist = await get(`${worklistUrl}&ageBucket=DAYS_0_7`, controller);
  assert.ok(youngWorklist.lines.some(line => line.statementEntryId === wrongEntry.id));
  assert.ok(youngWorklist.lines.every(line => line.ageDays <= 7));
  const oldWorklist = await get(`${worklistUrl}&ageBucket=DAYS_61_PLUS`, controller);
  assert.ok(!oldWorklist.lines.some(line => line.statementEntryId === wrongEntry.id));
  assert.deepEqual(oldWorklist.agingBuckets, worklist.agingBuckets);
  await get(`${worklistUrl}&ageBucket=UNKNOWN`, controller, 400);
  const statementOnly = await get(`${worklistUrl}&source=STATEMENT&ageBucket=DAYS_0_7`, controller);
  assert.ok(statementOnly.lines.some(line => line.statementEntryId === wrongEntry.id));
  assert.ok(statementOnly.lines.every(line => line.source === 'STATEMENT' && line.ageDays <= 7));
  assert.deepEqual(statementOnly.agingBuckets, worklist.agingBuckets.filter(row => row.source === 'STATEMENT'));
  await get(`${worklistUrl}&source=UNKNOWN`, controller, 400);
  const byBankAccount = await get(`${worklistUrl}&accountCode=TES-01&ageBucket=DAYS_0_7`, controller);
  assert.ok(byBankAccount.lines.some(line => line.statementEntryId === wrongEntry.id));
  assert.ok(byBankAccount.lines.every(line => line.source === 'STATEMENT' && line.accountCode === 'TES-01'));
  const incompatibleBankAccount = await get(`${worklistUrl}&accountCode=TES-01&source=SUPPLIER_PAYMENT`, controller);
  assert.deepEqual([incompatibleBankAccount.lines, incompatibleBankAccount.summary, incompatibleBankAccount.agingBuckets], [[], [], []]);
  const bankExportPath = worklistUrl.replace('/reconciliation-worklist?', '/reconciliation-worklist/export?')
    + '&accountCode=TES-01&ageBucket=DAYS_0_7';
  await get(bankExportPath, planner, 403);
  const bankWorklistDownload = await app.inject({ url: bankExportPath, headers: { cookie: controller } });
  assert.equal(bankWorklistDownload.statusCode, 200, bankWorklistDownload.payload);
  assert.equal(bankWorklistDownload.headers['content-disposition'], 'attachment; filename="fila-conciliacao-bancaria.json"');
  assert.equal(bankWorklistDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(bankWorklistDownload.json(), { schemaVersion: 1, ...byBankAccount,
    filters: { asOf: '2026-12-21', currency: 'BRL', direction: 'DEBIT', source: null, accountCode: 'TES-01', ageBucket: 'DAYS_0_7', limit: 50 },
  });
  const throughBankQuery = '&from=2026-12-20&to=2026-12-20';
  const datedBankWorklist = await get(`${worklistUrl}&accountCode=TES-01&ageBucket=DAYS_0_7${throughBankQuery}`, controller);
  assert.deepEqual(datedBankWorklist.lines.map(line => [line.statementEntryId, line.recordedOn, line.ageDays]), [
    [wrongEntry.id, '2026-12-20', 1],
  ]);
  assert.deepEqual(await get(`${bankExportPath}${throughBankQuery}`, controller), {
    schemaVersion: 1, ...datedBankWorklist,
    filters: { ...bankWorklistDownload.json().filters, from: '2026-12-20', to: '2026-12-20' },
  });
  const bankReferenceQueue = await get(`${worklistUrl}&accountCode=TES-01&ageBucket=DAYS_0_7&reference=limite-incorreto`, controller);
  assert.deepEqual(bankReferenceQueue.lines.map(line => line.statementEntryId), [wrongEntry.id]);
  assert.deepEqual(await get(`${bankExportPath}&reference=limite-incorreto`, controller), {
    schemaVersion: 1, ...bankReferenceQueue, filters: { ...bankWorklistDownload.json().filters, reference: 'limite-incorreto' },
  });
  assert.equal((await get(`${worklistUrl}&reference=%00`, controller, 400)).code, 'INVALID_BANK_WORKLIST_FILTER');
  const receiptWorklistQuery = `&receiptId=${originalImportReceipt.id}`;
  const receiptWorklist = await get(`${worklistUrl}${receiptWorklistQuery}`, controller);
  assert.deepEqual(receiptWorklist.lines.map(line => line.statementEntryId), [wrongEntry.id]);
  assert.deepEqual(await get(`${bankExportPath}${receiptWorklistQuery}`, controller), {
    schemaVersion: 1, ...receiptWorklist, filters: { ...bankWorklistDownload.json().filters, receiptId: originalImportReceipt.id },
  });
  const from = '2026-12-20';
  assert.deepEqual(await get(`${worklistUrl}${receiptWorklistQuery}&from=${from}`, controller), receiptWorklist);
  assert.deepEqual(await get(`${bankExportPath}${receiptWorklistQuery}&from=${from}`, controller), {
    schemaVersion: 1, ...receiptWorklist, filters: { ...bankWorklistDownload.json().filters, receiptId: originalImportReceipt.id, from },
  });
  assert.deepEqual(await get(`${worklistUrl}${receiptWorklistQuery}&from=2026-12-21`, controller),
    { asOf: '2026-12-21', summary: [], agingBuckets: [], lines: [], truncated: false });
  assert.equal((await get(`${worklistUrl}&from=2026-12-22`, controller, 400)).code, 'INVALID_BANK_WORKLIST_FILTER');
  assert.equal((await get(`${worklistUrl}&receiptId=invalido`, controller, 400)).code, 'INVALID_BANK_WORKLIST_FILTER');
  assert.equal((await get(`${worklistUrl}&documentId=invalido`, controller, 400)).code, 'INVALID_BANK_WORKLIST_FILTER');
  const refundWorklistQuery = `&documentId=${refunded.id}`;
  const reconciledInvoiceWorklist = await get(`${worklistUrl}${refundWorklistQuery}`, controller);
  assert.deepEqual(reconciledInvoiceWorklist.lines, []);
  assert.deepEqual(await get(`${bankExportPath}${refundWorklistQuery}`, controller), {
    schemaVersion: 1, ...reconciledInvoiceWorklist, filters: { ...bankWorklistDownload.json().filters, documentId: refunded.id },
  });
  const paginationAccount = 'TES-PAGINA';
  const paginationImport = await post(treasury, bankUrl, { accountCode: paginationAccount, accountLabel: 'Teste de paginação',
    entries: ['PAGINA-A', 'PAGINA-B'].map((reference, index) => ({
      reference, currency: 'BRL', amountMinor: index ? 80 : 50, direction: 'DEBIT', postedOn: '2026-12-19',
    })),
  }, randomUUID());
  assert.equal(paginationImport.statusCode, 201, paginationImport.payload);
  const paginationQuery = `&accountCode=${paginationAccount}&limit=1`;
  const bankPage = await get(`${worklistUrl}${paginationQuery}`, controller);
  assert.equal(bankPage.lines[0].reference, 'PAGINA-A');
  assert.ok(bankPage.nextCursor);
  const bankCursorQuery = `${paginationQuery}&cursor=${encodeURIComponent(bankPage.nextCursor)}`;
  const nextBankPage = await get(`${worklistUrl}${bankCursorQuery}`, controller);
  assert.deepEqual(nextBankPage.lines.map(line => line.reference), ['PAGINA-B']);
  assert.deepEqual(nextBankPage.summary, bankPage.summary);
  assert.deepEqual(nextBankPage.agingBuckets, bankPage.agingBuckets);
  assert.deepEqual(await get(`${worklistUrl.replace('/reconciliation-worklist?', '/reconciliation-worklist/export?')}${bankCursorQuery}`, controller), {
    schemaVersion: 1, ...nextBankPage, filters: { asOf: '2026-12-21', currency: 'BRL', direction: 'DEBIT',
      source: null, accountCode: paginationAccount, ageBucket: null, limit: 1, cursor: bankPage.nextCursor },
  });
  const priorityBankQuery = `${paginationQuery}&sort=HIGHEST_AMOUNT`;
  const priorityBankPage = await get(`${worklistUrl}${priorityBankQuery}`, controller);
  assert.deepEqual(priorityBankPage.lines.map(row => row.reference), ['PAGINA-B']);
  const priorityBankCursorQuery = `${priorityBankQuery}&cursor=${encodeURIComponent(priorityBankPage.nextCursor)}`;
  const nextPriorityBankPage = await get(`${worklistUrl}${priorityBankCursorQuery}`, controller);
  assert.deepEqual(nextPriorityBankPage.lines.map(row => row.reference), ['PAGINA-A']);
  assert.deepEqual(nextPriorityBankPage.summary, priorityBankPage.summary);
  const priorityBankExportPath = worklistUrl.replace('/reconciliation-worklist?', '/reconciliation-worklist/export?');
  assert.deepEqual(await get(`${priorityBankExportPath}${priorityBankCursorQuery}`, controller), {
    schemaVersion: 1, ...nextPriorityBankPage, filters: { asOf: '2026-12-21', currency: 'BRL', direction: 'DEBIT',
      source: null, accountCode: paginationAccount, ageBucket: null, limit: 1, sort: 'HIGHEST_AMOUNT', cursor: priorityBankPage.nextCursor },
  });
  const bankTotalsPage = await get(`${worklistUrl}${priorityBankCursorQuery}&currencyTotals=1`, controller);
  assert.deepEqual(bankTotalsPage.lines, nextPriorityBankPage.lines);
  assert.deepEqual(bankTotalsPage.currencyTotals, [
    { currency: 'BRL', creditCount: '0', debitCount: '2', creditMinor: '0', debitMinor: '130', netMinor: '-130' },
  ]);
  const bankTotalsExport = await get(`${priorityBankExportPath}${priorityBankCursorQuery}&currencyTotals=1`, controller);
  assert.deepEqual(bankTotalsExport.currencyTotals, bankTotalsPage.currencyTotals);
  assert.equal(bankTotalsExport.filters.currencyTotals, '1');

  const [crmWriter, crmReviewer, accessRequester, accessReviewer] = await Promise.all(
    ['crm_agent', 'crm_manager', 'access_review_requester', 'access_review_reviewer'].map(role => login('horizonte-sp-' + role)),
  );
  const contactsUrl = '/api/crm/contacts';
  const createdContact = await post(crmWriter, contactsUrl, {
    partnerId: customerId, name: 'Contato de teste', workEmail: 'compras@example.test',
  });
  assert.equal(createdContact.statusCode, 201, createdContact.payload);
  const contact = createdContact.json().contact;
  const actions = contactsUrl + '/' + contact.id + '/actions';
  const revisedContact = await post(crmWriter, actions + '/revise', { version: contact.version, workEmail: null, reason: 'Remover endereço antigo' });
  assert.equal(revisedContact.statusCode, 200, revisedContact.payload);
  assert.equal(revisedContact.json().contact.workEmail, null);
  const retiredContact = await post(crmReviewer, actions + '/deactivate', { version: revisedContact.json().contact.version, reason: 'Contato substituído' });
  assert.equal(retiredContact.statusCode, 200, retiredContact.payload);
  assert.equal(retiredContact.json().contact.active, false);
  const inactiveContacts = await get(`${contactsUrl}?partnerId=${customerId}&status=INACTIVE`, crmWriter);
  assert.deepEqual(inactiveContacts.contacts.map(row => row.id), [contact.id]);
  const activeContacts = await get(`${contactsUrl}?partnerId=${customerId}&status=ACTIVE`, crmReviewer);
  assert.deepEqual(activeContacts.contacts, []);
  assert.equal((await get(`${contactsUrl}?status=INVALID`, crmWriter, 400)).code, 'CRM_CONTACT_INVALID_STATUS');
  await get(`${contactsUrl}?status=INACTIVE`, controller, 403);
  const contactExportPath = `${contactsUrl}/export?partnerId=${customerId}&status=INACTIVE`;
  await get(contactExportPath, controller, 403);
  const contactDownload = await app.inject({ url: contactExportPath, headers: { cookie: crmWriter } });
  assert.equal(contactDownload.statusCode, 200, contactDownload.payload);
  assert.equal(contactDownload.headers['content-disposition'], 'attachment; filename="metadados-contatos-crm.json"');
  assert.equal(contactDownload.headers['cache-control'], 'private, no-store');
  const minimizedContacts = inactiveContacts.contacts.map(({ id, partnerId, active, version, createdAt, updatedAt }) => (
    { id, partnerId, active, version, createdAt, updatedAt }
  ));
  assert.deepEqual(contactDownload.json(), { schemaVersion: 1, filters: { partnerId: customerId, cursor: null, status: 'INACTIVE' },
    contacts: minimizedContacts, nextCursor: inactiveContacts.nextCursor });
  const contactSearchQuery = `?partnerId=${customerId}&status=INACTIVE&name=CONtato&limit=1`;
  assert.deepEqual(await get(`${contactsUrl}${contactSearchQuery}`, crmWriter), { ...inactiveContacts, total: '1' });
  assert.deepEqual(await get(`${contactsUrl}/export${contactSearchQuery}`, crmWriter), {
    schemaVersion: 1, filters: { partnerId: customerId, cursor: null, status: 'INACTIVE', nameSearchApplied: true, limit: 1 },
    contacts: minimizedContacts, nextCursor: null, total: '1',
  });

  const accessUrl = '/api/access-review/reviews';
  const accessHistoricalQuery = 'asOf=2000-01-01&limit=1';
  const accessHistorical = await get(`${accessUrl}?${accessHistoricalQuery}`, accessReviewer);
  assert.deepEqual(accessHistorical, { asOf: '2000-01-01', reviews: [], truncated: false, total: '0', nextCursor: null });
  assert.deepEqual(await get(`${accessUrl}/export?${accessHistoricalQuery}`, accessReviewer), {
    schemaVersion: 1, filters: { status: null, asOf: '2000-01-01', limit: 1 }, ...accessHistorical,
  });
  const { grants } = await get('/api/access-review/grants', accessRequester);
  const approverGrant = grants.find(grant => grant.role === 'approver');
  assert.equal(approverGrant.personaId, 'horizonte-sp-approver');
  await get('/api/purchases', accessReviewer, 403);
  await get('/api/access-review/grants', controller, 403);
  const requestedAccess = await post(accessRequester, accessUrl, {
    personaId: approverGrant.personaId, reference: 'RECERTIFICACAO-01', reason: 'Revisão de alçada do piloto',
  });
  assert.equal(requestedAccess.statusCode, 201, requestedAccess.payload);
  const review = requestedAccess.json().review;
  const decision = await post(accessReviewer, accessUrl + '/' + review.id + '/decision', {
    decision: 'remove', reason: 'Recomendar remoção da alçada',
  });
  assert.equal(decision.statusCode, 200, decision.payload);
  assert.equal(decision.json().review.status, 'REVIEWED');
  const reviewedAccessQueue = await get(`${accessUrl}?status=REVIEWED`, accessReviewer);
  assert.ok(reviewedAccessQueue.reviews.some(row => row.id === review.id));
  assert.ok(reviewedAccessQueue.reviews.every(row => row.status === 'REVIEWED'));
  const accessPagePath = `${accessUrl}?status=REVIEWED&limit=1`;
  const accessPage = await get(accessPagePath, accessReviewer);
  const accessTerminal = await get(`${accessPagePath}&cursor=${review.id}`, accessReviewer);
  assert.equal(accessTerminal.nextCursor, null);
  assert.deepEqual(accessTerminal.reviews, []);
  assert.equal(accessTerminal.total, accessPage.total);
  const accessTerminalFile = await get(`${accessUrl}/export?status=REVIEWED&limit=1&cursor=${review.id}`, accessReviewer);
  assert.deepEqual(accessTerminalFile, {
    schemaVersion: 1, filters: { status: 'REVIEWED', limit: 1, cursor: review.id }, ...accessTerminal,
  });
  assert.ok(!(await get(`${accessUrl}?status=PENDING`, accessRequester)).reviews.some(row => row.id === review.id));
  assert.equal((await get(`${accessUrl}?status=INVALID`, accessReviewer, 400)).code, 'INVALID_ACCESS_REVIEW_STATUS');
  await get(`${accessUrl}?status=REVIEWED`, controller, 403);
  const accessRegistryExport = `${accessUrl}/export?status=REVIEWED`;
  await get(accessRegistryExport, controller, 403);
  const accessRegistryDownload = await app.inject({ url: accessRegistryExport, headers: { cookie: accessReviewer } });
  assert.equal(accessRegistryDownload.statusCode, 200, accessRegistryDownload.payload);
  assert.equal(accessRegistryDownload.headers['content-disposition'], 'attachment; filename="registro-recertificacao-acessos.json"');
  assert.equal(accessRegistryDownload.headers['cache-control'], 'private, no-store');
  const minimizedAccessReviews = reviewedAccessQueue.reviews.map(({ id, status, decision, createdAt, decidedAt }) => (
    { id, status, decision, createdAt, decidedAt }
  ));
  assert.deepEqual(accessRegistryDownload.json(), { schemaVersion: 1, filters: { status: 'REVIEWED' },
    reviews: minimizedAccessReviews, truncated: reviewedAccessQueue.truncated });
  const accessOpened = review.createdAt.slice(0, 10);
  const accessSelection = { status: 'REVIEWED', decision: 'remove', id: review.id, openedFrom: accessOpened, openedTo: accessOpened };
  const accessSearch = new URLSearchParams(accessSelection);
  assert.deepEqual(await get(`${accessUrl}?${accessSearch}`, accessReviewer), { reviews: [decision.json().review], truncated: false });
  assert.deepEqual(await get(`${accessUrl}/export?${accessSearch}`, accessReviewer), {
    schemaVersion: 1, filters: accessSelection, reviews: minimizedAccessReviews.filter(row => row.id === review.id), truncated: false,
  });
  const decidedAccessDay = decision.json().review.decidedAt.slice(0, 10);
  const decidedAccessFilters = { decidedFrom: decidedAccessDay, decidedTo: decidedAccessDay };
  const decidedAccessQuery = `${accessSearch}&${new URLSearchParams(decidedAccessFilters)}&limit=1`;
  const decidedAccessPage = await get(`${accessUrl}?${decidedAccessQuery}`, accessReviewer);
  assert.deepEqual(decidedAccessPage, { reviews: [decision.json().review], truncated: false, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${accessUrl}/export?${decidedAccessQuery}`, accessReviewer), {
    schemaVersion: 1, ...decidedAccessPage, reviews: minimizedAccessReviews.filter(row => row.id === review.id),
    filters: { ...accessSelection, ...decidedAccessFilters, limit: 1 },
  });
  assert.equal(decision.json().review.grant.approvalLimitMinor, approverGrant.approvalLimitMinor);
  const reviewedAccessPath = `${accessUrl}/${review.id}/export`;
  await get(reviewedAccessPath, controller, 403);
  const accessDossier = await app.inject({ url: reviewedAccessPath, headers: { cookie: accessReviewer } });
  assert.equal(accessDossier.statusCode, 200, accessDossier.payload);
  assert.equal(accessDossier.headers['content-disposition'], 'attachment; filename="dossie-revisao-acesso.json"');
  assert.equal(accessDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(accessDossier.json(), {
    schemaVersion: 1, companyId: 'horizonte', branchId: 'horizonte-sp', review: decision.json().review,
  });
  const accessComparisonPath = `${accessUrl}/${review.id}/comparison`;
  const accessComparison = await get(accessComparisonPath, accessReviewer);
  assert.equal(accessComparison.reviewStatus, 'REVIEWED');
  assert.equal(accessComparison.comparisonStatus, 'MATCHED');
  assert.deepEqual(accessComparison.recordedGrant, approverGrant);
  assert.deepEqual(accessComparison.currentGrant, approverGrant);
  const accessComparisonWithHistory = await get(`${accessComparisonPath}?includePrevious=1`, accessReviewer);
  assert.deepEqual(accessComparisonWithHistory.decisionHistory, { currentDecision: 'remove', previousDecision: null });
  assert.deepEqual(await get(`${accessComparisonPath}/export?includePrevious=1`, accessReviewer), accessComparisonWithHistory);
  await get(accessComparisonPath, controller, 403);
  await get(`${accessComparisonPath}/export`, controller, 403);
  const accessComparisonDownload = await app.inject({ url: `${accessComparisonPath}/export`, headers: { cookie: accessReviewer } });
  assert.equal(accessComparisonDownload.statusCode, 200, accessComparisonDownload.payload);
  assert.equal(accessComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-concessao-acesso.json"');
  assert.equal(accessComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(accessComparisonDownload.json(), accessComparison);
  const accessCoveragePath = '/api/access-review/coverage';
  await get(accessCoveragePath, controller, 403);
  const accessCoverage = await get(accessCoveragePath, accessReviewer);
  const coveredGrant = accessCoverage.coverage.find(row => row.grant.personaId === approverGrant.personaId);
  assert.deepEqual(coveredGrant, { grant: approverGrant, latestDecision: {
    reviewId: review.id, decision: 'remove', decidedAt: decision.json().review.decidedAt,
  }, pendingReviewId: null, changedFields: [] });
  assert.equal(accessCoverage.totals.matchingDecision, 1);
  const accessCoverageDownload = await app.inject({ url: `${accessCoveragePath}?download=1`, headers: { cookie: accessRequester } });
  assert.equal(accessCoverageDownload.statusCode, 200, accessCoverageDownload.payload);
  assert.equal(accessCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-revisao-acessos.json"');
  assert.equal(accessCoverageDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(accessCoverageDownload.json(), accessCoverage);
  const accessFollowUpPath = `${accessCoveragePath}/follow-up?reason=REMOVAL_RECOMMENDED`;
  await get(accessFollowUpPath, controller, 403);
  const accessFollowUp = await get(accessFollowUpPath, accessReviewer);
  assert.equal(accessFollowUp.summary.matching, 1);
  assert.deepEqual(accessFollowUp.entries.map(row => [row.grant.personaId, row.reasons]),
    [[approverGrant.personaId, ['REMOVAL_RECOMMENDED']]]);
  assert.ok(accessFollowUp.summary.byReason.WITHOUT_DECISION > 0);
  const accessDecisionQuery = `&grantRole=${encodeURIComponent(accessFollowUp.entries[0].grant.role)}&latestDecision=remove`;
  const accessDecisionReport = await get(`${accessFollowUpPath}${accessDecisionQuery}`, accessReviewer);
  assert.deepEqual(accessDecisionReport.entries, accessFollowUp.entries);
  assert.equal(accessDecisionReport.filters.latestDecision, 'remove');
  assert.deepEqual(await get(`${accessFollowUpPath}${accessDecisionQuery}&download=1`, accessReviewer), accessDecisionReport);
  const accessCutoffPath = `${accessFollowUpPath}&asOf=2004-01-04`;
  const accessCutoff = await get(accessCutoffPath, accessReviewer);
  assert.equal(accessCutoff.filters.asOf, '2004-01-04');
  assert.equal(accessCutoff.summary.matching, 0);
  assert.deepEqual(accessCutoff.entries, []);
  assert.deepEqual(await get(`${accessCutoffPath}&download=1`, accessReviewer), accessCutoff);
  assert.equal((await get(`${accessFollowUpPath}&asOf=2004-02-30`, accessReviewer, 400)).code, 'INVALID_ACCESS_FOLLOW_UP_CUTOFF');
  const accessChangedFieldPath = `${accessFollowUpPath}&changedField=approvalLimitMinor`;
  const accessChangedField = await get(accessChangedFieldPath, accessReviewer);
  assert.equal(accessChangedField.filters.changedField, 'approvalLimitMinor');
  assert.deepEqual(accessChangedField.entries, []);
  assert.deepEqual(accessChangedField.summary.byChangedField, { role: 0, approvalLimitMinor: 0 });
  assert.deepEqual(await get(`${accessChangedFieldPath}&download=1`, accessReviewer), accessChangedField);
  const accessFollowUpDownload = await app.inject({ url: `${accessFollowUpPath}&download=1`, headers: { cookie: accessReviewer } });
  assert.equal(accessFollowUpDownload.statusCode, 200, accessFollowUpDownload.payload);
  assert.equal(accessFollowUpDownload.headers['content-disposition'], 'attachment; filename="acompanhamento-revisoes-acesso.json"');
  assert.equal(accessFollowUpDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(accessFollowUpDownload.json(), accessFollowUp);
  const accessUnreviewedPath = `${accessCoveragePath}/follow-up?latestDecision=NONE&limit=1`;
  const firstUnreviewedGrant = await get(accessUnreviewedPath, accessReviewer);
  assert.equal(firstUnreviewedGrant.entries.length, 1);
  assert.ok(firstUnreviewedGrant.summary.matching > 1);
  const nextUnreviewedPath = `${accessUnreviewedPath}&cursor=${encodeURIComponent(firstUnreviewedGrant.nextCursor)}`;
  const nextUnreviewedGrant = await get(nextUnreviewedPath, accessReviewer);
  assert.notEqual(nextUnreviewedGrant.entries[0].grant.personaId, firstUnreviewedGrant.entries[0].grant.personaId);
  assert.deepEqual(nextUnreviewedGrant.summary, firstUnreviewedGrant.summary);
  assert.deepEqual(await get(`${nextUnreviewedPath}&download=1`, accessReviewer), nextUnreviewedGrant);
  const pendingReviewPath = `${accessCoveragePath}/follow-up?reason=PENDING_REVIEW&minimumPendingAge=0`;
  const pendingReviews = await get(pendingReviewPath, accessReviewer);
  assert.equal(pendingReviews.filters.minimumPendingAge, 0);
  assert.equal(pendingReviews.summary.grants, accessFollowUp.summary.grants);
  assert.ok(pendingReviews.entries.every(row => row.pendingReviewId && row.pendingAgeDays >= 0));
  assert.deepEqual(await get(`${pendingReviewPath}&download=1`, accessReviewer), pendingReviews);
  const decidedWithPendingFilter = await get(`${accessFollowUpPath}&minimumPendingAge=0`, accessReviewer);
  assert.deepEqual(decidedWithPendingFilter.entries, []);
  assert.deepEqual(decidedWithPendingFilter.summary.byReason, accessFollowUp.summary.byReason);
  const grantsAfter = await get('/api/access-review/grants', accessReviewer);
  assert.ok(grantsAfter.grants.some(grant => grant.personaId === approverGrant.personaId));
  const removalEvidencePath = `${accessUrl}/${review.id}/removal-evidence`;
  const removalEvidenceInput = { reference: 'IAM-EXT-ERP-1001' };
  const removalRegistryPath = `${accessUrl}?id=${review.id}&removalEvidence=PENDING&limit=1`;
  const pendingRemovalRegistry = await get(removalRegistryPath, accessReviewer);
  assert.deepEqual(pendingRemovalRegistry.removalSummary, { pending: '1', recorded: '0' });
  assert.equal(pendingRemovalRegistry.total, '1');
  const removalFollowUpPath = `${accessFollowUpPath}${accessDecisionQuery}&removalDeadlineDays=0&latestRemovalEvidence=`;
  const overdueWithdrawal = await get(`${removalFollowUpPath}OVERDUE`, accessReviewer);
  assert.deepEqual(overdueWithdrawal.summary.removalSummary, { pending: 1, recorded: 0, overdue: 1, awaitingVerification: 0, verified: 0 });
  assert.deepEqual(overdueWithdrawal.entries[0].removalFollowUp, { status: 'PENDING', recordedAt: null, elapsedDays: 0, overdue: true });
  assert.equal((await post(accessReviewer, removalEvidencePath, removalEvidenceInput)).statusCode, 403);
  const removalEvidenceResponse = await post(accessRequester, removalEvidencePath, removalEvidenceInput);
  assert.equal(removalEvidenceResponse.statusCode, 201, removalEvidenceResponse.payload);
  const { removalEvidence } = removalEvidenceResponse.json();
  assert.equal(removalEvidence.reference, removalEvidenceInput.reference);
  const recordedWithdrawal = await get(`${removalFollowUpPath}RECORDED&download=1`, accessReviewer);
  assert.deepEqual(recordedWithdrawal.summary.removalSummary, { pending: 0, recorded: 1, overdue: 0, awaitingVerification: 1, verified: 0 });
  assert.deepEqual(recordedWithdrawal.entries[0].removalFollowUp,
    { status: 'RECORDED', recordedAt: removalEvidence.recordedAt, elapsedDays: 0, overdue: false,
      verificationStatus: 'AWAITING_VERIFICATION', verifiedAt: null });
  assert.doesNotMatch(JSON.stringify(recordedWithdrawal), /IAM-EXT|recordedBy/);
  const lateEvidencePath = `${removalFollowUpPath}RECORDED_LATE`;
  const lateEvidence = await get(lateEvidencePath, accessReviewer);
  assert.deepEqual(lateEvidence.summary.removalSummary, { ...recordedWithdrawal.summary.removalSummary, recordedOnTime: 0, recordedLate: 1 });
  assert.equal(lateEvidence.entries[0].removalFollowUp.removalTimeliness, 'RECORDED_LATE');
  assert.deepEqual(await get(`${lateEvidencePath}&download=1`, accessReviewer), lateEvidence);
  assert.deepEqual((await get(`${removalFollowUpPath}RECORDED_ON_TIME`, accessReviewer)).entries, []);
  assert.deepEqual((await get(reviewedAccessPath, accessReviewer)).removalEvidence, removalEvidence);
  assert.equal((await get(`${accessUrl}?id=${review.id}`, accessReviewer)).reviews[0].removalRecordedAt, removalEvidence.recordedAt);
  const completedRemovalRegistry = await get(removalRegistryPath, accessReviewer);
  assert.deepEqual(completedRemovalRegistry.removalSummary, { pending: '0', recorded: '1' });
  assert.equal(completedRemovalRegistry.total, '0');
  const removalRegistryExport = await get(`${accessUrl}/export?id=${review.id}&removalEvidence=RECORDED&limit=1`, accessReviewer);
  assert.equal(removalRegistryExport.reviews[0].removalRecordedAt, removalEvidence.recordedAt);
  assert.doesNotMatch(JSON.stringify(removalRegistryExport), /IAM-EXT|recordedBy/);
  assert.equal((await post(accessRequester, removalEvidencePath, removalEvidenceInput)).statusCode, 409);
  const accessVerifier = await login('horizonte-sp-risk_reviewer');
  const accessVerificationPath = `${removalEvidencePath}/verification`;
  const accessVerificationInput = { note: 'Conferência do chamado sintético IAM-EXT' };
  const awaitingVerificationPath = `${accessUrl}?id=${review.id}&removalEvidence=AWAITING_VERIFICATION&limit=1`;
  assert.equal((await get(awaitingVerificationPath, accessVerifier)).total, '1');
  const overdueVerificationPath = `${removalFollowUpPath}VERIFICATION_OVERDUE&verificationDeadlineDays=0`;
  const overdueVerification = await get(`${overdueVerificationPath}&download=1`, accessVerifier);
  assert.equal(overdueVerification.filters.verificationDeadlineDays, 0);
  assert.equal(overdueVerification.summary.removalSummary.verificationOverdue, 1);
  assert.equal(overdueVerification.entries[0].latestDecision.reviewId, review.id);
  assert.equal(overdueVerification.entries[0].removalFollowUp.verificationOverdue, true);
  assert.equal((await post(accessReviewer, accessVerificationPath, accessVerificationInput)).json().code,
    'ACCESS_REMOVAL_VERIFICATION_SEGREGATION');
  const accessVerificationKey = randomUUID();
  const verifiedAccess = await post(accessVerifier, accessVerificationPath, accessVerificationInput, accessVerificationKey);
  assert.equal(verifiedAccess.statusCode, 201, verifiedAccess.payload);
  const { removalVerification } = verifiedAccess.json();
  assert.equal(removalVerification.verifiedBy, 'horizonte-sp-risk_reviewer');
  assert.equal(removalVerification.note, accessVerificationInput.note);
  assert.deepEqual((await post(accessVerifier, accessVerificationPath, accessVerificationInput, accessVerificationKey)).json(), verifiedAccess.json());
  assert.equal((await post(accessVerifier, accessVerificationPath, accessVerificationInput)).statusCode, 409);
  assert.equal((await get(awaitingVerificationPath, accessVerifier)).total, '0');
  const afterVerification = await get(overdueVerificationPath, accessVerifier);
  assert.equal(afterVerification.summary.removalSummary.verificationOverdue, 0);
  assert.deepEqual(afterVerification.entries, []);
  const verifiedLate = await get(`${removalFollowUpPath}VERIFIED_LATE&verificationDeadlineDays=0&download=1`, accessVerifier);
  assert.equal(verifiedLate.summary.removalSummary.verifiedLate, 1);
  assert.equal(verifiedLate.summary.removalSummary.verifiedOnTime, 0);
  assert.equal(verifiedLate.entries[0].latestDecision.reviewId, review.id);
  assert.equal(verifiedLate.entries[0].removalFollowUp.verificationTimeliness, 'VERIFIED_LATE');
  const verifiedOnTime = await get(`${removalFollowUpPath}VERIFIED_ON_TIME&verificationDeadlineDays=1`, accessVerifier);
  assert.equal(verifiedOnTime.summary.removalSummary.verifiedOnTime, 1);
  assert.equal(verifiedOnTime.entries[0].removalFollowUp.verificationTimeliness, 'VERIFIED_ON_TIME');
  const verifiedRegistry = await get(`${accessUrl}/export?id=${review.id}&removalEvidence=VERIFIED&limit=1`, accessVerifier);
  assert.equal(verifiedRegistry.reviews[0].removalVerifiedAt, removalVerification.verifiedAt);
  assert.doesNotMatch(JSON.stringify(verifiedRegistry), /IAM-EXT|verifiedBy|recordedBy/);
  const verifiedDossier = await get(reviewedAccessPath, accessVerifier);
  assert.deepEqual(verifiedDossier.removalEvidence, removalEvidence);
  assert.deepEqual(verifiedDossier.removalVerification, removalVerification);
  const verifiedWithdrawal = await get(`${removalFollowUpPath}VERIFIED&download=1`, accessVerifier);
  assert.deepEqual(verifiedWithdrawal.summary.removalSummary, { pending: 0, recorded: 1, overdue: 0, awaitingVerification: 0, verified: 1 });
  const removalRolesPath = `${removalFollowUpPath}VERIFIED&removalByRole=1`;
  const withdrawalRoles = await get(removalRolesPath, accessVerifier);
  assert.equal(withdrawalRoles.filters.removalByRole, '1');
  assert.deepEqual(withdrawalRoles.summary.removalByRole,
    [{ role: verifiedWithdrawal.entries[0].grant.role, ...verifiedWithdrawal.summary.removalSummary }]);
  assert.deepEqual(await get(`${removalRolesPath}&download=1`, accessVerifier), withdrawalRoles);
  assert.deepEqual(verifiedWithdrawal.entries[0].removalFollowUp, { ...recordedWithdrawal.entries[0].removalFollowUp,
    verificationStatus: 'VERIFIED', verifiedAt: removalVerification.verifiedAt });
  assert.doesNotMatch(JSON.stringify(verifiedWithdrawal), /IAM-EXT|verifiedBy|recordedBy/);
  assert.deepEqual((await get(`${removalFollowUpPath}AWAITING_VERIFICATION`, accessVerifier)).entries, []);
  const accessCutComparisonPath = '/api/access-review/coverage/comparison';
  const accessCutComparisonQuery = `?from=2004-01-04&to=${removalVerification.verifiedAt.slice(0, 10)}`;
  const accessCutComparison = await get(`${accessCutComparisonPath}${accessCutComparisonQuery}`, accessVerifier);
  const accessTransition = accessCutComparison.entries.find(entry => entry.after.latestDecision?.reviewId === review.id);
  assert.deepEqual(accessTransition.changedStages, ['decision', 'evidence', 'verification']);
  assert.equal(accessTransition.before.latestDecision, null);
  assert.equal(accessTransition.after.removalRecordedAt, removalEvidence.recordedAt);
  assert.equal(accessTransition.after.removalVerifiedAt, removalVerification.verifiedAt);
  assert.doesNotMatch(JSON.stringify(accessCutComparison), /IAM-EXT|verifiedBy|recordedBy/);
  const accessCutComparisonFile = await app.inject({
    url: `${accessCutComparisonPath}${accessCutComparisonQuery}&download=1`, headers: { cookie: accessVerifier },
  });
  assert.equal(accessCutComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-revisao-acessos.json"');
  assert.equal(accessCutComparisonFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(accessCutComparisonFile.json(), accessCutComparison);
  const scopedCutComparison = `${accessCutComparisonPath}${accessCutComparisonQuery}&personaId=${encodeURIComponent(accessTransition.grant.personaId)}`;
  const verificationCut = await get(`${scopedCutComparison}&stage=verification`, accessVerifier);
  assert.deepEqual(verificationCut.entries, [accessTransition]);
  assert.deepEqual(verificationCut.summary, { grants: 1, changed: 1,
    byStage: { decision: 1, pending: 0, evidence: 1, verification: 1 }, matching: 1 });
  assert.deepEqual(await get(`${scopedCutComparison}&stage=verification&download=1`, accessVerifier), verificationCut);
  assert.equal((await get(`${scopedCutComparison}&stage=pending`, accessVerifier)).summary.matching, 0);
  assert.equal((await get(`${scopedCutComparison}&stage=invalid`, accessVerifier, 400)).code,
    'INVALID_ACCESS_REVIEW_COMPARISON_FILTER');
  await get(`${accessCutComparisonPath}${accessCutComparisonQuery}`, controller, 403);
  assert.equal((await get(`${accessCutComparisonPath}?from=2004-01-04&to=2004-01-04`, accessVerifier, 400)).code,
    'INVALID_ACCESS_REVIEW_COMPARISON_DATES');

  const lossOrder = await post(planner, productionUrl, { sku: 'KIT', quantity: 3 });
  assert.equal(lossOrder.statusCode, 201, lossOrder.payload);
  const lossActions = productionUrl + '/' + lossOrder.json().order.id + '/actions';
  assert.equal((await post(productionManager, lossActions + '/release', { reason: 'Liberar lote para teste de perda' })).statusCode, 200);
  const lost = await post(operator, lossActions + '/loss', { quantity: 1, reference: 'PERDA-01', reason: 'Unidade descartada durante fabricação' });
  assert.equal(lost.statusCode, 200, lost.payload);
  assert.equal(lost.json().order.lostQuantity, 1);
  assert.equal(lost.json().order.producedQuantity, 0);
  assert.equal(lost.json().order.remainingQuantity, 2);
  const closedLossOrder = await post(operator, lossActions + '/complete', { reason: 'Produção das unidades restantes' });
  assert.equal(closedLossOrder.statusCode, 200, closedLossOrder.payload);
  const { orders: inspectableLossOrders } = await get('/api/quality/inspectable-orders', inspector);
  assert.equal(inspectableLossOrders.find(order => order.id === closedLossOrder.json().order.id).producedQuantity, 2);
  const reportId = lost.json().order.reports.find(report => report.reference === 'PERDA-01').id;
  const reverseLossInput = { reportId, reason: 'Perda registrada por engano' };
  const reversedLoss = await post(productionManager, lossActions + '/reverse-loss', reverseLossInput);
  assert.equal(reversedLoss.statusCode, 200, reversedLoss.payload);
  assert.equal(reversedLoss.json().order.status, 'RELEASED');
  assert.equal(reversedLoss.json().order.lostQuantity, 0);
  assert.equal(reversedLoss.json().order.producedQuantity, 2);
  const productionYieldPath = `${productionUrl}/${lossOrder.json().order.id}/yield`;
  const productionYield = await get(productionYieldPath, productionManager);
  assert.equal(productionYield.status, 'MATCHED');
  assert.deepEqual(productionYield.loss, { gross: '1', reversed: '1', net: '0', recorded: '0', difference: '0' });
  assert.equal(productionYield.outputShareBasisPoints, 10000);
  assert.deepEqual(await get(`${productionYieldPath}?download=1`, productionManager), productionYield);
  const dailyYield = await get(`${productionYieldPath}?daily=1`, productionManager);
  assert.equal(dailyYield.daily.reduce((sum, day) => sum + BigInt(day.loss.reversed), 0n), BigInt(productionYield.loss.reversed));
  assert.deepEqual(await get(`${productionYieldPath}?daily=1&download=1`, productionManager), dailyYield);
  const eventDateYieldQuery = '?daily=1&dateBasis=EVENT_DATE';
  const eventDateYield = await get(`${productionYieldPath}${eventDateYieldQuery}`, productionManager);
  assert.equal(eventDateYield.dateBasis, 'EVENT_DATE');
  assert.deepEqual(eventDateYield.loss, productionYield.loss);
  assert.equal(eventDateYield.daily.reduce((sum, day) => sum + BigInt(day.loss.reversed), 0n), BigInt(productionYield.loss.reversed));
  assert.deepEqual(await get(`${productionYieldPath}${eventDateYieldQuery}&download=1`, productionManager), eventDateYield);
  const productionDay = dailyYield.daily[0].date;
  const productionDayQuery = `?daily=1&from=${productionDay}&to=${productionDay}`;
  const productionDayYield = await get(`${productionYieldPath}${productionDayQuery}`, productionManager);
  assert.deepEqual(productionDayYield.daily, [dailyYield.daily[0]]);
  assert.deepEqual(productionDayYield.period.loss, dailyYield.daily[0].loss);
  assert.deepEqual(productionDayYield.output, productionYield.output);
  assert.deepEqual(await get(`${productionYieldPath}${productionDayQuery}&download=1`, productionManager), productionDayYield);
  await get(productionYieldPath, requester, 403);
  assert.equal((await post(productionManager, lossActions + '/reverse-loss', reverseLossInput)).statusCode, 409);
  const lossDossierPath = `${productionUrl}/${lossOrder.json().order.id}/reports/${reportId}/export`;
  const lossDossierFile = await app.inject({ url: lossDossierPath, headers: { cookie: productionManager } });
  assert.equal(lossDossierFile.statusCode, 200, lossDossierFile.payload);
  assert.equal(lossDossierFile.headers['cache-control'], 'private, no-store');
  assert.equal(lossDossierFile.headers['content-disposition'], 'attachment; filename="dossie-apontamento-producao.json"');
  const lossDossier = lossDossierFile.json();
  assert.deepEqual(lossDossier.report, reversedLoss.json().order.reports.find(report => report.id === reportId));
  assert.deepEqual(lossDossier.movements.filter(row => row.sku === 'CAIXA').map(row => [row.sourceType, row.onHandDelta]),
    [['production_loss', '-1'], ['production_loss_reversal', '1']]);
  const reconciledLossDossier = await get(`${lossDossierPath}?reconciliation=1`, productionManager);
  assert.equal(reconciledLossDossier.reconciliation.status, 'MATCHED');
  assert.deepEqual(reconciledLossDossier.reconciliation.rows.filter(row => row.sku === 'CAIXA').map(row => [row.phase, row.difference]),
    [['ORIGINAL', '0'], ['REVERSAL', '0']]);
  await get(lossDossierPath, requester, 403);
  const stockHistory = '/api/stock/movements?sku=CAIXA&from=' + date + '-01&to=9999-12-31&limit=1';
  const movementPage = await get(stockHistory, warehouse);
  assert.equal(movementPage.movements[0].sourceType, 'production_loss_reversal');
  assert.equal(movementPage.movements[0].onHandDelta, '1');
  const olderMovementPage = await get(stockHistory + '&cursor=' + movementPage.nextCursor, warehouse);
  assert.ok(BigInt(olderMovementPage.movements[0].id) < BigInt(movementPage.movements[0].id));
  assert.deepEqual(olderMovementPage.summary, movementPage.summary);
  const stockMovementExport = stockHistory.replace('/movements?', '/movements/export?') + '&cursor=' + movementPage.nextCursor;
  await get(stockMovementExport, requester, 403);
  const movementDownload = await app.inject({ url: stockMovementExport, headers: { cookie: warehouse } });
  assert.equal(movementDownload.statusCode, 200, movementDownload.payload);
  assert.equal(movementDownload.headers['content-disposition'], 'attachment; filename="historico-movimentos-estoque.json"');
  assert.equal(movementDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(movementDownload.json(), { schemaVersion: 1, ...olderMovementPage });
  const movementReference = movementPage.movements[0].sourceId;
  const movementSelection = '&' + new URLSearchParams({ sourceType: 'production_loss_reversal', sourceId: movementReference });
  const scopedMovement = await get(stockHistory + movementSelection, warehouse);
  assert.deepEqual(scopedMovement.movements, movementPage.movements);
  assert.equal(scopedMovement.sourceId, movementReference);
  assert.deepEqual(await get(stockHistory.replace('/movements?', '/movements/export?') + movementSelection, warehouse),
    { schemaVersion: 1, ...scopedMovement });
  const physicalSelection = movementSelection + '&effect=ON_HAND_ONLY';
  const physicalStock = await get(stockHistory + physicalSelection, warehouse);
  assert.equal(physicalStock.effect, 'ON_HAND_ONLY');
  assert.deepEqual(physicalStock.movements, scopedMovement.movements);
  assert.deepEqual(await get(stockHistory.replace('/movements?', '/movements/export?') + physicalSelection, warehouse),
    { schemaVersion: 1, ...physicalStock });
  const reservedStock = await get(stockHistory + movementSelection + '&effect=RESERVED_ONLY', warehouse);
  assert.equal(reservedStock.summary.count, '0');
  await get(stockHistory + '&effect=bad', warehouse, 400);
  const checkedStock = await get(stockHistory + '&checkPosition=1', warehouse);
  const scopedStock = await get(stockHistory + movementSelection + '&checkPosition=1', warehouse);
  assert.deepEqual(scopedStock.positionCheck, checkedStock.positionCheck);
  const { recorded: recordedStock, ledger: ledgerStock, difference: stockDifference } = checkedStock.positionCheck;
  assert.equal(stockDifference.onHand, String(BigInt(recordedStock.onHand) - BigInt(ledgerStock.onHand)));
  assert.deepEqual(await get(stockHistory.replace('/movements?', '/movements/export?') + movementSelection + '&checkPosition=1', warehouse),
    { schemaVersion: 1, ...scopedStock });
  const periodStock = await get(stockHistory + '&checkPeriod=1', warehouse);
  const scopedPeriodStock = await get(stockHistory + movementSelection + '&checkPeriod=1', warehouse);
  assert.deepEqual(scopedPeriodStock.periodBalances, periodStock.periodBalances);
  const { opening: openingStockBalance, closing: closingStockBalance, movement: periodMovement } = periodStock.periodBalances;
  assert.equal(periodMovement.available, String(BigInt(closingStockBalance.available) - BigInt(openingStockBalance.available)));
  assert.deepEqual(await get(stockHistory.replace('/movements?', '/movements/export?') + movementSelection + '&checkPeriod=1', warehouse),
    { schemaVersion: 1, ...scopedPeriodStock });
  assert.ok(BigInt(movementPage.summary.count) > 1n);
  assert.ok(movementPage.summary.bySource.some(row => row.sourceType === 'production_loss_reversal' && BigInt(row.onHandDelta) >= 1n));
  assert.equal(movementPage.summary.availableDelta,
    String(BigInt(movementPage.summary.onHandDelta) - BigInt(movementPage.summary.reservedDelta)));
  await get(stockHistory, requester, 403);

  const loadOpportunity = await post(crmAgent, crmBase, { partnerId: customerId, title: 'Venda para teste de carga' });
  assert.equal(loadOpportunity.statusCode, 201, loadOpportunity.payload);
  const loadQuote = await post(crmAgent, '/api/crm/quotations', {
    opportunityId: loadOpportunity.json().opportunity.id, lines: [{ sku: 'CAIXA', quantity: 2, unitPriceMinor: '1200' }],
    reason: 'Cotação para duas expedições',
  });
  assert.equal(loadQuote.statusCode, 201, loadQuote.payload);
  const loadQuotePath = '/api/crm/quotations/' + loadQuote.json().quotation.id;
  const loadQuoteSubmitted = await post(crmAgent, loadQuotePath + '/actions/submit',
    { version: loadQuote.json().quotation.version, reason: 'Enviar cotação para conferência' });
  assert.equal(loadQuoteSubmitted.statusCode, 200, loadQuoteSubmitted.payload);
  const loadQuoteApproved = await post(crmManager, loadQuotePath + '/actions/approve',
    { version: loadQuoteSubmitted.json().quotation.version, reason: 'Preço revisado e aprovado' });
  assert.equal(loadQuoteApproved.statusCode, 200, loadQuoteApproved.payload);
  const quotationReadinessPath = '/api/crm/quotations/sale-readiness';
  await get(`${quotationReadinessPath}?status=READY`, crmAgent, 403);
  const readyQuotes = await get(`${quotationReadinessPath}?status=READY`, seller);
  assert.ok(readyQuotes.quotations.some(row => row.id === loadQuote.json().quotation.id && row.blockers.length === 0));
  assert.deepEqual(await get(`${quotationReadinessPath}?status=READY&download=1`, seller), readyQuotes);
  const pagedQuotationQuery = `?status=READY&limit=1&partnerId=${customerId}&opportunityId=${loadOpportunity.json().opportunity.id}`;
  const scopedReadyQuotes = await get(`${quotationReadinessPath}${pagedQuotationQuery}`, seller);
  assert.equal(scopedReadyQuotes.filteredCount, '1');
  assert.equal(scopedReadyQuotes.quotations[0].id, loadQuote.json().quotation.id);
  assert.deepEqual(await get(`${quotationReadinessPath}${pagedQuotationQuery}&download=1`, seller), scopedReadyQuotes);
  const saleConversion = { version: loadQuoteApproved.json().quotation.version, reason: 'Criar a venda aprovada' };
  const conversionKey = randomUUID();
  const convertedQuote = await post(seller, loadQuotePath + '/sales-orders', saleConversion, conversionKey);
  assert.equal(convertedQuote.statusCode, 201, convertedQuote.payload);
  const saleForLoad = convertedQuote.json().order;
  assert.equal(saleForLoad.status, 'DRAFT');
  assert.equal(saleForLoad.totalMinor, 2400);
  const convertedQuotes = await get(`${quotationReadinessPath}?status=CONVERTED`, seller);
  assert.ok(convertedQuotes.quotations.some(row => row.id === loadQuote.json().quotation.id && row.conversion.salesOrderId === saleForLoad.id));
  assert.equal((await post(seller, loadQuotePath + '/sales-orders', saleConversion, conversionKey)).json().order.id, saleForLoad.id);
  assert.equal((await post(seller, loadQuotePath + '/sales-orders', saleConversion)).statusCode, 409);

  const loadSaleActions = '/api/sales/' + saleForLoad.id + '/actions';
  assert.equal((await post(salesManager, loadSaleActions + '/confirm', {})).statusCode, 200);
  const allocationForLoad = { allocationId: 'CARGA-RES', items: [{ sku: 'CAIXA', positionId: 'principal', quantity: 2 }] };
  assert.equal((await post(warehouse, loadSaleActions + '/allocate', allocationForLoad)).statusCode, 200);
  const transportIds = [];
  for (const shipmentId of ['CARGA-1', 'CARGA-2']) {
    const shippedForLoad = await post(warehouse, loadSaleActions + '/ship', {
      shipmentId, items: [{ allocationId: 'CARGA-RES', sku: 'CAIXA', positionId: 'principal', quantity: 1 }],
    });
    assert.equal(shippedForLoad.statusCode, 200, shippedForLoad.payload);
    const recordForLoad = await post(dispatcher, '/api/transport/records', { saleId: saleForLoad.id, shipmentId, carrierId: partner.id });
    assert.equal(recordForLoad.statusCode, 201, recordForLoad.payload);
    transportIds.push(recordForLoad.json().record.id);
  }
  const loadsUrl = '/api/transport/loads';
  const stagedLoad = await post(dispatcher, loadsUrl, { reference: 'CARGA-PILOTO', transportIds, reason: 'Consolidar expedições da filial' });
  assert.equal(stagedLoad.statusCode, 201, stagedLoad.payload);
  const loadUrl = loadsUrl + '/' + stagedLoad.json().load.id;
  const releasedLoad = await post(dispatcher, loadUrl + '/actions/release', { reason: 'Carga conferida' });
  assert.equal(releasedLoad.statusCode, 200, releasedLoad.payload);
  assert.equal(releasedLoad.json().load.status, 'RELEASED');
  const releasedLoads = await get(`${loadsUrl}?status=RELEASED`, deliveryReceiver);
  assert.ok(releasedLoads.loads.some(row => row.id === stagedLoad.json().load.id));
  assert.ok(releasedLoads.loads.every(row => row.status === 'RELEASED'));
  assert.ok(!(await get(`${loadsUrl}?status=DRAFT`, dispatcher)).loads.some(row => row.id === stagedLoad.json().load.id));
  assert.equal((await get(`${loadsUrl}?status=INVALID`, dispatcher, 400)).code, 'INVALID_TRANSPORT_LOAD_STATUS');
  await get(`${loadsUrl}?status=RELEASED`, requester, 403);
  const loadRegistryPath = `${loadsUrl}/export?status=RELEASED`;
  await get(loadRegistryPath, requester, 403);
  const loadRegistryDownload = await app.inject({ url: loadRegistryPath, headers: { cookie: deliveryReceiver } });
  assert.equal(loadRegistryDownload.statusCode, 200, loadRegistryDownload.payload);
  assert.equal(loadRegistryDownload.headers['content-disposition'], 'attachment; filename="cargas-transporte.json"');
  assert.equal(loadRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(loadRegistryDownload.json(), { schemaVersion: 1, filters: { status: 'RELEASED' }, ...releasedLoads });
  const loadSearchFilters = { status: 'RELEASED', search: 'carga-piloto', shipmentId: stagedLoad.json().load.shipments[0].shipmentId };
  const loadSearchQuery = new URLSearchParams(loadSearchFilters);
  const loadSearch = await get(`${loadsUrl}?${loadSearchQuery}`, deliveryReceiver);
  assert.deepEqual(loadSearch.loads.map(row => row.id), [stagedLoad.json().load.id]);
  assert.equal(loadSearch.loads[0].shipments.length, 2);
  assert.deepEqual(await get(`${loadsUrl}/export?${loadSearchQuery}`, deliveryReceiver), {
    schemaVersion: 1, filters: loadSearchFilters, ...loadSearch,
  });
  const unchangedTransport = await get('/api/transport/records/' + transportIds[0], dispatcher);
  assert.equal(unchangedTransport.record.status, 'READY');
  const transportListPath = '/api/transport/records';
  const readyTransports = await get(`${transportListPath}?status=READY`, dispatcher);
  assert.ok(readyTransports.records.some(row => row.id === transportIds[0]));
  assert.ok(readyTransports.records.every(row => row.status === 'READY'));
  const deliveredTransports = await get(`${transportListPath}?status=DELIVERED`, deliveryReceiver);
  assert.ok(deliveredTransports.records.some(row => row.id === delivered.json().record.id));
  assert.ok(deliveredTransports.records.every(row => row.status === 'DELIVERED'));
  assert.equal((await get(`${transportListPath}?status=INVALID`, dispatcher, 400)).code, 'INVALID_TRANSPORT_RECORD_STATUS');
  await get(`${transportListPath}?status=READY`, requester, 403);
  const transportExportPath = `${transportListPath}/export?status=READY`;
  await get(transportExportPath, requester, 403);
  const transportDownload = await app.inject({ url: transportExportPath, headers: { cookie: dispatcher } });
  assert.equal(transportDownload.statusCode, 200, transportDownload.payload);
  assert.equal(transportDownload.headers['content-disposition'], 'attachment; filename="registros-transporte.json"');
  assert.equal(transportDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(transportDownload.json(), { schemaVersion: 1, filters: { status: 'READY' }, ...readyTransports, truncated: false });
  const transportPageFilters = { status: 'READY', carrierId: partner.id, saleId: saleForLoad.id };
  const transportPageQuery = new URLSearchParams({ ...transportPageFilters, limit: '1' });
  const scopedTransportPage = await get(`${transportListPath}?${transportPageQuery}`, dispatcher);
  assert.equal(scopedTransportPage.records.length, 1);
  assert.ok(transportIds.includes(scopedTransportPage.records[0].id));
  assert.ok(BigInt(scopedTransportPage.total) >= 1n);
  assert.deepEqual(await get(`${transportListPath}/export?${transportPageQuery}`, dispatcher),
    { schemaVersion: 1, filters: { ...transportPageFilters, limit: 1 }, ...scopedTransportPage });
  const promisedFilters = { status: 'DELIVERED', promisedFrom: promisedDeliveryOn, promisedTo: promisedDeliveryOn, promiseStatus: 'WITH_PROMISE' };
  const promisedQuery = new URLSearchParams({ ...promisedFilters, limit: '1' });
  const promisedPage = await get(`${transportListPath}?${promisedQuery}`, deliveryReceiver);
  assert.equal(promisedPage.total, '1');
  assert.deepEqual(promisedPage.records.map(row => row.id), [delivered.json().record.id]);
  assert.deepEqual(await get(`${transportListPath}/export?${promisedQuery}`, deliveryReceiver), {
    schemaVersion: 1, filters: { ...promisedFilters, limit: 1 }, ...promisedPage,
  });
  const transportCurrent = delivered.json().record;
  const transportAsOf = transportCurrent.history.at(-1).occurredAt.slice(0, 10);
  const transportHistoricalQuery = new URLSearchParams({ ...promisedFilters, limit: '1', asOf: transportAsOf });
  const transportHistorical = await get(`${transportListPath}?${transportHistoricalQuery}`, deliveryReceiver);
  assert.deepEqual(transportHistorical, { ...promisedPage, asOf: transportAsOf });
  assert.deepEqual(await get(`${transportListPath}/export?${transportHistoricalQuery}`, deliveryReceiver), {
    schemaVersion: 1, filters: { ...promisedFilters, limit: 1, asOf: transportAsOf }, ...transportHistorical,
  });
  assert.deepEqual(await get(`${transportListPath}/${transportCurrent.id}?asOf=${transportAsOf}`, deliveryReceiver),
    { record: { ...transportCurrent, asOf: transportAsOf } });
  const loadDeadlinesPath = '/api/transport/load-deadlines';
  await get(loadDeadlinesPath, requester, 403);
  await get(`${loadDeadlinesPath}?days=181`, dispatcher, 400);
  const loadDeadlines = await get(`${loadDeadlinesPath}?status=NO_DEADLINE`, deliveryReceiver);
  const pendingLoad = loadDeadlines.loads.find(row => row.id === stagedLoad.json().load.id);
  assert.equal(pendingLoad.loadStatus, 'RELEASED');
  assert.equal(pendingLoad.deadlineStatus, 'NO_DEADLINE');
  assert.equal(pendingLoad.pendingShipments, 2);
  assert.equal(pendingLoad.pendingReady, 2);
  assert.equal(pendingLoad.pendingDispatched, 0);
  assert.equal(pendingLoad.pendingWithoutPromise, 2);
  assert.equal(pendingLoad.dueOn, null);
  const loadDeadlinesExportPath = `${loadDeadlinesPath}/export?status=NO_DEADLINE`;
  await get(loadDeadlinesExportPath, requester, 403);
  const loadDeadlinesDownload = await app.inject({ url: loadDeadlinesExportPath, headers: { cookie: deliveryReceiver } });
  assert.equal(loadDeadlinesDownload.statusCode, 200, loadDeadlinesDownload.payload);
  assert.equal(loadDeadlinesDownload.headers['content-disposition'], 'attachment; filename="fila-prazos-cargas.json"');
  assert.equal(loadDeadlinesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(loadDeadlinesDownload.json(), { schemaVersion: 1, ...loadDeadlines });
  const readyLoadQuery = '?status=NO_DEADLINE&pendingStage=READY';
  const readyLoads = await get(`${loadDeadlinesPath}${readyLoadQuery}`, deliveryReceiver);
  assert.ok(readyLoads.loads.some(row => row.id === pendingLoad.id));
  assert.ok(readyLoads.loads.every(row => row.pendingReady > 0));
  assert.deepEqual(await get(`${loadDeadlinesPath}/export${readyLoadQuery}`, deliveryReceiver), { schemaVersion: 1, ...readyLoads });
  const missingPromisesQuery = '?pendingStage=READY&promiseCoverage=MISSING';
  const missingPromises = await get(`${loadDeadlinesPath}${missingPromisesQuery}`, deliveryReceiver);
  assert.equal(missingPromises.promiseCoverage, 'MISSING');
  assert.ok(missingPromises.loads.some(row => row.id === pendingLoad.id));
  assert.ok(missingPromises.loads.every(row => row.pendingWithoutPromise === row.pendingShipments));
  assert.deepEqual(await get(`${loadDeadlinesPath}/export${missingPromisesQuery}`, deliveryReceiver),
    { schemaVersion: 1, ...missingPromises });
  await get(`${loadDeadlinesPath}?promiseCoverage=ALL`, deliveryReceiver, 400);
  const carrierDeadlinesQuery = `status=NO_DEADLINE&limit=1&carrierId=${partner.id}`;
  const carrierDeadlines = await get(`${loadDeadlinesPath}?${carrierDeadlinesQuery}`, deliveryReceiver);
  assert.equal(carrierDeadlines.carrierId, partner.id);
  assert.equal(carrierDeadlines.loads.length, 1);
  assert.equal(carrierDeadlines.summary[0].deadlineStatus, 'NO_DEADLINE');
  assert.ok(BigInt(carrierDeadlines.summary[0].pendingShipments) >= 2n);
  assert.deepEqual(await get(`${loadDeadlinesPath}/export?${carrierDeadlinesQuery}`, deliveryReceiver),
    { schemaVersion: 1, ...carrierDeadlines });
  const loadDeadlineEvidencePath = `${loadDeadlinesPath}/${stagedLoad.json().load.id}`;
  await get(loadDeadlineEvidencePath, requester, 403);
  const loadDeadlineEvidence = await get(loadDeadlineEvidencePath, deliveryReceiver);
  assert.equal(loadDeadlineEvidence.loadId, pendingLoad.id);
  assert.equal(loadDeadlineEvidence.timeZone, loadDeadlines.timeZone);
  assert.equal(loadDeadlineEvidence.shipments.length, 2);
  assert.ok(loadDeadlineEvidence.shipments.every(row => row.status === 'READY' && row.deadlineStatus === 'NO_DEADLINE'));
  const loadDeadlineEvidenceDownload = await app.inject({ url: `${loadDeadlineEvidencePath}?download=1`, headers: { cookie: dispatcher } });
  assert.equal(loadDeadlineEvidenceDownload.statusCode, 200, loadDeadlineEvidenceDownload.payload);
  assert.equal(loadDeadlineEvidenceDownload.headers['content-disposition'], 'attachment; filename="prazos-embarques-carga.json"');
  assert.equal(loadDeadlineEvidenceDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(loadDeadlineEvidenceDownload.json(), loadDeadlineEvidence);
  const timedShipmentsPath = `${loadDeadlineEvidencePath}?timing=1`;
  const timedShipments = await get(timedShipmentsPath, dispatcher);
  assert.equal(timedShipments.filters.timing, '1');
  assert.ok(timedShipments.shipments.every(row => row.promiseVarianceDays === null && row.transitMinutes === null));
  assert.deepEqual(await get(`${timedShipmentsPath}&download=1`, dispatcher), timedShipments);
  const firstLoadShipmentPage = await get(`${loadDeadlineEvidencePath}?deadlineStatus=NO_DEADLINE&limit=1`, dispatcher);
  assert.equal(firstLoadShipmentPage.filteredCount, 2);
  assert.equal(firstLoadShipmentPage.shipments.length, 1);
  const nextLoadShipmentPath = `${loadDeadlineEvidencePath}?deadlineStatus=NO_DEADLINE&limit=1&afterPosition=${firstLoadShipmentPage.nextAfterPosition}`;
  const nextLoadShipmentPage = await get(nextLoadShipmentPath, dispatcher);
  assert.equal(nextLoadShipmentPage.nextAfterPosition, null);
  assert.equal(nextLoadShipmentPage.shipments[0].shipmentId, loadDeadlineEvidence.shipments[1].shipmentId);
  assert.deepEqual(await get(`${nextLoadShipmentPath}&download=1`, dispatcher), nextLoadShipmentPage);

  const freightPath = loadUrl + '/freight-estimates';
  const freightDraft = await post(dispatcher, freightPath, {
    currency: 'BRL', baseMinor: 1000, distanceKm: 5, perKmMinor: 200, tollsMinor: 250, surchargeMinor: 50,
    reason: 'Tarifa piloto conferida na carga',
  });
  assert.equal(freightDraft.statusCode, 201, freightDraft.payload);
  assert.equal(freightDraft.json().estimate.totalMinor, '2300');
  assert.equal(freightDraft.json().estimate.loadSnapshot.shipments.length, 2);
  const approvedFreight = await post(deliveryReceiver, freightPath + '/' + freightDraft.json().estimate.id + '/review', {
    decision: 'approve', reason: 'Composição revisada',
  });
  assert.equal(approvedFreight.statusCode, 200, approvedFreight.payload);
  assert.equal(approvedFreight.json().estimate.status, 'APPROVED');
  const freightEstimateRegistry = await get(freightPath, dispatcher);
  const freightEstimateExportPath = `${freightPath}/export`;
  await get(freightEstimateExportPath, requester, 403);
  const freightEstimateDownload = await app.inject({ url: freightEstimateExportPath, headers: { cookie: deliveryReceiver } });
  assert.equal(freightEstimateDownload.statusCode, 200, freightEstimateDownload.payload);
  assert.equal(freightEstimateDownload.headers['content-disposition'], 'attachment; filename="estimativas-frete.json"');
  assert.equal(freightEstimateDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(freightEstimateDownload.json(), { schemaVersion: 1, loadId: stagedLoad.json().load.id, ...freightEstimateRegistry });
  const approvedEstimates = await get(`${freightPath}?status=APPROVED`, dispatcher);
  assert.deepEqual(approvedEstimates.estimates.map(row => row.id), [approvedFreight.json().estimate.id]);
  assert.deepEqual((await get(`${freightPath}?status=DRAFT`, dispatcher)).estimates, []);
  assert.deepEqual(await get(`${freightEstimateExportPath}?status=APPROVED`, deliveryReceiver),
    { schemaVersion: 1, loadId: stagedLoad.json().load.id, filters: { status: 'APPROVED' }, ...approvedEstimates });
  assert.equal((await get(`${freightPath}?status=INVALID`, dispatcher, 400)).code, 'INVALID_TRANSPORT_FREIGHT_STATUS');
  const contractsPath = loadUrl + '/freight-contracts';
  const requestedContract = await post(dispatcher, contractsPath, {
    estimateId: freightDraft.json().estimate.id, reference: 'FRETE-PILOTO', reason: 'Contratação interna para carga conferida',
  });
  assert.equal(requestedContract.statusCode, 201, requestedContract.payload);
  const contractId = requestedContract.json().contract.id;
  assert.equal(requestedContract.json().contract.totalMinor, '2300');
  const confirmedContract = await post(deliveryReceiver, contractsPath + '/' + contractId + '/actions/confirm', {
    reason: 'Valor e transportadora conferidos',
  });
  assert.equal(confirmedContract.statusCode, 200, confirmedContract.payload);
  assert.equal(confirmedContract.json().contract.status, 'CONFIRMED');
  const freightCoveragePath = `/api/transport/loads/freight-coverage?coverage=CONFIRMED`;
  await get(freightCoveragePath, requester, 403);
  const freightCoverage = await get(freightCoveragePath, dispatcher);
  assert.ok(freightCoverage.loads.some(row => row.loadId === stagedLoad.json().load.id && row.contractId === contractId));
  assert.deepEqual(freightCoverage.contractTotals, [{ status: 'CONFIRMED', currency: 'BRL', contractCount: '1', totalMinor: '2300' }]);
  const freightCoverageDownload = await app.inject({ url: freightCoveragePath + '&download=1', headers: { cookie: deliveryReceiver } });
  assert.equal(freightCoverageDownload.statusCode, 200, freightCoverageDownload.payload);
  assert.equal(freightCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-contratacao-frete.json"');
  assert.deepEqual(freightCoverageDownload.json(), freightCoverage);
  const agedFreightCoveragePath = `${freightCoveragePath}&minUncontractedHours=0`;
  const agedFreightCoverage = await get(agedFreightCoveragePath, deliveryReceiver);
  assert.deepEqual(agedFreightCoverage, { ...freightCoverage, filters: { ...freightCoverage.filters, minUncontractedHours: 0 },
    loads: [], summary: [], contractTotals: [] });
  assert.deepEqual(await get(`${agedFreightCoveragePath}&download=1`, deliveryReceiver), agedFreightCoverage);
  await get(`${freightCoveragePath}&minUncontractedHours=-1`, deliveryReceiver, 400);
  const freightContractRegistry = await get(contractsPath, deliveryReceiver);
  const freightContractExportPath = `${contractsPath}/export`;
  await get(freightContractExportPath, requester, 403);
  const freightContractDownload = await app.inject({ url: freightContractExportPath, headers: { cookie: deliveryReceiver } });
  assert.equal(freightContractDownload.statusCode, 200, freightContractDownload.payload);
  assert.equal(freightContractDownload.headers['content-disposition'], 'attachment; filename="contratacoes-frete.json"');
  assert.equal(freightContractDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(freightContractDownload.json(), { schemaVersion: 1, loadId: stagedLoad.json().load.id, ...freightContractRegistry });
  const confirmedContracts = await get(`${contractsPath}?status=CONFIRMED`, deliveryReceiver);
  assert.deepEqual(confirmedContracts.contracts.map(row => row.id), [contractId]);
  const freightContractCutoff = confirmedContract.json().contract.history.at(-1).occurredAt.slice(0, 10);
  const contractHistoryQuery = `status=CONFIRMED&asOf=${freightContractCutoff}`;
  const freightContractHistory = await get(`${contractsPath}?${contractHistoryQuery}`, deliveryReceiver);
  assert.deepEqual(freightContractHistory, { ...confirmedContracts, asOf: freightContractCutoff, total: '1', activeContract: true, nextCursor: null });
  assert.deepEqual(await get(`${freightContractExportPath}?${contractHistoryQuery}`, deliveryReceiver), {
    schemaVersion: 1, loadId: stagedLoad.json().load.id, filters: { status: 'CONFIRMED', asOf: freightContractCutoff }, ...freightContractHistory,
  });
  assert.deepEqual((await get(`${contractsPath}?status=PENDING`, dispatcher)).contracts, []);
  assert.equal((await get(`${contractsPath}?status=INVALID`, dispatcher, 400)).code, 'INVALID_FREIGHT_CONTRACT_STATUS');
  assert.deepEqual(await get(`${freightContractExportPath}?status=CONFIRMED`, deliveryReceiver),
    { schemaVersion: 1, filters: { status: 'CONFIRMED' }, loadId: stagedLoad.json().load.id, ...confirmedContracts });
  const freightContractPageQuery = '?status=CONFIRMED&reference=frete-piloto&limit=1';
  const freightContractPage = await get(`${contractsPath}${freightContractPageQuery}`, deliveryReceiver);
  assert.deepEqual(freightContractPage, { ...confirmedContracts, total: '1', nextCursor: null, activeContract: true });
  assert.deepEqual(await get(`${freightContractExportPath}${freightContractPageQuery}`, deliveryReceiver), {
    schemaVersion: 1, filters: { status: 'CONFIRMED', reference: 'frete-piloto', limit: 1 }, loadId: stagedLoad.json().load.id, ...freightContractPage,
  });
  const blockedLoadCancellation = await post(dispatcher, loadUrl + '/actions/cancel', { reason: 'Teste de dependência da contratação' });
  assert.equal(blockedLoadCancellation.statusCode, 409, blockedLoadCancellation.payload);
  const revisedFreightEstimate = await post(dispatcher, freightPath, {
    currency: 'BRL', baseMinor: 1250, distanceKm: 5, perKmMinor: 200, tollsMinor: 250, surchargeMinor: 50,
    reason: 'Comparar alteração da tarifa base',
  });
  assert.equal(revisedFreightEstimate.statusCode, 201, revisedFreightEstimate.payload);
  const freightComparisonPath = `${freightPath}/comparison?fromRevision=1&toRevision=2`;
  await get(freightComparisonPath, requester, 403);
  const freightComparison = await get(freightComparisonPath, dispatcher);
  assert.equal(freightComparison.variation.totalMinor, '250');
  assert.equal(freightComparison.distanceChangeKm, 0);
  const freightComparisonFile = await app.inject({ url: `${freightComparisonPath}&download=1`, headers: { cookie: deliveryReceiver } });
  assert.equal(freightComparisonFile.headers['content-disposition'], 'attachment; filename="comparacao-estimativas-frete.json"');
  assert.deepEqual(freightComparisonFile.json(), freightComparison);
  const freightEstimateCutoff = freightComparison.after.createdAt.slice(0, 10);
  const historicEstimateComparison = await get(`${freightComparisonPath}&asOf=${freightEstimateCutoff}`, deliveryReceiver);
  assert.deepEqual(historicEstimateComparison, { ...freightComparison, asOf: freightEstimateCutoff });
  const freightEstimateHistoryPath = `${freightPath}?asOf=${freightEstimateCutoff}`;
  const freightEstimateHistory = await get(freightEstimateHistoryPath, deliveryReceiver);
  assert.ok(freightEstimateHistory.estimates.some(row => row.id === freightComparison.after.id));
  assert.deepEqual(await get(`${freightEstimateExportPath}?asOf=${freightEstimateCutoff}`, deliveryReceiver), {
    schemaVersion: 1, loadId: stagedLoad.json().load.id, filters: { asOf: freightEstimateCutoff }, ...freightEstimateHistory,
  });

  const ticketsUrl = '/api/crm/service-tickets';
  const servicePolicy = await post(crmManager, '/api/crm/service-levels', { version: 0, targetMinutes: 120, reason: 'Meta inicial da filial' });
  assert.equal(servicePolicy.statusCode, 201, servicePolicy.payload);
  const eligibleServiceSales = await get(ticketsUrl + '/eligible-sales?partnerId=' + customerId, crmAgent);
  assert.ok(eligibleServiceSales.orders.some(order => order.id === saleForLoad.id));
  const ticketCreated = await post(crmAgent, ticketsUrl, {
    partnerId: customerId, salesOrderId: saleForLoad.id, subject: 'Acompanhamento da entrega', description: 'Conferir andamento das expedições.',
  });
  assert.equal(ticketCreated.statusCode, 201, ticketCreated.payload);
  let ticket = ticketCreated.json().ticket;
  assert.equal(ticket.serviceLevel.version, 1);
  assert.equal(ticket.serviceLevel.status, 'ON_TRACK');
  const ticketFilters = new URLSearchParams({ status: ticket.status, partnerId: customerId });
  const tickets = await get(`${ticketsUrl}?${ticketFilters}`, crmAgent);
  const ticketExportPath = `${ticketsUrl}/export?${ticketFilters}`;
  await get(ticketExportPath, requester, 403);
  const ticketDownload = await app.inject({ url: ticketExportPath, headers: { cookie: crmAgent } });
  assert.equal(ticketDownload.statusCode, 200, ticketDownload.payload);
  assert.equal(ticketDownload.headers['content-disposition'], 'attachment; filename="chamados-atendimento.json"');
  assert.equal(ticketDownload.headers['cache-control'], 'private, no-store');
  assert.ok(tickets.tickets.some(row => row.id === ticket.id));
  assert.deepEqual(ticketDownload.json(), { schemaVersion: 1, filters: { status: ticket.status, partnerId: customerId }, ...tickets });
  const exactTicketFilters = { status: ticket.status, partnerId: customerId, ticketId: ticket.id, salesOrderId: saleForLoad.id, subject: 'acompanhamento da' };
  const exactTicketQuery = new URLSearchParams(exactTicketFilters);
  const exactTicketRegistry = await get(`${ticketsUrl}?${exactTicketQuery}`, crmAgent);
  assert.deepEqual(exactTicketRegistry.tickets.map(row => row.id), [ticket.id]);
  const pagedTicketQuery = `${exactTicketQuery}&limit=1`;
  const pagedTicketRegistry = await get(`${ticketsUrl}?${pagedTicketQuery}`, crmAgent);
  assert.equal(pagedTicketRegistry.total, '1');
  assert.equal(pagedTicketRegistry.nextCursor, null);
  assert.deepEqual(pagedTicketRegistry.tickets, exactTicketRegistry.tickets);
  assert.equal((await get(`${ticketsUrl}/export?${pagedTicketQuery}`, crmAgent)).total, pagedTicketRegistry.total);
  assert.deepEqual(await get(`${ticketsUrl}/export?${exactTicketQuery}`, crmAgent), {
    schemaVersion: 1, filters: exactTicketFilters, ...exactTicketRegistry,
  });
  const frozenDueAt = ticket.serviceLevel.dueAt;
  const revisedServicePolicy = await post(crmManager, '/api/crm/service-levels', {
    version: servicePolicy.json().policy.version, targetMinutes: 240, reason: 'Nova meta para chamados futuros',
  });
  assert.equal(revisedServicePolicy.statusCode, 201, revisedServicePolicy.payload);
  const servicePolicyRegistry = await get('/api/crm/service-levels', crmAgent);
  const policyExportUrl = '/api/crm/service-levels/export';
  await get(policyExportUrl, requester, 403);
  const servicePolicyDownload = await app.inject({ url: policyExportUrl, headers: { cookie: crmAgent } });
  assert.equal(servicePolicyDownload.statusCode, 200, servicePolicyDownload.payload);
  assert.equal(servicePolicyDownload.headers['content-disposition'], 'attachment; filename="politicas-prazo-atendimento.json"');
  assert.equal(servicePolicyDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(servicePolicyRegistry.policies.slice(0, 2).map(row => row.targetMinutes), [240, 120]);
  assert.deepEqual(servicePolicyDownload.json(), { schemaVersion: 1, ...servicePolicyRegistry });
  const currentServiceLevel = await get('/api/crm/service-levels?status=CURRENT', crmAgent);
  assert.deepEqual(currentServiceLevel.policies.map(row => row.targetMinutes), [240]);
  const pastServiceLevels = await get('/api/crm/service-levels?status=HISTORICAL', crmAgent);
  assert.deepEqual(pastServiceLevels.policies.map(row => row.targetMinutes), [120]);
  assert.deepEqual(await get(`${policyExportUrl}?status=HISTORICAL`, crmAgent),
    { schemaVersion: 1, filters: { status: 'HISTORICAL' }, ...pastServiceLevels });
  assert.equal((await get('/api/crm/service-levels?status=INVALID', crmAgent, 400)).code, 'CRM_SERVICE_LEVEL_INVALID_STATUS');
  const slaQueuePath = `${ticketsUrl}/sla-queue?bucket=DUE_SOON&soonMinutes=1440`;
  const slaQueue = await get(slaQueuePath, crmAgent);
  const queuedTicket = slaQueue.tickets.find(item => item.id === ticket.id);
  assert.equal(queuedTicket.slaBucket, 'DUE_SOON');
  assert.equal(queuedTicket.serviceLevel.dueAt, frozenDueAt);
  assert.equal((await get(`${slaQueuePath}&cursor=invalido`, crmAgent, 400)).code, 'CRM_SERVICE_INVALID_SLA_CURSOR');
  assert.equal((await app.inject({ url: slaQueuePath, headers: { cookie: requester } })).statusCode, 403);
  const slaExportPath = `${ticketsUrl}/sla-queue/export?bucket=DUE_SOON&soonMinutes=1440`;
  await get(slaExportPath, requester, 403);
  const slaDownload = await app.inject({ url: slaExportPath, headers: { cookie: crmAgent } });
  assert.equal(slaDownload.statusCode, 200, slaDownload.payload);
  assert.equal(slaDownload.headers['content-disposition'], 'attachment; filename="fila-prazos-atendimento.json"');
  assert.equal(slaDownload.headers['cache-control'], 'private, no-store');
  const exportedSla = slaDownload.json();
  assert.equal(exportedSla.schemaVersion, 1);
  assert.equal(exportedSla.bucket, 'DUE_SOON');
  assert.equal(exportedSla.soonMinutes, 1440);
  assert.equal(Date.parse(exportedSla.dueSoonThrough) - Date.parse(exportedSla.asOf), 1440 * 60_000);
  assert.deepEqual(exportedSla.tickets.find(row => row.id === ticket.id), queuedTicket);
  const slaCustomerQuery = `&${new URLSearchParams({ partnerId: queuedTicket.partnerId.toUpperCase() })}`;
  const customerSla = await get(`${slaQueuePath}${slaCustomerQuery}`, crmAgent);
  assert.equal(customerSla.partnerId, queuedTicket.partnerId);
  assert.ok(customerSla.tickets.some(row => row.id === ticket.id));
  assert.ok(customerSla.tickets.every(row => row.partnerId === queuedTicket.partnerId));
  const customerSlaFile = await get(`${slaExportPath}${slaCustomerQuery}`, crmAgent);
  assert.deepEqual(customerSlaFile.tickets, customerSla.tickets);
  assert.deepEqual(customerSlaFile.counts, customerSla.counts);
  const ticketPath = ticketsUrl + '/' + ticket.id;
  const escalationPath = `${ticketPath}/escalations`;
  const escalationRegistry = await get(escalationPath, crmAgent);
  assert.equal(escalationRegistry.eligible, false);
  assert.deepEqual(escalationRegistry.escalations, []);
  const escalationBeforeDeadline = await post(crmAgent, escalationPath, { reason: 'Verificação de elegibilidade', evidenceReference: 'ATENDIMENTO-01' });
  assert.equal(escalationBeforeDeadline.statusCode, 409, escalationBeforeDeadline.payload);
  const escalationQueuePath = `${ticketsUrl}/escalation-queue`;
  await get(escalationQueuePath, requester, 403);
  await get(`${escalationQueuePath}?status=INVALID`, crmManager, 400);
  const escalationQueue = await get(`${escalationQueuePath}?ownership=MINE`, crmAgent);
  assert.equal(escalationQueue.status, 'PENDING');
  assert.equal(escalationQueue.ownership, 'MINE');
  assert.deepEqual(escalationQueue.escalations, []);
  const escalationSummaryPath = `${escalationQueuePath}/summary?ownership=MINE`;
  await get(escalationSummaryPath, requester, 403);
  const escalationSummary = await get(escalationSummaryPath, crmAgent);
  assert.equal(escalationSummary.ownership, 'MINE');
  assert.deepEqual(escalationSummary.owners, []);
  assert.deepEqual(escalationSummary.totals, { pending: '0', acknowledged: '0', pendingClosed: '0' });
  const escalationExportPath = `${escalationQueuePath}/export?ownership=MINE`;
  await get(escalationExportPath, requester, 403);
  const escalationDownload = await app.inject({ url: escalationExportPath, headers: { cookie: crmAgent } });
  assert.equal(escalationDownload.statusCode, 200, escalationDownload.payload);
  assert.equal(escalationDownload.headers['content-disposition'], 'attachment; filename="fila-escalonamentos.json"');
  assert.equal(escalationDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(escalationDownload.json(), { schemaVersion: 1, ...escalationQueue,
    owners: escalationSummary.owners, totals: escalationSummary.totals });
  const currentEscalationFilter = { cycleStatus: 'CURRENT' };
  assert.deepEqual(await get(`${escalationExportPath}&cycleStatus=CURRENT`, crmAgent), {
    ...escalationDownload.json(), filters: currentEscalationFilter,
  });
  assert.equal((await get(`${escalationQueuePath}?cycleStatus=INVALID`, crmManager, 400)).code, 'CRM_ESCALATION_INVALID_CYCLE_STATUS');
  const escalationTiming = '&minPendingMinutes=0&timing=1';
  const escalationTimingFilters = { minPendingMinutes: 0, timing: '1' };
  assert.deepEqual(await get(`${escalationQueuePath}?ownership=MINE${escalationTiming}`, crmAgent),
    { ...escalationQueue, filters: escalationTimingFilters });
  assert.deepEqual(await get(`${escalationSummaryPath}${escalationTiming}`, crmAgent),
    { ...escalationSummary, filters: escalationTimingFilters });
  assert.deepEqual(await get(`${escalationExportPath}${escalationTiming}`, crmAgent),
    { ...escalationDownload.json(), filters: escalationTimingFilters });
  assert.equal((await get(`${escalationQueuePath}?minPendingMinutes=-1`, crmManager, 400)).code, 'CRM_ESCALATION_INVALID_PENDING_MINUTES');
  const escalationSearch = { ticketId: ticket.id, evidenceReference: 'atendimento-01' };
  const escalationSearchQuery = new URLSearchParams(escalationSearch);
  assert.deepEqual(await get(`${escalationQueuePath}?ownership=MINE&${escalationSearchQuery}`, crmAgent), {
    ...escalationQueue, filters: escalationSearch,
  });
  assert.deepEqual(await get(`${escalationSummaryPath}&${escalationSearchQuery}`, crmAgent), { ...escalationSummary, filters: escalationSearch });
  assert.deepEqual(await get(`${escalationExportPath}&${escalationSearchQuery}`, crmAgent), {
    ...escalationDownload.json(), filters: escalationSearch,
  });
  for (const [actor, action] of [[crmAgent, 'start'], [crmAgent, 'resolve'], [crmManager, 'close']]) {
    const decision = await post(actor, ticketPath + '/actions/' + action, { version: ticket.version, reason: 'Registro de atendimento em teste' });
    assert.equal(decision.statusCode, 200, decision.payload);
    ticket = decision.json().ticket;
  }
  assert.equal(ticket.status, 'CLOSED');
  assert.equal(ticket.serviceLevel.dueAt, frozenDueAt);
  assert.equal(ticket.serviceLevel.status, 'MET');
  const ticketCyclesPath = `${ticketPath}/sla-cycles`;
  await get(ticketCyclesPath, requester, 403);
  const ticketCycles = await get(ticketCyclesPath, crmManager);
  assert.equal(ticketCycles.ticketId, ticket.id);
  assert.equal(Date.parse(ticketCycles.dueAt), Date.parse(frozenDueAt));
  assert.deepEqual(ticketCycles.cycles.map(({ version, result, resolutionSource }) => [version, result, resolutionSource]), [
    [1, 'MET', 'TICKET_RESOLUTION'],
  ]);
  const ticketCyclesDownload = await app.inject({ url: `${ticketCyclesPath}?download=1`, headers: { cookie: crmAgent } });
  assert.equal(ticketCyclesDownload.statusCode, 200, ticketCyclesDownload.payload);
  assert.equal(ticketCyclesDownload.headers['content-disposition'], 'attachment; filename="ciclos-sla-atendimento.json"');
  assert.equal(ticketCyclesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(ticketCyclesDownload.json(), ticketCycles);
  assert.ok(!(await get(slaQueuePath, crmAgent)).tickets.some(item => item.id === ticket.id));
  const detailedTicket = await get(ticketPath, crmManager);
  assert.equal(detailedTicket.ticket.salesOrderId, saleForLoad.id);
  assert.ok(detailedTicket.ticket.history.some(event => event.action === 'resolve'));

  const portal = await login('horizonte-sp-customer_portal');
  const ticketHistoryExportPath = `${ticketPath}/history/export`;
  await get(ticketHistoryExportPath, portal, 403);
  const ticketHistoryDownload = await app.inject({ url: ticketHistoryExportPath, headers: { cookie: crmManager } });
  assert.equal(ticketHistoryDownload.statusCode, 200, ticketHistoryDownload.payload);
  assert.equal(ticketHistoryDownload.headers['content-disposition'], 'attachment; filename="historico-atendimento.json"');
  assert.equal(ticketHistoryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(ticketHistoryDownload.json(), { schemaVersion: 1, ticketId: ticket.id, status: detailedTicket.ticket.status,
    history: detailedTicket.ticket.history, historyTruncated: detailedTicket.ticket.historyTruncated,
  });
  const ticketDossierPath = `${ticketPath}/dossier/export`;
  await get(ticketDossierPath, portal, 403);
  const ticketDossierDownload = await app.inject({ url: ticketDossierPath, headers: { cookie: crmAgent } });
  assert.equal(ticketDossierDownload.statusCode, 200, ticketDossierDownload.payload);
  assert.equal(ticketDossierDownload.headers['content-disposition'], 'attachment; filename="dossie-atendimento.json"');
  assert.equal(ticketDossierDownload.headers['cache-control'], 'private, no-store');
  const ticketDossier = ticketDossierDownload.json();
  assert.equal(ticketDossier.schemaVersion, 1);
  assert.deepEqual(ticketDossier.ticket, { id: ticket.id, partnerId: customerId, salesOrderId: saleForLoad.id,
    status: 'CLOSED', version: ticket.version, serviceLevel: ticket.serviceLevel });
  assert.deepEqual(ticketDossier.history, detailedTicket.ticket.history);
  assert.deepEqual(ticketDossier.escalations, []);
  assert.equal(ticketDossier.historyTruncated, false);
  assert.equal(ticketDossier.escalationsTruncated, false);
  const grantUrl = '/api/crm/customer-portal/grant';
  assert.equal((await get('/api/customer-portal', portal)).customer, null);
  await get('/api/sales', portal, 403);
  await get('/api/crm/service-tickets', portal, 403);
  const grantedPortal = await post(crmManager, grantUrl, { version: 0, partnerId: customerId, reason: 'Vínculo da conta sintética' });
  assert.equal(grantedPortal.statusCode, 200, grantedPortal.payload);
  const portalResult = await get('/api/customer-portal?partnerId=' + partner.id, portal);
  assert.equal(portalResult.customer.id, customerId);
  assert.ok(portalResult.orders.some(order => order.id === saleForLoad.id));
  assert.ok(!portalResult.orders.some(order => order.id === domesticId));
  const portalOrderPath = `/api/customer-portal/orders/${saleForLoad.id}`;
  const portalPageResponse = await app.inject({ url: '/api/customer-portal?limit=1', headers: { cookie: portal } });
  assert.equal(portalPageResponse.statusCode, 200, portalPageResponse.payload);
  assert.equal(portalPageResponse.headers['cache-control'], 'private, no-store');
  const portalPage = portalPageResponse.json();
  assert.equal(portalPage.orders.length, 1);
  assert.equal(portalPage.tickets.length, 1);
  const portalNextPage = await get(`/api/customer-portal?limit=1&ordersCursor=${portalPage.orders[0].id}`, portal);
  assert.ok(portalNextPage.orders.every(order => order.id !== portalPage.orders[0].id));
  assert.deepEqual(portalNextPage.tickets, portalPage.tickets);
  assert.equal((await get(`/api/customer-portal?ordersCursor=${domesticId}`, portal, 400)).code, 'CRM_PORTAL_INVALID_CURSOR');
  const portalOrder = await app.inject({ url: portalOrderPath, headers: { cookie: portal } });
  assert.equal(portalOrder.statusCode, 200, portalOrder.payload);
  assert.equal(portalOrder.headers['cache-control'], 'private, no-store');
  assert.equal(portalOrder.json().order.id, saleForLoad.id);
  assert.ok(portalOrder.json().order.lastShipmentAt);
  assert.ok(portalOrder.json().order.items.some(row => BigInt(row.shippedQuantity) > 0n));
  assert.doesNotMatch(portalOrder.payload, /lotCode|positionId|allocationId|journal|customerPartner/);
  await get(`/api/customer-portal/orders/${domesticId}`, portal, 404);
  await get(portalOrderPath, crmManager, 403);
  const portalTicket = portalResult.tickets.find(row => row.id === ticket.id);
  assert.equal(portalTicket.salesOrderId, saleForLoad.id);
  assert.equal(portalTicket.description, undefined);
  const revokedPortal = await post(crmManager, grantUrl, { version: grantedPortal.json().grant.version, partnerId: null, reason: 'Encerrar acesso piloto' });
  assert.equal(revokedPortal.statusCode, 200, revokedPortal.payload);
  assert.deepEqual((await get('/api/customer-portal', portal)).orders, []);
  await get(portalOrderPath, portal, 404);

  const packetUrl = '/api/fiscal/transport/loads/' + stagedLoad.json().load.id + '/packet';
  await get(packetUrl, dispatcher, 403);
  const pendingPacket = (await get(packetUrl, transportFiscalReviewer)).packet;
  assert.equal(pendingPacket.ready, false);
  assert.ok(pendingPacket.issues.some(issue => issue.code === 'MISSING_PREVIEW'));
  for (const sourceTransportId of transportIds) for (const model of ['CTE', 'MDFE']) {
    const preview = await post(transportFiscalPreparer, transportFiscalUrl + '/previews', {
      transportId: sourceTransportId, model, reason: 'Preparar dossiê interno da carga',
    });
    assert.equal(preview.statusCode, 201, preview.payload);
    const approved = await post(transportFiscalReviewer, transportFiscalUrl + '/previews/' + preview.json().preview.id + '/review', {
      decision: 'APPROVED', reason: 'Transporte conferido para o dossiê',
    });
    assert.equal(approved.statusCode, 200, approved.payload);
  }
  const completePacket = (await get(packetUrl, transportFiscalReviewer)).packet;
  assert.equal(completePacket.ready, true);
  assert.deepEqual(completePacket.shipments.map(row => row.transportId), transportIds);

  const corridorBase = '/api/localization/cross-border';
  const corridorSources = await get(corridorBase + '/sources', controller);
  assert.ok(corridorSources.sources.some(source => source.sourceId === saleForLoad.id && source.partnerCountry === 'PT'));
  const corridorDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const corridorInput = { sourceKind: 'sales', sourceId: saleForLoad.id, businessDate: corridorDate };
  const crossBorder = await post(controller, corridorBase + '/preflight', corridorInput);
  assert.equal(crossBorder.statusCode, 200, crossBorder.payload);
  assert.equal(crossBorder.json().preflight.ready, true);
  assert.equal(crossBorder.json().preflight.endpoints.origin.country, 'BR');
  assert.equal(crossBorder.json().preflight.endpoints.destination.country, 'PT');
  assert.equal((await post(requester, corridorBase + '/preflight', corridorInput)).statusCode, 403);
  const evidenceBase = corridorBase + '/evidence';
  const capturedExchange = await post(controller, evidenceBase, { ...corridorInput, reason: 'Registrar conferência da venda transfronteiriça' });
  assert.equal(capturedExchange.statusCode, 201, capturedExchange.payload);
  const savedEvidencePath = evidenceBase + '/' + capturedExchange.json().record.id;
  await get(savedEvidencePath + '/export', controller, 409);
  const exchangeComparisonPath = savedEvidencePath + '/comparison';
  await get(exchangeComparisonPath, requester, 403);
  const exchangeComparison = await get(exchangeComparisonPath, localAccountingManager);
  assert.deepEqual(exchangeComparison, {
    schemaVersion: 1, evidenceId: capturedExchange.json().record.id, reviewStatus: 'DRAFT', capturedReady: true,
    comparisonStatus: 'MATCHED', currentReady: true, currentIssues: [], changedSections: [], canApprove: true,
  });
  const exchangeComparisonDownload = await app.inject({
    url: exchangeComparisonPath + '?download=1', headers: { cookie: localAccountingManager },
  });
  assert.equal(exchangeComparisonDownload.statusCode, 200, exchangeComparisonDownload.payload);
  assert.equal(exchangeComparisonDownload.headers['content-disposition'], 'attachment; filename="comparacao-evidencia-brasil-portugal.json"');
  assert.equal(exchangeComparisonDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(exchangeComparisonDownload.json(), exchangeComparison);
  const detailedExchangePath = exchangeComparisonPath + '?details=1';
  const detailedExchange = await get(detailedExchangePath, localAccountingManager);
  assert.deepEqual(detailedExchange, { ...exchangeComparison, detail: { changes: [], addedIssues: [], removedIssues: [] } });
  assert.deepEqual(await get(`${detailedExchangePath}&download=1`, localAccountingManager), detailedExchange);
  const reviewedExchange = await post(localAccountingManager, savedEvidencePath + '/review', { decision: 'approve', reason: 'Cadastro e operação conferidos' });
  assert.equal(reviewedExchange.statusCode, 200, reviewedExchange.payload);
  assert.equal(reviewedExchange.json().record.status, 'APPROVED');
  assert.equal((await get(exchangeComparisonPath, localAccountingManager)).canApprove, false);
  const approvedExchange = await get(`${evidenceBase}?status=APPROVED`, controller);
  assert.ok(approvedExchange.records.some(row => row.id === capturedExchange.json().record.id));
  assert.ok(approvedExchange.records.every(row => row.status === 'APPROVED'));
  const exchangeRegistryPath = `${evidenceBase}/export?status=APPROVED`;
  await get(exchangeRegistryPath, requester, 403);
  const exchangeRegistry = await app.inject({ url: exchangeRegistryPath, headers: { cookie: controller } });
  assert.equal(exchangeRegistry.statusCode, 200, exchangeRegistry.payload);
  assert.equal(exchangeRegistry.headers['content-disposition'], 'attachment; filename="fila-evidencias-brasil-portugal.json"');
  assert.equal(exchangeRegistry.headers['cache-control'], 'private, no-store');
  const exchangeMetadata = approvedExchange.records.map(({ id, status, createdAt, reviewedAt }) => ({ id, status, createdAt, reviewedAt }));
  assert.deepEqual(exchangeRegistry.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, records: exchangeMetadata,
    truncated: approvedExchange.truncated, summary: approvedExchange.summary });
  const exchangeFilters = { status: 'APPROVED', sourceKind: 'sales', sourceId: saleForLoad.id, businessFrom: corridorDate, businessTo: corridorDate,
    evidenceId: capturedExchange.json().record.id, readiness: 'READY' };
  const exchangeQuery = new URLSearchParams(exchangeFilters);
  const scopedExchange = await get(`${evidenceBase}?${exchangeQuery}`, controller);
  assert.deepEqual(scopedExchange.records.map(row => row.id), [capturedExchange.json().record.id]);
  assert.deepEqual(scopedExchange.summary, [{ status: 'APPROVED', ready: true, count: '1' }]);
  const exchangeReviewDay = scopedExchange.records[0].reviewedAt.slice(0, 10);
  const datedReviewQuery = `${exchangeQuery}&reviewedFrom=${exchangeReviewDay}&reviewedTo=${exchangeReviewDay}`;
  assert.deepEqual(await get(`${evidenceBase}?${datedReviewQuery}`, controller), scopedExchange);
  const datedReviewFile = await get(`${evidenceBase}/export?${datedReviewQuery}`, controller);
  assert.equal(datedReviewFile.filters.reviewedFrom, exchangeReviewDay);
  assert.deepEqual(datedReviewFile.summary, scopedExchange.summary);
  assert.deepEqual(await get(`${evidenceBase}?${exchangeQuery}&asOf=${exchangeReviewDay}`, controller), scopedExchange);
  const historicalExchange = await get(`${evidenceBase}/export?${exchangeQuery}&asOf=2000-01-01`, controller);
  assert.deepEqual(historicalExchange.filters, { ...exchangeFilters, asOf: '2000-01-01' });
  assert.deepEqual(historicalExchange.records, []);
  assert.deepEqual(historicalExchange.summary, []);
  const capturedCorridor = scopedExchange.records[0].snapshot;
  const capturedCountries = { partnerId: capturedCorridor.partner.id, originCountry: capturedCorridor.endpoints.origin.country,
    destinationCountry: capturedCorridor.endpoints.destination.country };
  const capturedCorridorQuery = `${exchangeQuery}&${new URLSearchParams(capturedCountries)}`;
  assert.deepEqual(await get(`${evidenceBase}?${capturedCorridorQuery}`, controller), scopedExchange);
  const corridorEvidenceFile = await get(`${evidenceBase}/export?${capturedCorridorQuery}`, controller);
  assert.deepEqual(corridorEvidenceFile.filters, { ...exchangeFilters, ...capturedCountries });
  assert.deepEqual(corridorEvidenceFile.summary, scopedExchange.summary);
  const exchangeCurrencyQuery = `${capturedCorridorQuery}&currency=${capturedCorridor.source.currency}`;
  const exchangeAmounts = await get(`${evidenceBase}?${exchangeCurrencyQuery}`, controller);
  assert.deepEqual(exchangeAmounts.amountSummary, [{ currency: capturedCorridor.source.currency,
    captureCount: '1', valuedCount: '1', capturedTotalMinor: capturedCorridor.source.totalMinor }]);
  assert.deepEqual((await get(`${evidenceBase}/export?${exchangeCurrencyQuery}`, controller)).amountSummary, exchangeAmounts.amountSummary);
  assert.deepEqual(await get(`${evidenceBase}/export?${exchangeQuery}`, controller), {
    schemaVersion: 1, filters: exchangeFilters, records: exchangeMetadata.filter(row => row.id === capturedExchange.json().record.id), truncated: false,
    summary: scopedExchange.summary,
  });
  const pagedExchangeQuery = `${exchangeQuery}&limit=1`;
  const exchangePage = await get(`${evidenceBase}?${pagedExchangeQuery}`, controller);
  assert.equal(exchangePage.nextCursor, null);
  assert.deepEqual(exchangePage.records, scopedExchange.records);
  const exchangePageExport = await get(`${evidenceBase}/export?${pagedExchangeQuery}`, controller);
  assert.equal(exchangePageExport.filters.limit, 1);
  assert.equal(exchangePageExport.nextCursor, null);
  assert.deepEqual(exchangePageExport.summary, scopedExchange.summary);
  const summarizedExchange = await get(`${evidenceBase}?${pagedExchangeQuery}&summarizeIssues=1`, controller);
  assert.deepEqual(summarizedExchange, { ...exchangePage, issueSummary: [] });
  assert.deepEqual(await get(`${evidenceBase}/export?${pagedExchangeQuery}&summarizeIssues=1`, controller), {
    ...exchangePageExport, filters: { ...exchangePageExport.filters, summarizeIssues: '1' }, issueSummary: [],
  });
  assert.equal((await get(`${evidenceBase}?${pagedExchangeQuery}&cursor=invalid`, controller, 400)).code,
    'INVALID_CROSS_BORDER_EVIDENCE_CURSOR');
  assert.ok(!(await get(`${evidenceBase}?status=DRAFT`, controller)).records.some(row => row.id === capturedExchange.json().record.id));
  assert.equal((await get(`${evidenceBase}?status=INVALID`, controller, 400)).code, 'INVALID_CROSS_BORDER_EVIDENCE_STATUS');
  await get(`${evidenceBase}?status=APPROVED`, requester, 403);
  const exportedExchange = await get(savedEvidencePath + '/export', controller);
  assert.equal(exportedExchange.kind, 'INTERNAL_BR_PT_REVIEW_EVIDENCE');
  assert.equal(exportedExchange.record.snapshot.source.id, saleForLoad.id);

  const lotStockBase = '/api/stock/production-lots';
  const lotSelection = { sku: 'KIT', lotCode: 'LOTE-KIT-01' };
  const lotQuery = lotStockBase + '?' + new URLSearchParams(lotSelection);
  const beforeLotStock = (await get(lotQuery, warehouse)).lot;
  assert.equal(beforeLotStock.status, 'UNVERIFIED');
  assert.equal(beforeLotStock.quantity, null);
  const lotQueuePath = `${lotStockBase}/queue?sku=KIT`;
  await get(lotQueuePath, planner, 403);
  const { lots: uncountedLots } = await get(`${lotQueuePath}&status=UNVERIFIED`, warehouse);
  assert.equal(uncountedLots.find(row => row.lotCode === lotSelection.lotCode).quantity, null);
  const countedLot = await post(controller, lotStockBase, { ...lotSelection, action: 'initialize', quantity: 1, reason: 'Uma unidade localizada na contagem' });
  assert.equal(countedLot.statusCode, 200, countedLot.payload);
  assert.equal(countedLot.json().lot.quantity, '1');
  assert.equal(countedLot.json().lot.onHand, beforeLotStock.onHand);
  const countedLotQueue = await get(`${lotQueuePath}&status=TRACKED`, warehouse);
  const { lots: countedLots } = countedLotQueue;
  assert.equal(countedLots.find(row => row.lotCode === lotSelection.lotCode).quantity, '1');
  const lotQueueExportPath = `${lotStockBase}/queue/export?sku=KIT&status=TRACKED`;
  await get(lotQueueExportPath, planner, 403);
  const lotQueueFile = await app.inject({ url: lotQueueExportPath, headers: { cookie: warehouse } });
  assert.equal(lotQueueFile.statusCode, 200, lotQueueFile.payload);
  assert.equal(lotQueueFile.headers['content-disposition'], 'attachment; filename="fila-saldos-lotes-producao.json"');
  assert.equal(lotQueueFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(lotQueueFile.json(), { schemaVersion: 1, filters: { sku: 'KIT', status: 'TRACKED', reversalStatus: null, limit: 100 }, ...countedLotQueue });
  const lotOrderId = countedLots.find(row => row.lotCode === lotSelection.lotCode).productionOrderId;
  const exactLotQueueFilters = { sku: 'KIT', status: 'TRACKED', lotCode: lotSelection.lotCode.toLowerCase(), productionOrderId: lotOrderId };
  const exactLotQueueQuery = new URLSearchParams(exactLotQueueFilters);
  const exactLotQueue = await get(`${lotStockBase}/queue?${exactLotQueueQuery}`, warehouse);
  assert.deepEqual(exactLotQueue.lots.map(row => row.lotCode), [lotSelection.lotCode]);
  assert.deepEqual(await get(`${lotStockBase}/queue/export?${exactLotQueueQuery}`, warehouse), {
    schemaVersion: 1, filters: { ...exactLotQueueFilters, lotCode: lotSelection.lotCode, reversalStatus: null, limit: 100 }, ...exactLotQueue,
  });
  const afterTrackedLot = encodeURIComponent(`1/${exactLotQueue.lots[0].reportId}`);
  const laterLotPage = await get(`${lotStockBase}/queue?${exactLotQueueQuery}&cursor=${afterTrackedLot}`, warehouse);
  assert.deepEqual(laterLotPage, { lots: [], truncated: false, nextCursor: null });
  const lotPosition = (await get('/api/stock', warehouse)).positions.find(position => position.sku === 'KIT');
  assert.equal(lotPosition.lotTracked, 1);
  const lotSale = await post(seller, '/api/sales', { customerId, items: [{ sku: 'KIT', quantity: 1, unitPriceMinor: 2000 }] });
  assert.equal(lotSale.statusCode, 201, lotSale.payload);
  const lotSalePath = `/api/sales/${lotSale.json().order.id}/actions`;
  assert.equal((await post(salesManager, `${lotSalePath}/confirm`, {})).statusCode, 200);
  const allocationLine = { sku: 'KIT', positionId: 'principal', quantity: 1 };
  const allocateLot = allocationId => post(warehouse, `${lotSalePath}/allocate`, {
    allocationId, items: [{ ...allocationLine, lotCode: lotSelection.lotCode.toLowerCase() }],
  });
  const heldLot = await allocateLot('KIT-RES-1');
  assert.equal(heldLot.statusCode, 200, heldLot.payload);
  assert.equal(heldLot.json().order.allocations[0].items[0].lotCode, lotSelection.lotCode);
  const reservedLot = (await get(lotQuery, warehouse)).lot;
  assert.equal(reservedLot.lotReserved, '1');
  assert.equal(reservedLot.lotAvailable, '0');
  const protectedLot = await post(warehouse, lotStockBase, { ...lotSelection, action: 'issue', quantity: 1, reason: 'Tentar baixa de saldo reservado' });
  assert.equal(protectedLot.statusCode, 409, protectedLot.payload);
  const releasedLot = await post(warehouse, `${lotSalePath}/release`, {
    releaseId: 'KIT-LIB-1', reason: 'Replanejar expedição', items: [{ ...allocationLine, allocationId: 'KIT-RES-1' }],
  });
  assert.equal(releasedLot.statusCode, 200, releasedLot.payload);
  assert.equal((await get(lotQuery, warehouse)).lot.lotAvailable, '1');
  assert.equal((await allocateLot('KIT-RES-2')).statusCode, 200);
  const shipment = {
    shipmentId: 'KIT-EXP-1', items: [{ ...allocationLine, allocationId: 'KIT-RES-2' }],
  };
  const lotQualityPath = '/api/quality/production-lots';
  const qualityBlocked = await post(inspector, lotQualityPath, { ...lotSelection, action: 'hold', inspectionId: inspected.id, reason: 'Revisão da inspeção' });
  assert.equal(qualityBlocked.statusCode, 200, qualityBlocked.payload);
  const holdId = qualityBlocked.json().lot.qualityHold.id;
  assert.equal((await post(warehouse, `${lotSalePath}/ship`, shipment)).statusCode, 409);
  const qualityRelease = await post(qualityManager, lotQualityPath, { ...lotSelection, action: 'release', holdId, reason: 'Ação corretiva verificada' });
  assert.equal(qualityRelease.statusCode, 200, qualityRelease.payload);
  assert.equal(qualityRelease.json().lot.qualityHold, null);
  assert.equal((await get(`${lotQualityPath}?${new URLSearchParams(lotSelection)}`, inspector)).holds[0].id, holdId);
  const dispatchPackingPath = `/api/sales/${lotSale.json().order.id}/dispatch-packing`;
  const verifiedPacking = await post(warehouse, dispatchPackingPath, {
    ...shipment, reference: 'CHECK-KIT-01', reason: 'Volumes e lote conferidos antes da saída',
  });
  assert.equal(verifiedPacking.statusCode, 201, verifiedPacking.payload);
  assert.equal(verifiedPacking.json().plan.items[0].lotCode, lotSelection.lotCode);
  assert.deepEqual((await get(`${dispatchPackingPath}?status=VERIFIED`, warehouse)).plans.map(row => row.id), [verifiedPacking.json().plan.id]);
  const shippedLot = await post(warehouse, `${lotSalePath}/ship`, shipment);
  assert.equal(shippedLot.statusCode, 200, shippedLot.payload);
  assert.equal(shippedLot.json().order.shipments[0].items[0].lotCode, lotSelection.lotCode);
  assert.equal(shippedLot.json().order.shipments[0].dispatchPackingId, verifiedPacking.json().plan.id);
  const packingPlans = await get(dispatchPackingPath, warehouse);
  assert.equal(packingPlans.plans[0].status, 'SHIPPED');
  const packingPlanExportPath = `${dispatchPackingPath}/export`;
  await get(packingPlanExportPath, requester, 403);
  const packingPlanFile = await app.inject({ url: packingPlanExportPath, headers: { cookie: warehouse } });
  assert.equal(packingPlanFile.statusCode, 200, packingPlanFile.payload);
  assert.equal(packingPlanFile.headers['content-disposition'], 'attachment; filename="conferencias-embalagem-expedicao.json"');
  assert.equal(packingPlanFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(packingPlanFile.json(), { schemaVersion: 1, saleId: lotSale.json().order.id, ...packingPlans });
  const packingFilters = { status: 'SHIPPED', shipmentId: shipment.shipmentId, reference: 'check-kit' };
  const packingQuery = new URLSearchParams(packingFilters);
  const matchingPacking = await get(`${dispatchPackingPath}?${packingQuery}`, warehouse);
  assert.deepEqual(matchingPacking.plans.map(row => row.id), [verifiedPacking.json().plan.id]);
  assert.deepEqual(await get(`${packingPlanExportPath}?${packingQuery}`, warehouse), {
    schemaVersion: 1, saleId: lotSale.json().order.id, filters: packingFilters, ...matchingPacking,
  });
  const itemPackingFilters = { ...packingFilters, sku: 'KIT', lotCode: lotSelection.lotCode };
  const itemPackingQuery = new URLSearchParams({ ...itemPackingFilters, limit: '1' });
  const itemPacking = await get(`${dispatchPackingPath}?${itemPackingQuery}`, warehouse);
  assert.deepEqual(itemPacking.plans, matchingPacking.plans);
  assert.equal(itemPacking.filteredCount, '1');
  assert.deepEqual(await get(`${packingPlanExportPath}?${itemPackingQuery}`, warehouse), {
    schemaVersion: 1, saleId: lotSale.json().order.id, filters: { ...itemPackingFilters, limit: 1 }, ...itemPacking,
  });
  const afterMatchingPacking = `${packingQuery}&limit=1&cursor=${verifiedPacking.json().plan.id}`;
  const laterPacking = await get(`${dispatchPackingPath}?${afterMatchingPacking}`, warehouse);
  assert.deepEqual(laterPacking, { filteredCount: '1', plans: [], nextCursor: null, truncated: false });
  assert.deepEqual((await get(`${dispatchPackingPath}?${new URLSearchParams({ ...packingFilters, status: 'VERIFIED' })}`, warehouse)).plans, []);
  assert.deepEqual((await get(`${dispatchPackingPath}?${new URLSearchParams({ ...packingFilters, shipmentId: 'KIT-EXP' })}`, warehouse)).plans, []);
  assert.equal((await get(`${dispatchPackingPath}?status=OPEN`, warehouse, 400)).code, 'INVALID_DISPATCH_PACKING_STATUS');
  const lotPackagesPath = `/api/sales/${lotSale.json().order.id}/shipments/KIT-EXP-1/packages`;
  const packagedItem = { sku: 'KIT', lotCode: lotSelection.lotCode, quantity: 1 };
  assert.deepEqual((await get(lotPackagesPath, warehouse)).remainingItems, [packagedItem]);
  const packedLot = await post(warehouse, lotPackagesPath, { reference: 'KIT-VOL-01', kind: 'BOX', reason: 'Volume conferido', items: [packagedItem] });
  assert.equal(packedLot.statusCode, 201, packedLot.payload);
  assert.equal(packedLot.json().package.items[0].lotCode, lotSelection.lotCode);
  const packedShipment = await get(lotPackagesPath, warehouse);
  assert.deepEqual(packedShipment.remainingItems, []);
  const packagesExportPath = `${lotPackagesPath}/export`;
  await get(packagesExportPath, requester, 403);
  const packagesDownload = await app.inject({ url: packagesExportPath, headers: { cookie: warehouse } });
  assert.equal(packagesDownload.statusCode, 200, packagesDownload.payload);
  assert.equal(packagesDownload.headers['content-disposition'], 'attachment; filename="embalagens-expedicao.json"');
  assert.equal(packagesDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(packagesDownload.json(), { schemaVersion: 1, saleId: lotSale.json().order.id, shipmentId: 'KIT-EXP-1', ...packedShipment });
  const packagePageQuery = `?${new URLSearchParams({ cursor: packedLot.json().package.id, limit: '1' })}`;
  const packagePage = await get(`${lotPackagesPath}${packagePageQuery}`, warehouse);
  assert.deepEqual(packagePage, { ...packedShipment, packages: [] });
  assert.deepEqual(await get(`${packagesExportPath}${packagePageQuery}`, warehouse), { ...packagesDownload.json(), ...packagePage });
  const shipmentDossierPath = `/api/sales/${lotSale.json().order.id}/shipments/KIT-EXP-1/export`;
  await get(shipmentDossierPath, requester, 403);
  const shipmentDossierDownload = await app.inject({ url: shipmentDossierPath, headers: { cookie: warehouse } });
  assert.equal(shipmentDossierDownload.statusCode, 200, shipmentDossierDownload.payload);
  assert.equal(shipmentDossierDownload.headers['content-disposition'], 'attachment; filename="dossie-expedicao.json"');
  assert.equal(shipmentDossierDownload.headers['cache-control'], 'private, no-store');
  const shipmentHistory = shippedLot.json().order.timeline.find(event => event.action === 'ship' && event.targetId === 'KIT-EXP-1');
  const { actorId: dispatchActorId, role: dispatchRole, occurredAt: dispatchOccurredAt } = shipmentHistory;
  assert.deepEqual(shipmentDossierDownload.json(), { schemaVersion: 1, saleId: lotSale.json().order.id,
    shipment: { ...shippedLot.json().order.shipments[0], dispatch: { actorId: dispatchActorId, role: dispatchRole, occurredAt: dispatchOccurredAt } },
    packaging: packedShipment,
  });
  const packedTwice = await post(warehouse, lotPackagesPath, { reference: 'KIT-VOL-02', kind: 'BOX', reason: 'Excesso de unidades conferidas', items: [packagedItem] });
  assert.equal(packedTwice.statusCode, 409, packedTwice.payload);
  const depletedLot = (await get(lotQuery, warehouse)).lot;
  assert.equal(depletedLot.quantity, '0');
  assert.equal(depletedLot.lotReserved, '0');
  assert.equal(BigInt(depletedLot.onHand), BigInt(beforeLotStock.onHand) - 1n);
  const invoicedLot = await post(billing, `${lotSalePath}/invoice`, {
    invoiceId: 'KIT-FAT-1', items: [{ shipmentId: 'KIT-EXP-1', sku: 'KIT', quantity: 1 }],
  });
  assert.equal(invoicedLot.statusCode, 200, invoicedLot.payload);
  const billingCoveragePath = shipmentDossierPath.replace(/\/export$/, '/billing-coverage');
  await get(billingCoveragePath, requester, 403);
  const billingCoverage = await get(billingCoveragePath, billing);
  assert.deepEqual(billingCoverage.items, [{ sku: 'KIT', shippedQuantity: '1', billedQuantity: '1', returnedQuantity: '0',
    unbilledQuantity: '0', status: 'BILLED' }]);
  assert.deepEqual(billingCoverage.invoices.map(row => row.id), ['KIT-FAT-1']);
  const billingCoverageFile = await app.inject({ url: `${billingCoveragePath}?download=1`, headers: { cookie: warehouse } });
  assert.equal(billingCoverageFile.headers['content-disposition'], 'attachment; filename="cobertura-faturamento-expedicao.json"');
  assert.deepEqual(billingCoverageFile.json(), billingCoverage);
  const billedShipmentQuery = '?sku=KIT&billingStatus=BILLED';
  const billedShipmentCoverage = await get(`${billingCoveragePath}${billedShipmentQuery}`, billing);
  assert.deepEqual(billedShipmentCoverage, { ...billingCoverage, filteredCount: '1', filters: { sku: 'KIT', billingStatus: 'BILLED' } });
  assert.deepEqual(await get(`${billingCoveragePath}${billedShipmentQuery}&download=1`, warehouse), billedShipmentCoverage);
  const returnPayload = { returnId: 'KIT-DEV-1', invoiceId: 'KIT-FAT-1', reason: 'Devolução de unidade conferida',
    items: [{ ...allocationLine, shipmentId: 'KIT-EXP-1', lotCode: lotSelection.lotCode }] };
  assert.equal((await post(warehouse, `${lotSalePath}/return`, returnPayload)).statusCode, 400);
  const lotInspectionReference = 'CONFERENCIA-DEV-01';
  const returnedLot = await post(warehouse, `${lotSalePath}/return`, { ...returnPayload, lotInspectionReference });
  assert.equal(returnedLot.statusCode, 200, returnedLot.payload);
  assert.equal(returnedLot.json().order.returns[0].lotInspectionReference, lotInspectionReference);
  const restoredLot = (await get(lotQuery, warehouse)).lot;
  assert.equal(restoredLot.lotAvailable, '1');
  assert.ok(restoredLot.events.some(event => event.action === 'sale_return'));
  const transferPath = '/api/stock/transfers';
  const receivingWarehouse = await login('horizonte-mg-warehouse');
  const trackedTransferItem = { ...lotSelection, quantity: 1 };
  const trackedTransfer = await post(warehouse, transferPath, {
    destinationBranchId: 'horizonte-mg', reference: 'MT-LOTE-01', reason: 'Transferência de unidade identificada', items: [trackedTransferItem],
  });
  assert.equal(trackedTransfer.statusCode, 201, trackedTransfer.payload);
  const trackedTransferId = trackedTransfer.json().transfer.id;
  const trackedTransferPath = `${transferPath}/${trackedTransferId}/actions`;
  assert.ok((await get(`${transferPath}?status=DRAFT`, warehouse)).transfers.some(row => row.id === trackedTransferId));
  assert.ok(!(await get(`${transferPath}?status=DRAFT`, receivingWarehouse)).transfers.some(row => row.id === trackedTransferId));
  assert.equal((await get(`${transferPath}?direction=INBOUND&limit=1&cursor=${trackedTransferId}`, receivingWarehouse, 400)).code,
    'INVALID_STOCK_TRANSFER_CURSOR');
  const hiddenDrafts = await get(`${transferPath}/export?status=DRAFT`, receivingWarehouse);
  assert.ok(!hiddenDrafts.transfers.some(row => row.id === trackedTransferId));
  const trackedDispatch = await post(warehouse, `${trackedTransferPath}/dispatch`, { reason: 'Unidade despachada com identificação' });
  assert.equal(trackedDispatch.statusCode, 200, trackedDispatch.payload);
  assert.equal((await get(lotQuery, warehouse)).lot.quantity, '0');
  const inTransitQuery = 'minTransitHours=0&direction=INBOUND&reference=MT-LOTE-01&limit=1';
  const inTransitPage = await get(`${transferPath}?${inTransitQuery}`, receivingWarehouse);
  assert.deepEqual(inTransitPage.transfers.map(row => row.id), [trackedTransferId]);
  assert.equal(inTransitPage.total, '1');
  assert.deepEqual(await get(`${transferPath}/export?${inTransitQuery}`, receivingWarehouse), {
    schemaVersion: 1, filters: { status: null, reference: 'MT-LOTE-01', direction: 'INBOUND', minTransitHours: 0, limit: 1 }, ...inTransitPage,
  });
  const trackedReceipt = await post(receivingWarehouse, `${trackedTransferPath}/receive`, {
    receiptReference: 'CONF-LOTE-01', reason: 'Recebimento de unidade identificada', items: [trackedTransferItem],
  });
  assert.equal(trackedReceipt.statusCode, 200, trackedReceipt.payload);
  const receivedTransfers = await get(`${transferPath}?status=RECEIVED`, receivingWarehouse);
  assert.ok(receivedTransfers.transfers.some(row => row.id === trackedTransferId));
  assert.ok(receivedTransfers.transfers.every(row => row.status === 'RECEIVED'));
  const transferSnapshot = receivedTransfers.transfers.find(row => row.id === trackedTransferId);
  const transferLastEvent = transferSnapshot.history.at(-1).occurredAt;
  const transferCutoff = new Date(transferLastEvent).toISOString().slice(0, 10);
  const historicalTransferQuery = new URLSearchParams({ asOf: transferCutoff, reference: 'MT-LOTE-01' });
  const historicalTransfer = await get(`${transferPath}?${historicalTransferQuery}`, receivingWarehouse);
  assert.deepEqual(historicalTransfer.transfers, [transferSnapshot]);
  assert.equal(historicalTransfer.total, '1');
  assert.deepEqual(await get(`${transferPath}/export?${historicalTransferQuery}`, receivingWarehouse), {
    schemaVersion: 1, filters: { status: null, asOf: transferCutoff, reference: 'MT-LOTE-01' }, ...historicalTransfer,
  });
  assert.deepEqual(await get(`${transferPath}/${trackedTransferId}/export?asOf=${transferCutoff}`, receivingWarehouse), {
    schemaVersion: 1, asOf: transferCutoff, transfer: transferSnapshot,
  });
  const beforeTransfer = new Date(Date.parse(transferSnapshot.createdAt.slice(0, 10)) - 86400000).toISOString().slice(0, 10);
  await get(`${transferPath}/${trackedTransferId}/export?asOf=${beforeTransfer}`, receivingWarehouse, 404);
  assert.equal((await get(`${transferPath}?status=INVALID`, warehouse, 400)).code, 'INVALID_STOCK_TRANSFER_STATUS');
  await get(`${transferPath}?status=RECEIVED`, requester, 403);
  const transferExportPath = `${transferPath}/export?status=RECEIVED`;
  await get(transferExportPath, requester, 403);
  const transferDownload = await app.inject({ url: transferExportPath, headers: { cookie: receivingWarehouse } });
  assert.equal(transferDownload.statusCode, 200, transferDownload.payload);
  assert.equal(transferDownload.headers['content-disposition'], 'attachment; filename="transferencias-estoque.json"');
  assert.equal(transferDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(transferDownload.json(), { schemaVersion: 1, filters: { status: 'RECEIVED' }, ...receivedTransfers });
  const inboundTransferQuery = 'status=RECEIVED&direction=INBOUND&reference=MT-LOTE-01&limit=1';
  const inboundTransfers = await get(`${transferPath}?${inboundTransferQuery}`, receivingWarehouse);
  assert.equal(inboundTransfers.total, '1');
  assert.equal(inboundTransfers.nextCursor, null);
  assert.deepEqual(inboundTransfers.transfers.map(row => row.id), [trackedTransferId]);
  assert.deepEqual(await get(`${transferPath}/export?${inboundTransferQuery}`, receivingWarehouse), {
    schemaVersion: 1, filters: { status: 'RECEIVED', reference: 'MT-LOTE-01', limit: 1, direction: 'INBOUND' }, ...inboundTransfers,
  });
  const custody = await get('/api/stock/transferred-lots', receivingWarehouse);
  const filteredCustody = await get('/api/stock/transferred-lots?sku=kit', receivingWarehouse);
  assert.deepEqual(filteredCustody.lots, custody.lots.filter(row => row.sku === 'KIT'));
  const custodyClassQuery = '?sku=KIT&expiryStatus=WITHOUT_EXPIRY&qualityStatus=CLEAR&summary=1';
  const classifiedCustody = await get(`/api/stock/transferred-lots${custodyClassQuery}`, receivingWarehouse);
  assert.ok(classifiedCustody.lots.some(row => row.lotCode === trackedTransferItem.lotCode));
  assert.ok(classifiedCustody.lots.every(row => row.expiryStatus === 'WITHOUT_EXPIRY' && !row.qualityHeld));
  const custodyClassFile = await get(`/api/stock/transferred-lots/export${custodyClassQuery}`, receivingWarehouse);
  assert.deepEqual(custodyClassFile, { schemaVersion: 1, filters: {
    sku: 'KIT', expiryStatus: 'WITHOUT_EXPIRY', qualityStatus: 'CLEAR', expiryDays: 30, summary: '1',
  }, ...classifiedCustody });
  assert.deepEqual((await get('/api/stock/transferred-lots?sku=SEM-CUSTODIA', receivingWarehouse)).lots, []);
  assert.equal((await get('/api/stock/transferred-lots?sku=%00', receivingWarehouse, 400)).code, 'INVALID_TRANSFERRED_LOT_CUSTODY_SKU');
  await get('/api/stock/transferred-lots?sku=KIT', requester, 403);
  const custodyLot = custody.lots.find(row => row.lotCode === lotSelection.lotCode);
  assert.equal(custodyLot.quantity, '1');
  assert.equal((await get('/api/stock', receivingWarehouse)).positions.find(item => item.sku === 'KIT').lotTracked, 1);
  const custodyReleasePath = '/api/stock/transferred-lots/releases';
  const custodyRequest = await post(receivingWarehouse, custodyReleasePath, {
    reportId: custodyLot.reportId, quantity: '1', evidenceReference: 'CONF-GERAL-01', reason: 'Conferência para liberação física',
  });
  assert.equal(custodyRequest.statusCode, 201, custodyRequest.payload);
  const custodyApproval = await post(remoteController, `${custodyReleasePath}/${custodyRequest.json().release.id}/review`, {
    decision: 'approve', reason: 'Quantidade e ausência de validade conferidas',
  });
  assert.equal(custodyApproval.statusCode, 200, custodyApproval.payload);
  assert.equal(custodyApproval.json().release.status, 'APPROVED');
  const approvedCustodyReleases = await get(`${custodyReleasePath}?status=APPROVED`, remoteController);
  assert.ok(approvedCustodyReleases.releases.some(row => row.id === custodyApproval.json().release.id));
  assert.ok(approvedCustodyReleases.releases.every(row => row.status === 'APPROVED'));
  const releasesRegistryPath = `${custodyReleasePath}/export?status=APPROVED`;
  await get(releasesRegistryPath, requester, 403);
  const releasesRegistryFile = await app.inject({ url: releasesRegistryPath, headers: { cookie: remoteController } });
  assert.equal(releasesRegistryFile.statusCode, 200, releasesRegistryFile.payload);
  assert.equal(releasesRegistryFile.headers['content-disposition'], 'attachment; filename="liberacoes-custodia.json"');
  assert.equal(releasesRegistryFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(releasesRegistryFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedCustodyReleases });
  assert.ok(!(await get(`${custodyReleasePath}?status=PENDING`, receivingWarehouse)).releases.some(row => row.id === custodyApproval.json().release.id));
  assert.equal((await get(`${custodyReleasePath}?status=INVALID`, remoteController, 400)).code, 'INVALID_CUSTODY_RELEASE_STATUS');
  await get(`${custodyReleasePath}?status=APPROVED`, requester, 403);
  assert.equal((await get('/api/stock/transferred-lots', receivingWarehouse)).lots.length, 0);
  const custodyTracePath = `/api/stock/transferred-lots/trace?${new URLSearchParams(lotSelection)}`;
  await get(custodyTracePath, requester, 403);
  assert.equal((await get(custodyTracePath, warehouse)).lots.length, 0);
  const custodyTrace = await get(custodyTracePath, receivingWarehouse);
  const retainedCustodyTrace = custodyTrace.lots.find(row => row.reportId === custodyLot.reportId);
  assert.ok(retainedCustodyTrace, 'O histórico deve permanecer consultável após liberação integral');
  assert.equal(retainedCustodyTrace.originBranchId, 'horizonte-sp');
  assert.deepEqual([retainedCustodyTrace.receivedQuantity, retainedCustodyTrace.releasedQuantity, retainedCustodyTrace.protectedQuantity], ['1', '1', '0']);
  const custodyTraceExportPath = `/api/stock/transferred-lots/trace/export?${new URLSearchParams(lotSelection)}`;
  await get(custodyTraceExportPath, requester, 403);
  const custodyTraceDownload = await app.inject({ url: custodyTraceExportPath, headers: { cookie: receivingWarehouse } });
  assert.equal(custodyTraceDownload.statusCode, 200, custodyTraceDownload.payload);
  assert.equal(custodyTraceDownload.headers['content-disposition'], 'attachment; filename="rastreabilidade-lote-transferido.json"');
  assert.equal(custodyTraceDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(custodyTraceDownload.json(), { schemaVersion: 1, ...custodyTrace });
  const custodyOriginFilters = { originBranchId: retainedCustodyTrace.originBranchId, reportId: retainedCustodyTrace.reportId };
  const custodyOriginQuery = new URLSearchParams(custodyOriginFilters);
  const custodyOriginPage = await get(`${custodyTracePath}&${custodyOriginQuery}`, receivingWarehouse);
  assert.deepEqual(custodyOriginPage.filters, custodyOriginFilters);
  assert.deepEqual(custodyOriginPage.lots, [retainedCustodyTrace]);
  assert.deepEqual(await get(`${custodyTraceExportPath}&${custodyOriginQuery}`, receivingWarehouse), { schemaVersion: 1, ...custodyOriginPage });
  const custodyDispatchQuery = `${custodyOriginQuery}&reconcileDispatches=1`;
  const custodyDispatchTrace = await get(`${custodyTracePath}&${custodyDispatchQuery}`, receivingWarehouse);
  assert.deepEqual(custodyDispatchTrace.lots[0].dispatches.map(row => row.reconciliation), [
    { documentedReceivedQuantity: '1', custodyReceivedQuantity: '1', pendingReceiptQuantity: '0', issues: [] },
  ]);
  assert.deepEqual(await get(`${custodyTraceExportPath}&${custodyDispatchQuery}`, receivingWarehouse),
    { schemaVersion: 1, ...custodyDispatchTrace });
  const releasedCustodyPosition = (await get('/api/stock', receivingWarehouse)).positions.find(item => item.sku === 'KIT');
  assert.equal(releasedCustodyPosition.onHand, 1);
  assert.equal(releasedCustodyPosition.lotTracked ?? 0, 0);
  const expiration = await post(controller, `${lotStockBase}/expiry`, {
    ...lotSelection, expiresOn: '2000-01-01', reason: 'Validade registrada conforme identificação física',
  });
  assert.equal(expiration.statusCode, 200, expiration.payload);
  assert.equal(expiration.json().lot.expired, true);
  assert.equal(expiration.json().lot.lotAvailable, '0');
  const originBefore = (await stock()).onHand;
  const quantityAtDestination = async () => (await get('/api/stock', receivingWarehouse)).positions.find(item => item.sku === 'CAIXA')?.onHand ?? 0;
  const destinationBefore = await quantityAtDestination();
  const transferCreated = await post(warehouse, transferPath, {
    destinationBranchId: 'horizonte-mg', reference: 'MT-001', reason: 'Reposição da filial', items: [{ sku: 'CAIXA', quantity: 2 }],
  });
  assert.equal(transferCreated.statusCode, 201, transferCreated.payload);
  const transferId = transferCreated.json().transfer.id;
  const transferDossierPath = `${transferPath}/${transferId}/export`;
  assert.ok(!(await get(transferPath, receivingWarehouse)).transfers.some(item => item.id === transferId));
  await get(transferDossierPath, receivingWarehouse, 404);
  await get(transferDossierPath, requester, 403);
  const dispatchedTransfer = await post(warehouse, `${transferPath}/${transferId}/actions/dispatch`, { reason: 'Separado e despachado' });
  assert.equal(dispatchedTransfer.statusCode, 200, dispatchedTransfer.payload);
  assert.equal(dispatchedTransfer.json().transfer.status, 'IN_TRANSIT');
  assert.equal((await stock()).onHand, originBefore - 2);
  assert.equal(await quantityAtDestination(), destinationBefore);
  const firstReceipt = await post(receivingWarehouse, `${transferPath}/${transferId}/actions/receive`, {
    reason: 'Primeira unidade conferida', receiptReference: 'REC-MT-01', items: [{ sku: 'CAIXA', quantity: 1 }],
  });
  assert.equal(firstReceipt.statusCode, 200, firstReceipt.payload);
  assert.equal(firstReceipt.json().transfer.status, 'IN_TRANSIT');
  assert.deepEqual(firstReceipt.json().transfer.remainingItems, [{ sku: 'CAIXA', quantity: 1 }]);
  const transferDossier = await app.inject({ url: transferDossierPath, headers: { cookie: receivingWarehouse } });
  assert.equal(transferDossier.statusCode, 200, transferDossier.payload);
  assert.equal(transferDossier.headers['content-disposition'], 'attachment; filename="dossie-transferencia-estoque.json"');
  assert.equal(transferDossier.headers['cache-control'], 'private, no-store');
  assert.deepEqual(transferDossier.json(), { schemaVersion: 1, ...firstReceipt.json() });
  const transferFilters = { status: 'IN_TRANSIT', sku: 'CAIXA', reference: 'mt-001' };
  const transferQuery = new URLSearchParams(transferFilters);
  const filteredTransfers = await get(`${transferPath}?${transferQuery}`, receivingWarehouse);
  assert.deepEqual(filteredTransfers.transfers, [firstReceipt.json().transfer]);
  assert.deepEqual(await get(`${transferPath}/export?${transferQuery}`, receivingWarehouse), {
    schemaVersion: 1, filters: transferFilters, ...filteredTransfers,
  });
  assert.equal(await quantityAtDestination(), destinationBefore + 1);
  const receivedTransfer = await post(receivingWarehouse, `${transferPath}/${transferId}/actions/receive`, { reason: 'Volume conferido' });
  assert.equal(receivedTransfer.statusCode, 200, receivedTransfer.payload);
  assert.equal(receivedTransfer.json().transfer.status, 'RECEIVED');
  assert.equal(await quantityAtDestination(), destinationBefore + 2);
  const locationsPath = '/api/stock/locations';
  const address = await post(controller, locationsPath, { code: 'A-01', name: 'Prateleira A-01', zone: 'EXPEDICAO', reason: 'Cadastro do armazém' });
  assert.equal(address.statusCode, 201, address.payload);
  const addressId = address.json().location.id;
  const defaultAddress = { sku: 'CAIXA', locationId: addressId, reason: 'Destino padrão depois da conferência' };
  const foreignAddress = await post(receivingWarehouse, `${locationsPath}/assignments`, defaultAddress);
  assert.equal(foreignAddress.statusCode, 404, foreignAddress.payload);
  const openedAddressCount = await post(warehouse, countsUrl, { sku: 'CAIXA' });
  assert.equal(openedAddressCount.statusCode, 201, openedAddressCount.payload);
  const addressCountId = openedAddressCount.json().count.id;
  const assignedAddress = await post(warehouse, `${locationsPath}/assignments`, defaultAddress);
  assert.equal(assignedAddress.statusCode, 201, assignedAddress.payload);
  assert.equal(assignedAddress.json().assignment.locationCode, 'A-01');
  const addressCountPath = `${locationsPath}/count-review?sku=CAIXA&status=ASSIGNED_AFTER_OPENING`;
  await get(addressCountPath, requester, 403);
  const addressCountReview = await get(addressCountPath, warehouse);
  assert.deepEqual(addressCountReview.summary, [{ status: 'ASSIGNED_AFTER_OPENING', count: '1' }]);
  assert.equal(addressCountReview.counts[0].countId, addressCountId);
  assert.equal(addressCountReview.counts[0].openingAddress, null);
  assert.equal(addressCountReview.counts[0].currentAddress.locationCode, 'A-01');
  assert.equal(addressCountReview.counts[0].countResult, 'UNCOUNTED');
  assert.equal(addressCountReview.counts[0].countedQuantity, null);
  assert.equal(addressCountReview.counts[0].varianceQuantity, null);
  assert.deepEqual((await get(`${addressCountPath}&currentLocationCode=a-01&countResult=UNCOUNTED`, warehouse)).counts, addressCountReview.counts);
  assert.deepEqual((await get(`${addressCountPath}&openingLocationCode=A-01`, warehouse)).counts, []);
  const addressCountDownload = await app.inject({ url: `${addressCountPath}&download=1`, headers: { cookie: controller } });
  assert.equal(addressCountDownload.statusCode, 200, addressCountDownload.payload);
  assert.equal(addressCountDownload.headers['content-disposition'], 'attachment; filename="conferencia-enderecos-contagens.json"');
  assert.deepEqual(addressCountDownload.json(), addressCountReview);
  const closeAddressCount = await post(controller, `${countsUrl}/${addressCountId}/actions/reject`, { reason: 'Encerramento do cenário de conferência' });
  assert.equal(closeAddressCount.statusCode, 200, closeAddressCount.payload);
  const addressRegistryQuery = 'code=a-01&zone=EXPEDICAO&sku=CAIXA';
  const addressRegistry = await get(`${locationsPath}?${addressRegistryQuery}`, warehouse);
  assert.deepEqual(addressRegistry.locations.map(row => row.id), [addressId]);
  assert.deepEqual(addressRegistry.assignments.map(row => row.locationId), [addressId]);
  const addressRegistryExportPath = `${locationsPath}/export?${addressRegistryQuery}`;
  await get(addressRegistryExportPath, requester, 403);
  assert.deepEqual(await get(addressRegistryExportPath, receivingWarehouse), {
    schemaVersion: 1, filters: { code: 'A-01', zone: 'EXPEDICAO', sku: 'CAIXA' }, locations: [], assignments: [], truncated: false,
  });
  const addressRegistryDownload = await app.inject({ url: addressRegistryExportPath, headers: { cookie: warehouse } });
  assert.equal(addressRegistryDownload.statusCode, 200, addressRegistryDownload.payload);
  assert.equal(addressRegistryDownload.headers['content-disposition'], 'attachment; filename="enderecos-estoque.json"');
  assert.equal(addressRegistryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(addressRegistryDownload.json(), {
    schemaVersion: 1, filters: { code: 'A-01', zone: 'EXPEDICAO', sku: 'CAIXA' }, ...addressRegistry,
  });
  const addresses = await get(`${locationsPath}/history?sku=CAIXA`, controller);
  assert.equal(addresses.assignments[0].revision, 1);
  const addressHistoryExportPath = `${locationsPath}/history/export?sku=CAIXA`;
  await get(addressHistoryExportPath, requester, 403);
  const addressHistoryDownload = await app.inject({ url: addressHistoryExportPath, headers: { cookie: controller } });
  assert.equal(addressHistoryDownload.statusCode, 200, addressHistoryDownload.payload);
  assert.equal(addressHistoryDownload.headers['content-disposition'], 'attachment; filename="historico-enderecos-estoque.json"');
  assert.equal(addressHistoryDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(addressHistoryDownload.json(), { schemaVersion: 1, filters: { sku: 'CAIXA' }, ...addresses });
  const locationCoveragePath = `${locationsPath}/coverage?sku=CAIXA&status=ASSIGNED&zone=EXPEDICAO`;
  await get(locationCoveragePath, requester, 403);
  const stockLocationCoverage = await get(locationCoveragePath, warehouse);
  assert.equal(stockLocationCoverage.summary.assigned, '1');
  assert.equal(stockLocationCoverage.positions[0].locationCode, 'A-01');
  assert.equal(stockLocationCoverage.positions[0].zone, 'EXPEDICAO');
  assert.equal(stockLocationCoverage.positions[0].onHand, String(originBefore - 2));
  assert.deepEqual(await get(`${locationsPath}/coverage?sku=CAIXA&zone=RECEBIMENTO`, warehouse), {
    positions: [], summary: { total: '0', assigned: '0', unassigned: '0' }, truncated: false,
  });
  const locationExportPath = `${locationsPath}/coverage/export?sku=CAIXA&status=ASSIGNED&zone=EXPEDICAO`;
  await get(locationExportPath, requester, 403);
  const locationExport = await app.inject({ url: locationExportPath, headers: { cookie: warehouse } });
  assert.equal(locationExport.statusCode, 200, locationExport.payload);
  assert.equal(locationExport.headers['content-disposition'], 'attachment; filename="cobertura-enderecos-estoque.json"');
  assert.equal(locationExport.headers['cache-control'], 'private, no-store');
  assert.deepEqual(locationExport.json(), { schemaVersion: 1, ...stockLocationCoverage });
  const locationAfterQuery = '?sku=CAIXA&status=ASSIGNED&zone=EXPEDICAO&afterSku=CAIXA';
  const locationAfter = await get(`${locationsPath}/coverage${locationAfterQuery}`, warehouse);
  assert.deepEqual(locationAfter, { ...stockLocationCoverage, positions: [] });
  assert.deepEqual(await get(`${locationsPath}/coverage/export${locationAfterQuery}`, warehouse), { schemaVersion: 1, ...locationAfter });
  assert.equal((await stock()).onHand, originBefore - 2);
  const serialPath = '/api/stock/serials';
  const serialPayload = { sku: 'CAIXA', serial: 'SN-001', evidenceReference: 'CONTAGEM-SN-01', reason: 'Identificação conferida no armazém' };
  const recognizedSerial = await post(warehouse, serialPath, serialPayload);
  assert.equal(recognizedSerial.statusCode, 201, recognizedSerial.payload);
  assert.equal(recognizedSerial.json().serial.status, 'REGISTERED');
  assert.equal((await post(receivingWarehouse, serialPath, serialPayload)).statusCode, 409);
  const serialRetirement = await post(controller, `${serialPath}/${recognizedSerial.json().serial.id}/retire`, {
    evidenceReference: 'ENCERRA-SN-01', reason: 'Encerramento da identificação conferido',
  });
  assert.equal(serialRetirement.statusCode, 200, serialRetirement.payload);
  const serialRegistry = await get(`${serialPath}?sku=CAIXA&serial=SN-001`, warehouse);
  assert.equal(serialRegistry.serials[0].status, 'RETIRED');
  const serialExportPath = `${serialPath}/export?sku=CAIXA&serial=SN-001`;
  await get(serialExportPath, requester, 403);
  const serialDownload = await app.inject({ url: serialExportPath, headers: { cookie: warehouse } });
  assert.equal(serialDownload.statusCode, 200, serialDownload.payload);
  assert.equal(serialDownload.headers['content-disposition'], 'attachment; filename="numeros-serie-estoque.json"');
  assert.equal(serialDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(serialDownload.json(), { schemaVersion: 1, filters: { sku: 'CAIXA', serial: 'SN-001' }, ...serialRegistry });
  const historicalSerialQuery = '?recordedThrough=2000-01-01&limit=1';
  const historicalSerialRegistry = await get(`${serialPath}${historicalSerialQuery}`, warehouse);
  assert.deepEqual(historicalSerialRegistry, { serials: [], truncated: false, total: '0', nextCursor: null });
  assert.deepEqual(await get(`${serialPath}/export${historicalSerialQuery}`, warehouse), {
    schemaVersion: 1, filters: { sku: null, serial: null, limit: 1, recordedThrough: '2000-01-01' }, ...historicalSerialRegistry,
  });
  const serialStatusQuery = '?sku=CAIXA&serial=SN-001&status=RETIRED';
  assert.deepEqual(await get(`${serialPath}${serialStatusQuery}`, warehouse), serialRegistry);
  assert.deepEqual(await get(`${serialPath}/export${serialStatusQuery}`, warehouse),
    { schemaVersion: 1, filters: { sku: 'CAIXA', serial: 'SN-001', status: 'RETIRED' }, ...serialRegistry });
  const terminalSerialQuery = `${serialStatusQuery}&limit=1&cursor=${serialRegistry.serials[0].id}`;
  const terminalSerialPage = await get(`${serialPath}${terminalSerialQuery}`, warehouse);
  assert.deepEqual(terminalSerialPage, { serials: [], truncated: false, total: '1', nextCursor: null });
  assert.deepEqual(await get(`${serialPath}/export${terminalSerialQuery}`, warehouse), {
    schemaVersion: 1, filters: { sku: 'CAIXA', serial: 'SN-001', status: 'RETIRED', limit: 1, cursor: serialRegistry.serials[0].id },
    ...terminalSerialPage,
  });
  assert.deepEqual((await get(`${serialPath}?sku=CAIXA&serial=SN-001&status=REGISTERED`, warehouse)).serials, []);
  assert.equal((await get(`${serialPath}?status=INVALID`, warehouse, 400)).code, 'INVALID_STOCK_SERIAL_STATUS');
  assert.equal((await stock()).onHand, originBefore - 2);
  const physicalSerial = await post(warehouse, serialPath, { ...serialPayload, serial: 'SN-002' });
  assert.equal(physicalSerial.statusCode, 201, physicalSerial.payload);
  const issueRegistry = `${serialPath}/${physicalSerial.json().serial.id}/issues`;
  const physicalIssue = await post(warehouse, issueRegistry, { evidenceReference: 'SAIDA-SN-02', reason: 'Unidade separada por série' });
  assert.equal(physicalIssue.statusCode, 201, physicalIssue.payload);
  assert.equal((await stock()).onHand, originBefore - 2);
  const issueReviewed = await post(controller, `${issueRegistry}/${physicalIssue.json().issue.id}/review`, {
    decision: 'approve', reason: 'Identificação e saída verificadas pelo revisor',
  });
  assert.equal(issueReviewed.statusCode, 200, issueReviewed.payload);
  const serialIssueRegistry = await get(issueRegistry, warehouse);
  assert.equal(serialIssueRegistry.issues[0].status, 'APPROVED');
  const serialIssueExportPath = `${issueRegistry}/export`;
  await get(serialIssueExportPath, requester, 403);
  const serialIssueDownload = await app.inject({ url: serialIssueExportPath, headers: { cookie: warehouse } });
  assert.equal(serialIssueDownload.statusCode, 200, serialIssueDownload.payload);
  assert.equal(serialIssueDownload.headers['content-disposition'], 'attachment; filename="saidas-numero-serie.json"');
  assert.equal(serialIssueDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(serialIssueDownload.json(), { schemaVersion: 1, serialId: physicalSerial.json().serial.id, ...serialIssueRegistry });
  assert.equal((await get(`${serialPath}?sku=CAIXA&serial=SN-002`, warehouse)).serials[0].status, 'RETIRED');
  assert.equal((await stock()).onHand, originBefore - 3);
  const serialReturnsPath = `${serialPath}/${physicalSerial.json().serial.id}/returns`;
  const serialReturnPayload = { issueId: physicalIssue.json().issue.id, evidenceReference: 'RET-SN-02', reason: 'Unidade devolvida e conferida' };
  const requestedSerialReturn = await post(warehouse, serialReturnsPath, serialReturnPayload);
  assert.equal(requestedSerialReturn.statusCode, 201, requestedSerialReturn.payload);
  assert.equal((await stock()).onHand, originBefore - 3);
  const serialReturnApproved = await post(controller, `${serialReturnsPath}/${requestedSerialReturn.json().return.id}/review`, {
    decision: 'approve', reason: 'Recebimento comprovado e aprovado',
  });
  assert.equal(serialReturnApproved.statusCode, 200, serialReturnApproved.payload);
  const stockSerialReturnRegistry = await get(serialReturnsPath, warehouse);
  assert.equal(stockSerialReturnRegistry.returns[0].status, 'APPROVED');
  const serialReturnExportPath = `${serialReturnsPath}/export`;
  await get(serialReturnExportPath, requester, 403);
  const serialReturnDownload = await app.inject({ url: serialReturnExportPath, headers: { cookie: warehouse } });
  assert.equal(serialReturnDownload.statusCode, 200, serialReturnDownload.payload);
  assert.equal(serialReturnDownload.headers['content-disposition'], 'attachment; filename="retornos-numero-serie.json"');
  assert.equal(serialReturnDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(serialReturnDownload.json(), { schemaVersion: 1, serialId: physicalSerial.json().serial.id, ...stockSerialReturnRegistry });
  const serialDossierPath = `${serialPath}/${physicalSerial.json().serial.id}/export`;
  const serialDossierFile = await app.inject({ url: serialDossierPath, headers: { cookie: warehouse } });
  assert.equal(serialDossierFile.statusCode, 200, serialDossierFile.payload);
  assert.equal(serialDossierFile.headers['content-disposition'], 'attachment; filename="dossie-numero-serie.json"');
  assert.equal(serialDossierFile.headers['cache-control'], 'private, no-store');
  const serialDossier = serialDossierFile.json();
  assert.equal(serialDossier.schemaVersion, 1);
  assert.equal(serialDossier.serial.status, 'RETIRED');
  const serialPhysicalQuery = new URLSearchParams({ sku: 'CAIXA', status: 'RETIRED', physicalStatus: 'RETURNED' });
  const returnedSerials = await get(`${serialPath}?${serialPhysicalQuery}`, warehouse);
  assert.deepEqual(returnedSerials.serials.map(row => [row.id, row.physicalStatus]),
    [[physicalSerial.json().serial.id, 'RETURNED']]);
  assert.equal(serialDossier.serial.physicalStatus, 'RETURNED');
  assert.deepEqual(await get(`${serialPath}/export?${serialPhysicalQuery}`, warehouse), {
    schemaVersion: 1, filters: { sku: 'CAIXA', serial: null, status: 'RETIRED', physicalStatus: 'RETURNED' }, ...returnedSerials,
  });
  assert.deepEqual(serialDossier.issueHistory, await get(issueRegistry, warehouse));
  assert.deepEqual(serialDossier.returnHistory, stockSerialReturnRegistry);
  assert.deepEqual(serialDossier.movementHistory.movements.map(row => [row.sourceId, row.onHandDelta]), [
    [requestedSerialReturn.json().return.id, '1'], [physicalIssue.json().issue.id, '-1'],
  ]);
  await get(serialDossierPath, receivingWarehouse, 404);
  await get(serialDossierPath, requester, 403);
  assert.equal((await stock()).onHand, originBefore - 2);
  assert.equal((await get(`${serialPath}?sku=CAIXA&serial=SN-002`, warehouse)).serials[0].status, 'RETIRED');
  const reversalPath = `${workOrder}/part-reversals`;
  const requestedPartReversal = await post(maintenancePlanner, `${reversalPath}/${consumedPart.json().part.id}`, {
    quantity: 1, reason: 'Peça retirada em condição de devolução', evidenceReference: 'PECA-DEV-01',
  });
  assert.equal(requestedPartReversal.statusCode, 201, requestedPartReversal.payload);
  const reversalIdForPart = requestedPartReversal.json().reversal.id;
  assert.ok((await get('/api/maintenance/part-reversals', controller)).reversals.some(row => row.id === reversalIdForPart));
  assert.equal((await stock()).onHand, originBefore - 2);
  const approvedPartReversal = await post(controller, `${reversalPath}/${reversalIdForPart}/review`, {
    decision: 'approve', reason: 'Origem do consumo e peça retornada verificadas',
  });
  assert.equal(approvedPartReversal.statusCode, 200, approvedPartReversal.payload);
  const maintenanceReversalQueue = '/api/maintenance/part-reversals';
  const approvedMaintenanceReversals = await get(`${maintenanceReversalQueue}?status=APPROVED`, controller);
  assert.ok(approvedMaintenanceReversals.reversals.some(row => row.id === reversalIdForPart));
  assert.ok(approvedMaintenanceReversals.reversals.every(row => row.status === 'APPROVED'));
  const maintenanceReversalExport = `${maintenanceReversalQueue}/export?status=APPROVED`;
  await get(maintenanceReversalExport, requester, 403);
  const maintenanceReversalFile = await app.inject({ url: maintenanceReversalExport, headers: { cookie: controller } });
  assert.equal(maintenanceReversalFile.statusCode, 200, maintenanceReversalFile.payload);
  assert.equal(maintenanceReversalFile.headers['content-disposition'], 'attachment; filename="estornos-pecas-manutencao.json"');
  assert.equal(maintenanceReversalFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(maintenanceReversalFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedMaintenanceReversals });
  const maintenanceOrderId = approvedMaintenanceReversals.reversals.find(row => row.id === reversalIdForPart).orderId;
  const partReversalQuery = `?status=APPROVED&limit=1&orderId=${maintenanceOrderId}&sku=CAIXA`;
  const scopedPartReversal = await get(`${maintenanceReversalQueue}${partReversalQuery}`, controller);
  assert.equal(scopedPartReversal.total, '1');
  assert.equal(scopedPartReversal.reversals[0].id, reversalIdForPart);
  assert.deepEqual(await get(`${maintenanceReversalQueue}/export${partReversalQuery}`, controller), {
    schemaVersion: 1, filters: { status: 'APPROVED', limit: 1, orderId: maintenanceOrderId, sku: 'CAIXA' }, ...scopedPartReversal,
  });
  assert.ok(!(await get(`${maintenanceReversalQueue}?status=PENDING`, controller)).reversals.some(row => row.id === reversalIdForPart));
  assert.equal((await get(`${maintenanceReversalQueue}?status=INVALID`, controller, 400)).code, 'INVALID_MAINTENANCE_PART_REVERSAL_STATUS');
  await get(`${maintenanceReversalQueue}?status=APPROVED`, maintenancePlanner, 403);
  assert.equal((await get(reversalPath, maintenancePlanner)).reversals[0].status, 'APPROVED');
  const restoredPiece = (await get(maintenanceCostPath, controller)).rows.find(row => row.sku === 'CAIXA');
  assert.deepEqual([restoredPiece.consumedQuantity, restoredPiece.reversedQuantity, restoredPiece.netQuantity, restoredPiece.status],
    ['1', '1', '0', 'NO_NET_CONSUMPTION']);
  assert.equal((await get(partCostBasisPath, controller)).entries.find(row => row.id === costBasisId).basisStatus, 'STALE');
  const stalePostingCandidate = (await get(postingPreviewPath, controller)).rows.find(row => row.sku === 'CAIXA');
  assert.equal(stalePostingCandidate.status, 'BASIS_STALE');
  assert.deepEqual(stalePostingCandidate.candidateLines, []);
  const obsoletePartPosting = (await get(partPostingDraftPath, technician)).drafts.find(row => row.id === draftPartPostingId);
  assert.equal(obsoletePartPosting.status, 'APPROVED');
  assert.equal(obsoletePartPosting.current, false);
  const { selectedDraft: outdatedPartPosting, postingReadiness: outdatedReadiness } = await get(selectedPartPostingPath, controller);
  assert.equal(outdatedPartPosting.id, draftPartPostingId);
  assert.equal(outdatedPartPosting.status, 'APPROVED');
  assert.equal(outdatedPartPosting.current, false);
  assert.ok(outdatedReadiness.blockers.includes('EVIDENCE_CHANGED'));
  assert.equal((await stock()).onHand, originBefore - 1);
  const historicalPath = '/api/analytics/operations/history?from=2025-01&to=2025-02';
  assert.equal((await app.inject({ url: historicalPath, headers: { cookie: requester } })).statusCode, 403);
  const { history: historicalAnalytics } = await get(historicalPath, controller);
  const analyticsExportPath = '/api/analytics/operations/history/export?from=2025-01&to=2025-02';
  const { history: cashSummaryHistory } = await get(`${historicalPath}&cashSummary=1&compare=1`, controller);
  assert.ok(Array.isArray(cashSummaryHistory.cashSummary));
  assert.deepEqual((await get(`${analyticsExportPath}&cashSummary=1&compare=1`, controller)).history, cashSummaryHistory);
  const { history: qualitySummaryHistory } = await get(`${historicalPath}&qualitySummary=1&compare=1`, controller);
  assert.equal(qualitySummaryHistory.qualitySummary.inspections, String(qualitySummaryHistory.months
    .reduce((total, row) => total + BigInt(row.quality.inspections), 0n)));
  assert.deepEqual((await get(`${analyticsExportPath}&qualitySummary=1&compare=1`, controller)).history, qualitySummaryHistory);
  await get(`${historicalPath}&qualitySummary=0`, controller, 400);
  await get(analyticsExportPath, requester, 403);
  const analyticsDownload = await app.inject({ url: analyticsExportPath, headers: { cookie: controller } });
  assert.equal(analyticsDownload.statusCode, 200, analyticsDownload.payload);
  assert.equal(analyticsDownload.headers['content-disposition'], 'attachment; filename="historico-indicadores-operacionais.json"');
  assert.equal(analyticsDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(analyticsDownload.json(), { schemaVersion: 1, history: historicalAnalytics });
  assert.deepEqual(historicalAnalytics.months.map(row => [row.month, row.complete, row.hasEvents, row.quality.inspections]), [
    ['2025-01', true, false, '0'], ['2025-02', true, false, '0'],
  ]);
  const { history: comparedAnalytics } = await get(`${historicalPath}&compare=1`, controller);
  assert.deepEqual(comparedAnalytics.comparison, { previousMonth: '2025-01', latestMonth: '2025-02',
    quality: { inspections: '0', inspectedQuantity: '0', defectiveQuantity: '0' },
    maintenance: { requestedOrders: '0' }, production: [], cash: [] });
  assert.deepEqual(await get(`${analyticsExportPath}&compare=1`, controller), { schemaVersion: 1, history: comparedAnalytics });
  const explicitAnalyticsQuery = '&baselineMonth=2025-01&targetMonth=2025-02';
  assert.deepEqual(await get(`${historicalPath}${explicitAnalyticsQuery}`, controller), { history: comparedAnalytics });
  assert.deepEqual(await get(`${analyticsExportPath}${explicitAnalyticsQuery}`, controller), { schemaVersion: 1, history: comparedAnalytics });
  assert.equal((await get(`${historicalPath}&baselineMonth=2025-01`, controller, 400)).code, 'INVALID_ANALYTICS_HISTORY_COMPARISON');
  const analyticsDimensions = '&productSku=KIT&cashCurrency=BRL';
  const { history: scopedAnalytics } = await get(`${historicalPath}${analyticsDimensions}`, controller);
  assert.deepEqual(scopedAnalytics.filters, { productSku: 'KIT', cashCurrency: 'BRL' });
  assert.deepEqual(await get(`${analyticsExportPath}${analyticsDimensions}`, controller), { schemaVersion: 1, history: scopedAnalytics });
  const operationalAlertsPath = '/api/ops/alerts';
  const technicalActor = await login('horizonte-sp-operations');
  const integrationCoveragePath = `${operationalAlertsPath}/integration-coverage`;
  const returnedTransport = await post(transportFiscalPreparer, fiscalPreviewsPath, {
    transportId, model: 'CTE', reason: 'Nova conferência de transporte',
  });
  assert.equal(returnedTransport.statusCode, 201, returnedTransport.payload);
  const returnedTransportId = returnedTransport.json().preview.id;
  const reviewedTransportReturn = await post(transportFiscalReviewer, `${fiscalPreviewsPath}/${returnedTransportId}/review`, {
    decision: 'RETURNED', reason: 'PARECER-TRANSPORTE-RESERVADO',
  });
  assert.equal(reviewedTransportReturn.statusCode, 200, reviewedTransportReturn.payload);
  await get(integrationCoveragePath, warehouse, 403);
  const integrationCoverage = await get(integrationCoveragePath, technicalActor);
  assert.deepEqual(integrationCoverage.sources.map(row => row.source),
    ['NFE_PREVIEW', 'MASTER_IMPORT', 'OPENING_STOCK_RECONCILIATION', 'TAX_CATALOG_PUBLICATION', 'PROJECT_BILLING_FISCAL_REFERENCE',
      'TRANSPORT_FISCAL_PREVIEW', 'BANK_BALANCE_EVIDENCE', 'NFE_INTERNAL_TEST', 'INVENTORY_POSTING_EVIDENCE', 'MASTER_IMPORT_MANIFEST']);
  for (const { eligible, materialized, pending } of integrationCoverage.sources) {
    assert.equal(BigInt(eligible), BigInt(materialized) + BigInt(pending));
  }
  const integrationCoverageDownload = await app.inject({
    url: `${integrationCoveragePath}/export`, headers: { cookie: controller },
  });
  assert.equal(integrationCoverageDownload.statusCode, 200, integrationCoverageDownload.payload);
  assert.equal(integrationCoverageDownload.headers['content-disposition'], 'attachment; filename="cobertura-alertas-integracao.json"');
  assert.equal(integrationCoverageDownload.json().schemaVersion, 1);
  const coverageDates = '?from=2020-03-29&to=2020-03-29';
  const historicalCoverage = await get(`${integrationCoveragePath}${coverageDates}`, technicalActor);
  assert.equal(historicalCoverage.calendar.from, '2020-03-29');
  assert.equal(historicalCoverage.calendar.to, '2020-03-29');
  assert.deepEqual(await get(`${integrationCoveragePath}/export${coverageDates}`, technicalActor),
    { schemaVersion: 1, ...historicalCoverage });
  const dailyCoverageQuery = `${coverageDates}&daily=1`;
  const dailyCoverage = await get(`${integrationCoveragePath}${dailyCoverageQuery}`, technicalActor);
  const sumCoverage = field => String(historicalCoverage.sources.reduce((sum, row) => sum + BigInt(row[field]), 0n));
  assert.deepEqual(dailyCoverage.daily, [{ day: '2020-03-29', eligible: sumCoverage('eligible'),
    materialized: sumCoverage('materialized'), pending: sumCoverage('pending') }]);
  assert.deepEqual(await get(`${integrationCoveragePath}/export${dailyCoverageQuery}`, technicalActor),
    { schemaVersion: 1, ...dailyCoverage });
  const dailyPreviewPath = `${coverageDates}&dailySource=NFE_PREVIEW`;
  const dailyPreviewCoverage = await get(`${integrationCoveragePath}${dailyPreviewPath}`, technicalActor);
  const historicalPreview = historicalCoverage.sources.find(row => row.source === 'NFE_PREVIEW');
  assert.equal(dailyPreviewCoverage.dailySource, 'NFE_PREVIEW');
  assert.deepEqual(dailyPreviewCoverage.sources, historicalCoverage.sources);
  assert.deepEqual(dailyPreviewCoverage.daily, [{ day: '2020-03-29', eligible: historicalPreview.eligible,
    materialized: historicalPreview.materialized, pending: historicalPreview.pending }]);
  assert.deepEqual(await get(`${integrationCoveragePath}/export${dailyPreviewPath}`, technicalActor),
    { schemaVersion: 1, ...dailyPreviewCoverage });
  const detailCoverageQuery = `${coverageDates}&detailSource=NFE_PREVIEW&detailStatus=PENDING`;
  const detailCoverage = await get(`${integrationCoveragePath}${detailCoverageQuery}`, technicalActor);
  assert.deepEqual(detailCoverage.detail, { filters: { source: 'NFE_PREVIEW', status: 'PENDING' }, entries: [], truncated: false });
  assert.deepEqual(detailCoverage.sources, historicalCoverage.sources);
  assert.deepEqual(await get(`${integrationCoveragePath}/export${detailCoverageQuery}`, technicalActor), { schemaVersion: 1, ...detailCoverage });
  const lifecycleCoverageQuery = `${coverageDates}&detailSource=NFE_PREVIEW&detailAlertStatus=CLOSED`;
  const lifecycleCoverage = await get(`${integrationCoveragePath}${lifecycleCoverageQuery}`, technicalActor);
  assert.equal(lifecycleCoverage.detail.filters.alertStatus, 'CLOSED');
  assert.equal(lifecycleCoverage.detail.filteredCount, '0');
  assert.deepEqual(await get(`${integrationCoveragePath}/export${lifecycleCoverageQuery}`, technicalActor), { schemaVersion: 1, ...lifecycleCoverage });
  const timingCoverageQuery = `${coverageDates}&detailSource=NFE_PREVIEW&detailTiming=1&detailMinHours=24`;
  const timingCoverage = await get(`${integrationCoveragePath}${timingCoverageQuery}`, technicalActor);
  assert.deepEqual(timingCoverage.sources, historicalCoverage.sources);
  assert.equal(timingCoverage.detail.filters.timing, '1');
  assert.equal(timingCoverage.detail.filters.minHours, 24);
  assert.ok(timingCoverage.detail.entries.every(row => row.elapsedHours >= 24));
  assert.deepEqual(await get(`${integrationCoveragePath}/export${timingCoverageQuery}`, technicalActor), { schemaVersion: 1, ...timingCoverage });
  const integrationReference = 'NFE-PREVIEW:00000000-0000-0000-0000-000000000000';
  const referenceQuery = `${coverageDates}&detailReference=${encodeURIComponent(integrationReference)}`;
  const referenceCoverage = await get(`${integrationCoveragePath}${referenceQuery}`, technicalActor);
  assert.deepEqual(referenceCoverage.detail, {
    filters: { source: null, status: null, reference: integrationReference }, entries: [], truncated: false,
  });
  assert.deepEqual(await get(`${integrationCoveragePath}/export${referenceQuery}`, technicalActor), { schemaVersion: 1, ...referenceCoverage });
  const limitedQuery = `${referenceQuery}&limit=1`;
  const limitedCoverage = await get(`${integrationCoveragePath}${limitedQuery}`, technicalActor);
  assert.equal(limitedCoverage.detail.filters.limit, 1);
  assert.deepEqual(await get(`${integrationCoveragePath}/export${limitedQuery}`, technicalActor), { schemaVersion: 1, ...limitedCoverage });
  assert.equal((await get(`${integrationCoveragePath}${limitedQuery}&detailCursor=${encodeURIComponent(integrationReference)}`, technicalActor, 400)).code,
    'INVALID_INTEGRATION_COVERAGE_DETAIL_CURSOR');
  assert.equal((await get(`${integrationCoveragePath}?from=2020-03-29`, technicalActor, 400)).code,
    'INVALID_INTEGRATION_COVERAGE_DATES');
  const scanPath = `${integrationCoveragePath}/scan`;
  const rejectedBankEvidence = await post(treasury, bankEvidencePath, { ...bankEvidencePayload, sourceReference: 'EXTRATO-ALERTA-RESERVADO' });
  assert.equal(rejectedBankEvidence.statusCode, 201, rejectedBankEvidence.payload);
  const rejectedBankEvidenceId = rejectedBankEvidence.json().id;
  const bankReview = await post(controller, `${bankEvidencePath}/${rejectedBankEvidenceId}/review`,
    { decision: 'reject', reason: 'PARECER-BANCARIO-RESERVADO' });
  assert.equal(bankReview.statusCode, 200, bankReview.payload);
  const { rows: [failedInternalNfe] } = await pool.query(`INSERT INTO erp_incoming_nfe_internal_test
    (id, document_id, reference, outcome, readiness, recorded_by)
    VALUES (gen_random_uuid(), $1, 'ENSAIO-ALERTA-RESERVADO', 'FAILED',
      jsonb_build_object('documentId', $1::uuid, 'verification', 'unverified', 'status', 'READY_FOR_INTERNAL_TEST'), 'accounts')
    RETURNING id`, [incoming.id]);
  const { rows: [passedInternalNfe] } = await pool.query(`INSERT INTO erp_incoming_nfe_internal_test
    (id, document_id, reference, outcome, readiness, recorded_by)
    VALUES (gen_random_uuid(), $1, 'RETESTE-SINTETICO', 'PASSED',
      jsonb_build_object('documentId', $1::uuid, 'verification', 'unverified', 'status', 'READY_FOR_INTERNAL_TEST',
        'purchaseRevision', 2, 'checks', jsonb_build_array(jsonb_build_object('code', 'COMMERCIAL_UNITS', 'passed', true)),
        'units', jsonb_build_array(jsonb_build_object('number', 1, 'sku', 'CAIXA',
          'declaredUnit', 'UN', 'catalogUnit', 'UN', 'status', 'MATCHES_CATALOG'))), 'accounts')
    RETURNING id`, [incoming.id]);
  const nfeRetestComparisonPath = `${internalNfeTestsPath}/comparison`;
  const nfeDossierAfterRetest = await get(nfeHomologationDossierPath, accounts);
  assert.equal(nfeDossierAfterRetest.internalTest.latest.id, passedInternalNfe.id);
  assert.deepEqual(nfeDossierAfterRetest.internalTest, await get(internalNfeValidityPath, accounts));
  assert.equal(nfeDossierAfterRetest.comparison.current.revision, nfeDossierAfterRetest.internalTest.current.purchaseRevision);
  const nfeInternalReviewPath = `${internalNfeTestsPath}/${passedInternalNfe.id}/review`;
  const nfeInternalReviewInput = { decision: 'reject', reason: 'Retrato do ensaio exige nova conferência' };
  assert.equal((await post(accounts, nfeInternalReviewPath, nfeInternalReviewInput)).statusCode, 403);
  assert.equal((await post(remoteController, nfeInternalReviewPath, nfeInternalReviewInput)).statusCode, 404);
  assert.equal((await post(controller, nfeInternalReviewPath, { ...nfeInternalReviewInput, decision: 'confirm' })).json().code,
    'NFE_INTERNAL_TEST_REVIEW_NOT_CURRENT_PASSED');
  const rejectedNfeReview = await post(controller, nfeInternalReviewPath, nfeInternalReviewInput);
  assert.equal(rejectedNfeReview.statusCode, 201, rejectedNfeReview.payload);
  assert.equal(rejectedNfeReview.json().verification, 'unverified');
  assert.equal(rejectedNfeReview.json().review.decision, 'reject');
  assert.deepEqual((await get(`${nfeHomologationDossierPath}?download=1`, accounts)).internalTest.review, rejectedNfeReview.json().review);
  assert.equal((await get(`${internalNfeTestsPath}?outcome=PASSED`, accounts)).records[0].review.decision, 'reject');
  const failedNfeHistoryPath = `${internalNfeTestsPath}?outcome=FAILED`;
  const failedNfeHistory = await get(failedNfeHistoryPath, accounts);
  assert.deepEqual(failedNfeHistory.records.map(row => row.id), [failedInternalNfe.id]);
  assert.deepEqual(failedNfeHistory.outcomeSummary, { passed: '1', failed: '1' });
  assert.deepEqual(await get(`${failedNfeHistoryPath}&download=1`, controller), failedNfeHistory);
  const nfeBranchTrailPath = `${fiscalUrl}/internal-test-trail?outcome=FAILED`;
  const nfeBranchTrail = await get(nfeBranchTrailPath, accounts);
  assert.deepEqual(nfeBranchTrail.entries.map(row => [row.id, row.documentId]), [[failedInternalNfe.id, incoming.id]]);
  assert.deepEqual(nfeBranchTrail.summary, { passed: '1', failed: '1' });
  const nfeBranchTrailDownload = await app.inject({ url: `${nfeBranchTrailPath}&download=1`, headers: { cookie: controller } });
  assert.equal(nfeBranchTrailDownload.headers['content-disposition'], 'attachment; filename="trilha-ensaios-nfe-filial.json"');
  assert.equal(nfeBranchTrailDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(nfeBranchTrailDownload.json(), nfeBranchTrail);
  assert.deepEqual((await get(nfeBranchTrailPath, remoteController)).entries, []);
  await get(nfeBranchTrailPath, warehouse, 403);
  const nfeReviewTrailPath = `${fiscalUrl}/internal-test-trail?reviewStatus=REJECTED`;
  const nfeReviewTrail = await get(nfeReviewTrailPath, accounts);
  assert.deepEqual(nfeReviewTrail.reviewSummary, { unreviewed: '1', confirmed: '0', rejected: '1' });
  assert.deepEqual(nfeReviewTrail.entries.map(row => [row.id, row.reviewStatus]), [[passedInternalNfe.id, 'REJECTED']]);
  assert.ok(nfeReviewTrail.entries[0].reviewedAt);
  assert.doesNotMatch(JSON.stringify(nfeReviewTrail), /Retrato do ensaio exige nova conferência|reviewedBy|accessKey/);
  const nfeReviewedCoveragePath = `${internalNfeCoveragePath}?reviewStatus=REJECTED`;
  const nfeReviewedCoverage = await get(nfeReviewedCoveragePath, accounts);
  assert.equal(nfeReviewedCoverage.reviewSummary.rejected, '1');
  assert.deepEqual(nfeReviewedCoverage.detail.entries.map(entry => [entry.documentId, entry.outcome, entry.reviewStatus]),
    [[incoming.id, 'PASSED', 'REJECTED']]);
  assert.deepEqual(await get(`${nfeReviewedCoveragePath}&download=1`, controller), nfeReviewedCoverage);
  assert.deepEqual((await get(`${nfeReviewedCoveragePath}&outcome=FAILED`, accounts)).detail.entries, []);
  assert.deepEqual(await get(`${nfeReviewTrailPath}&download=1`, controller), nfeReviewTrail);
  assert.deepEqual((await get(nfeReviewTrailPath, remoteController)).reviewSummary, { unreviewed: '0', confirmed: '0', rejected: '0' });
  assert.equal((await get(`${nfeReviewTrailPath}&cursor=${failedInternalNfe.id}`, accounts, 400)).code,
    'INVALID_NFE_INTERNAL_TEST_CURSOR');
  assert.equal((await get(`${fiscalUrl}/internal-test-trail?reviewStatus=INVALID`, accounts, 400)).code,
    'INVALID_NFE_INTERNAL_TEST_REVIEW_FILTER');
  const nfeHistoricalTrailPath = `${fiscalUrl}/internal-test-trail?asOf=2000-01-01`;
  const nfeHistoricalTrail = await get(nfeHistoricalTrailPath, accounts);
  assert.equal(nfeHistoricalTrail.filters.asOf, '2000-01-01');
  assert.deepEqual(nfeHistoricalTrail.entries, []);
  assert.deepEqual(nfeHistoricalTrail.reviewSummary, { unreviewed: '0', confirmed: '0', rejected: '0' });
  assert.deepEqual(await get(`${nfeHistoricalTrailPath}&download=1`, controller), nfeHistoricalTrail);
  const pendingNfeReviewPath = `${fiscalUrl}/internal-test-trail?minPendingReviewHours=0&limit=1`;
  const pendingNfeReview = await get(pendingNfeReviewPath, accounts);
  assert.equal(pendingNfeReview.filteredPendingReviewCount, '1');
  assert.deepEqual(pendingNfeReview.entries.map(row => [row.id, row.reviewStatus]), [[failedInternalNfe.id, 'UNREVIEWED']]);
  assert.match(pendingNfeReview.entries[0].pendingReviewHours, /^\d+$/);
  assert.deepEqual(await get(`${pendingNfeReviewPath}&download=1`, controller), pendingNfeReview);
  await get(`${fiscalUrl}/internal-test-trail?minPendingReviewHours=-1`, accounts, 400);
  assert.equal((await get(`${fiscalUrl}/internal-test-trail?asOf=2000-02-30`, accounts, 400)).code, 'INVALID_NFE_INTERNAL_TEST_CUTOFF');
  await get(`${failedNfeHistoryPath}&cursor=${passedInternalNfe.id}`, accounts, 400);
  const nfeRetestComparisonQuery = `${nfeRetestComparisonPath}?from=${failedInternalNfe.id}&to=${passedInternalNfe.id}`;
  const nfeRetestComparison = await get(nfeRetestComparisonQuery, accounts);
  assert.equal(nfeRetestComparison.verification, 'unverified');
  assert.deepEqual([nfeRetestComparison.from.outcome, nfeRetestComparison.to.outcome], ['FAILED', 'PASSED']);
  assert.equal(nfeRetestComparison.outcomeChanged, true);
  assert.deepEqual(nfeRetestComparison.changedFields, ['purchaseRevision', 'checks', 'units']);
  assert.deepEqual(nfeRetestComparison.checkChanges, [{ code: 'COMMERCIAL_UNITS', from: null,
    to: { code: 'COMMERCIAL_UNITS', passed: true } }]);
  assert.deepEqual(nfeRetestComparison.unitChanges, [{ number: 1, from: null,
    to: { number: 1, sku: 'CAIXA', declaredUnit: 'UN', catalogUnit: 'UN', status: 'MATCHES_CATALOG' } }]);
  const nfeRetestDownload = await app.inject({ url: `${nfeRetestComparisonQuery}&download=1`, headers: { cookie: controller } });
  assert.equal(nfeRetestDownload.headers['content-disposition'], 'attachment; filename="comparacao-ensaios-nfe.json"');
  assert.equal(nfeRetestDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(nfeRetestDownload.json(), nfeRetestComparison);
  await get(nfeRetestComparisonQuery, remoteController, 404);
  await get(nfeRetestComparisonQuery, warehouse, 403);
  await get(`${nfeRetestComparisonPath}?from=${failedInternalNfe.id}`, accounts, 400);
  assert.equal((await post(controller, scanPath)).statusCode, 403);
  const firstScan = await post(technicalActor, scanPath);
  assert.equal(firstScan.statusCode, 200, firstScan.payload);
  const { created: alertsCreated, batchLimit } = firstScan.json();
  assert.ok(Number.isInteger(alertsCreated) && alertsCreated >= 0 && alertsCreated <= batchLimit);
  assert.equal(batchLimit, 250);
  if (alertsCreated < batchLimit) assert.deepEqual((await post(technicalActor, scanPath)).json(), { created: 0, batchLimit });
  const manifestAlertReference = `MASTER-IMPORT-MANIFEST:${manifestEvidence.id}`;
  const manifestAlertQuery = new URLSearchParams({ detailSource: 'MASTER_IMPORT_MANIFEST', detailReference: manifestAlertReference.toLowerCase() });
  const manifestAlertCoverage = await get(`${integrationCoveragePath}/export?${manifestAlertQuery}`, controller);
  assert.deepEqual(manifestAlertCoverage.detail.entries.map(row => [row.evidenceReference, row.status]), [[manifestAlertReference, 'MATERIALIZED']]);
  const manifestOperationalDossier = await get(`${operationalAlertsPath}/${manifestAlertCoverage.detail.entries[0].alertId}/export`, controller);
  assert.doesNotMatch(JSON.stringify({ manifestAlertCoverage, manifestOperationalDossier }), /Extracao-piloto-01|Manifesto divergente/);
  const bankAlertReference = `BANK-BALANCE-EVIDENCE:${rejectedBankEvidenceId}`;
  const bankAlertQuery = new URLSearchParams({ detailSource: 'BANK_BALANCE_EVIDENCE', detailReference: bankAlertReference.toLowerCase() });
  const bankAlertResult = await get(`${integrationCoveragePath}/export?${bankAlertQuery}`, controller);
  assert.deepEqual(bankAlertResult.detail.entries.map(row => [row.evidenceReference, row.status]), [[bankAlertReference, 'MATERIALIZED']]);
  assert.deepEqual(bankAlertResult.sources.find(row => row.source === 'BANK_BALANCE_EVIDENCE'),
    { source: 'BANK_BALANCE_EVIDENCE', eligible: '1', materialized: '1', pending: '0' });
  const bankAlertDossier = await get(`${operationalAlertsPath}/${bankAlertResult.detail.entries[0].alertId}/export`, controller);
  assert.doesNotMatch(JSON.stringify({ bankAlertResult, bankAlertDossier }), /EXTRATO-ALERTA-RESERVADO|PARECER-BANCARIO-RESERVADO/);
  const nfeTestAlertReference = `NFE-INTERNAL-TEST:${failedInternalNfe.id}`;
  const nfeTestAlertQuery = new URLSearchParams({ detailSource: 'NFE_INTERNAL_TEST', detailReference: nfeTestAlertReference.toLowerCase() });
  const nfeTestCoverage = await get(`${integrationCoveragePath}/export?${nfeTestAlertQuery}`, controller);
  assert.deepEqual(nfeTestCoverage.detail.entries.map(row => [row.evidenceReference, row.status]),
    [[nfeTestAlertReference, 'MATERIALIZED']]);
  assert.deepEqual(nfeTestCoverage.sources.find(row => row.source === 'NFE_INTERNAL_TEST'),
    { source: 'NFE_INTERNAL_TEST', eligible: '1', materialized: '1', pending: '0' });
  const nfeTestAlertDossier = await get(`${operationalAlertsPath}/${nfeTestCoverage.detail.entries[0].alertId}/export`, controller);
  assert.doesNotMatch(JSON.stringify({ nfeTestCoverage, nfeTestAlertDossier }), /ENSAIO-ALERTA-RESERVADO|READY_FOR_INTERNAL_TEST/);
  const stockAlertSource = 'INVENTORY_POSTING_EVIDENCE';
  const stockAlertReference = `INVENTORY-POSTING-EVIDENCE:${secondEvidence.id}`;
  const stockAlertQuery = new URLSearchParams({
    detailSource: stockAlertSource, detailReference: stockAlertReference.toLowerCase(), detailTiming: '1', detailTimingSummary: '1',
    detailTargetHours: '1',
  });
  const stockAlertCoverage = await get(`${integrationCoveragePath}/export?${stockAlertQuery}`, controller);
  assert.deepEqual(stockAlertCoverage.detail.entries.map(row => [row.evidenceReference, row.status]),
    [[stockAlertReference, 'MATERIALIZED']]);
  assert.deepEqual(stockAlertCoverage.sources.find(row => row.source === stockAlertSource),
    { source: stockAlertSource, eligible: '1', materialized: '1', pending: '0' });
  const stockAlertDossier = await get(`${operationalAlertsPath}/${stockAlertCoverage.detail.entries[0].alertId}/export`, controller);
  assert.equal(stockAlertCoverage.detail.filteredCount, '1');
  assert.equal(stockAlertCoverage.detail.filters.timingSummary, '1');
  assert.deepEqual(stockAlertCoverage.detail.timingSummary,
    [{ source: stockAlertSource, status: 'MATERIALIZED', lessThan1: '1', from1To23: '0', from24To71: '0', from72: '0' }]);
  assert.deepEqual(stockAlertCoverage.detail.targetSummary,
    [{ source: stockAlertSource, status: 'MATERIALIZED', withinTarget: '1', overTarget: '0' }]);
  assert.equal(stockAlertCoverage.detail.entries[0].targetStatus, 'WITHIN');
  const filteredStockAlert = await get(`${integrationCoveragePath}/export?${stockAlertQuery}&detailTargetStatus=EXCEEDED`, controller);
  assert.equal(filteredStockAlert.detail.filters.targetStatus, 'EXCEEDED');
  assert.equal(filteredStockAlert.detail.filteredCount, '0');
  assert.deepEqual(filteredStockAlert.detail.entries, []);
  assert.deepEqual(filteredStockAlert.sources, stockAlertCoverage.sources);
  assert.deepEqual((await get(`${integrationCoveragePath}?${stockAlertQuery}`, controller)).detail, stockAlertCoverage.detail);
  assert.equal(stockAlertCoverage.detail.entries[0].elapsedHours, 0);
  assert.ok(Date.parse(stockAlertCoverage.detail.entries[0].alertCreatedAt)
    >= Date.parse(stockAlertCoverage.detail.entries[0].observedAt));
  assert.doesNotMatch(JSON.stringify({ stockAlertCoverage, stockAlertDossier }), /documentação complementar|postingDraft|CAIXA/);
  const taxAlertReference = `TAX-CATALOG-PUBLICATION:${rejectedPublicationId}`;
  const taxAlertQuery = new URLSearchParams({ detailSource: 'TAX_CATALOG_PUBLICATION', detailReference: taxAlertReference });
  const taxAlertCoverage = await get(`${integrationCoveragePath}?${taxAlertQuery}`, technicalActor);
  assert.deepEqual(taxAlertCoverage.detail.entries.map(row => [row.evidenceReference, row.status]), [[taxAlertReference, 'MATERIALIZED']]);
  const taxAlertExport = await get(`${integrationCoveragePath}/export?${taxAlertQuery}`, controller);
  assert.equal(taxAlertExport.schemaVersion, 1);
  assert.deepEqual(taxAlertExport.sources, taxAlertCoverage.sources);
  assert.deepEqual(taxAlertExport.detail, taxAlertCoverage.detail);
  const projectFiscalAlertSource = 'PROJECT_BILLING_FISCAL_REFERENCE';
  const projectFiscalAlertReference = `PROJECT-BILLING-FISCAL-REFERENCE:${rejectedFiscalReferenceId}`;
  const projectFiscalAlertQuery = new URLSearchParams({ detailSource: projectFiscalAlertSource });
  const projectFiscalCoverage = await get(`${integrationCoveragePath}?${projectFiscalAlertQuery}`, technicalActor);
  assert.deepEqual(projectFiscalCoverage.sources.find(row => row.source === projectFiscalAlertSource),
    { source: projectFiscalAlertSource, eligible: '1', materialized: '1', pending: '0' });
  assert.deepEqual(projectFiscalCoverage.detail.entries.map(row => [row.evidenceReference, row.status]),
    [[projectFiscalAlertReference, 'MATERIALIZED']]);
  projectFiscalAlertQuery.set('detailReference', projectFiscalAlertReference.toLowerCase());
  const projectFiscalExport = await get(`${integrationCoveragePath}/export?${projectFiscalAlertQuery}`, controller);
  assert.deepEqual(projectFiscalExport.detail.entries, projectFiscalCoverage.detail.entries);
  const [{ alertId: projectFiscalAlertId }] = projectFiscalExport.detail.entries;
  const projectFiscalAlert = await get(`${operationalAlertsPath}/${projectFiscalAlertId}/export`, controller);
  assert.ok(JSON.stringify(projectFiscalAlert).includes(projectFiscalAlertReference));
  assert.ok(!JSON.stringify({ projectFiscalExport, projectFiscalAlert }).includes('FISCAL-RESERVAD'));
  const transportAlertSource = 'TRANSPORT_FISCAL_PREVIEW';
  const transportAlertReference = `TRANSPORT-FISCAL-PREVIEW:${returnedTransportId}`;
  const transportAlertQuery = new URLSearchParams({ detailSource: transportAlertSource, detailReference: transportAlertReference.toLowerCase() });
  const transportAlertCoverage = await get(`${integrationCoveragePath}?${transportAlertQuery}`, technicalActor);
  assert.deepEqual(transportAlertCoverage.sources.find(row => row.source === transportAlertSource),
    { source: transportAlertSource, eligible: '1', materialized: '1', pending: '0' });
  assert.deepEqual(transportAlertCoverage.detail.entries.map(row => [row.evidenceReference, row.status]),
    [[transportAlertReference, 'MATERIALIZED']]);
  const transportAlertExport = await get(`${integrationCoveragePath}/export?${transportAlertQuery}`, controller);
  assert.deepEqual(transportAlertExport.detail, transportAlertCoverage.detail);
  const [{ alertId: transportAlertId }] = transportAlertExport.detail.entries;
  const transportAlert = await get(`${operationalAlertsPath}/${transportAlertId}/export`, controller);
  assert.ok(JSON.stringify(transportAlert).includes(transportAlertReference));
  assert.doesNotMatch(JSON.stringify({ transportAlertExport, transportAlert }), /PARECER-TRANSPORTE-RESERVADO|EXP-1/);
  const metricsHistoryPath = '/api/ops/metrics/history?hours=1';
  const metricsHistory = await get(metricsHistoryPath, technicalActor);
  assert.equal(metricsHistory.hours, 1);
  assert.equal(metricsHistory.maxHours, 336);
  assert.ok(Array.isArray(metricsHistory.buckets));
  const { coverage } = metricsHistory;
  assert.equal(coverage.intervalMinutes, 5);
  assert.equal(coverage.requestedIntervals, 12);
  assert.equal(coverage.observedIntervals + coverage.missingIntervals, 12);
  const partialStart = Date.parse(coverage.partialInterval.windowStart);
  assert.equal(partialStart, Math.floor(Date.parse(metricsHistory.asOf) / 300_000) * 300_000);
  assert.equal(coverage.partialInterval.observed, metricsHistory.buckets.some(row => Date.parse(row.windowStart) === partialStart));
  const metricsHistoryExportPath = '/api/ops/metrics/history/export?hours=1';
  const closedMetricsQuery = '&throughDate=2000-01-01&hourly=1';
  const { asOf: metricsReadAt, ...closedMetrics } = await get(`${metricsHistoryPath}${closedMetricsQuery}`, technicalActor);
  assert.equal(closedMetrics.throughDate, '2000-01-01');
  assert.equal(closedMetrics.endBefore, '2000-01-02T00:00:00.000Z');
  assert.equal(closedMetrics.coverage.partialInterval, null);
  assert.equal(closedMetrics.hourly[0].endBefore, closedMetrics.endBefore);
  const { asOf: metricsDownloadAt, ...closedMetricsFile } = await get(`${metricsHistoryExportPath}${closedMetricsQuery}`, technicalActor);
  assert.deepEqual(closedMetricsFile, { schemaVersion: 1, ...closedMetrics });
  await get(`${metricsHistoryPath}&throughDate=2001-02-29`, technicalActor, 400);
  const historyDownload = await app.inject({ url: metricsHistoryExportPath, headers: { cookie: technicalActor } });
  assert.equal(historyDownload.statusCode, 200, historyDownload.payload);
  assert.equal(historyDownload.headers['content-disposition'], 'attachment; filename="historico-respostas-http.json"');
  assert.equal(historyDownload.headers['cache-control'], 'private, no-store');
  const exportedHistory = historyDownload.json();
  assert.equal(exportedHistory.schemaVersion, 1);
  assert.equal(exportedHistory.hours, 1);
  const hourlyMetricHistory = await get(`${metricsHistoryExportPath}&hourly=1`, technicalActor);
  assert.equal(hourlyMetricHistory.hourly.at(-1).endBefore, hourlyMetricHistory.coverage.partialInterval.windowStart);
  assert.equal(hourlyMetricHistory.hourly.reduce((sum, row) => sum + row.requestedIntervals, 0), 12);
  assert.equal(String(hourlyMetricHistory.hourly.reduce((sum, row) => sum + BigInt(row.requestCount), 0n)), hourlyMetricHistory.completeTotals.requestCount);
  const httpAlertCoverage = exportedHistory.httpAlertCoverage;
  assert.equal(httpAlertCoverage.eligibleCount, httpAlertCoverage.recordedCount + httpAlertCoverage.missingCount);
  assert.equal(httpAlertCoverage.recent.length, Math.min(httpAlertCoverage.eligibleCount, 20));
  assert.ok(httpAlertCoverage.recent.every(row => Date.parse(row.windowStart) < Date.parse(exportedHistory.coverage.partialInterval.windowStart)));
  for (const path of [metricsHistoryPath, metricsHistoryExportPath]) {
    const filteredHttpAlerts = (await get(`${path}&httpAlertStatus=MISSING`, technicalActor)).httpAlertCoverage;
    assert.equal(filteredHttpAlerts.status, 'MISSING');
    assert.equal(filteredHttpAlerts.filteredCount, filteredHttpAlerts.missingCount);
    assert.equal(filteredHttpAlerts.eligibleCount, filteredHttpAlerts.missingCount + filteredHttpAlerts.recordedCount);
    assert.ok(filteredHttpAlerts.recent.every(row => row.alertId === null));
  }
  const completeBuckets = exportedHistory.buckets.filter(row => Date.parse(row.windowStart) < Date.parse(exportedHistory.coverage.partialInterval.windowStart));
  const { busiest, highestServerErrorRate } = exportedHistory.trafficPeaks;
  assert.equal(busiest === null, !completeBuckets.some(row => BigInt(row.requestCount) > 0n));
  assert.equal(highestServerErrorRate === null, !completeBuckets.some(row => BigInt(row.serverErrorCount) > 0n));
  if (busiest) assert.ok(completeBuckets.some(row => row.windowStart === busiest.windowStart));
  if (highestServerErrorRate) assert.ok(completeBuckets.some(row => row.windowStart === highestServerErrorRate.windowStart));
  assert.deepEqual(exportedHistory.completeTotals, {
    requestCount: String(completeBuckets.reduce((sum, row) => sum + BigInt(row.requestCount), 0n)),
    clientErrorCount: String(completeBuckets.reduce((sum, row) => sum + BigInt(row.clientErrorCount), 0n)),
    serverErrorCount: String(completeBuckets.reduce((sum, row) => sum + BigInt(row.serverErrorCount), 0n)),
    intervalsWithServerErrors: completeBuckets.filter(row => BigInt(row.serverErrorCount) > 0n).length,
  });
  const { count: failureStreakCount, recent: recentFailureStreaks, truncated: failureStreaksTruncated } = exportedHistory.failureStreaks;
  assert.equal(recentFailureStreaks.length, Math.min(failureStreakCount, 20));
  assert.equal(failureStreaksTruncated, failureStreakCount > 20);
  const failureIntervals = recentFailureStreaks.reduce((sum, row) => sum + row.intervalCount, 0);
  assert.ok(failureIntervals <= exportedHistory.completeTotals.intervalsWithServerErrors);
  if (!failureStreaksTruncated) assert.equal(failureIntervals, exportedHistory.completeTotals.intervalsWithServerErrors);
  const { count: gapCount, recent: recentGaps, truncated: gapsTruncated, longest: longestGap } = exportedHistory.coverageGaps;
  assert.equal(recentGaps.length, Math.min(gapCount, 20));
  assert.equal(gapsTruncated, gapCount > 20);
  const missingIntervals = recentGaps.reduce((sum, row) => sum + row.intervalCount, 0);
  if (!gapsTruncated) assert.equal(missingIntervals, exportedHistory.coverage.missingIntervals);
  assert.ok(recentGaps.every(row => longestGap.intervalCount >= row.intervalCount));
  await get(metricsHistoryExportPath, requester, 403);
  await get('/api/ops/metrics/history/export?hours=337', technicalActor, 400);
  assert.equal((await get('/api/ops/metrics/history?hours=336', technicalActor)).hours, 336);
  await get('/api/ops/metrics/history?hours=337', technicalActor, 400);
  await get(metricsHistoryPath, requester, 403);
  await get('/api/purchases', technicalActor, 403);
  await get(operationalAlertsPath, requester, 403);
  const observedAlert = await post(technicalActor, operationalAlertsPath, {
    reference: 'OPS-PILOTO-01', category: 'INTEGRATION', severity: 'HIGH', summary: 'Fila de demonstração acima do normal',
    evidenceReference: 'OBS-OP-01',
  });
  assert.equal(observedAlert.statusCode, 201, observedAlert.payload);
  const pendingAlertSummary = (await get(`${operationalAlertsPath}?status=OPEN`, technicalActor)).summary;
  assert.ok(pendingAlertSummary.groups.some(row => row.category === 'INTEGRATION' && row.severity === 'HIGH'
    && row.ageBand === 'UNDER_24H' && BigInt(row.count) >= 1n));
  const alertsQuery = '?status=OPEN&category=INTEGRATION&severity=HIGH';
  const filteredAlerts = await get(`${operationalAlertsPath}${alertsQuery}`, technicalActor);
  assert.ok(filteredAlerts.alerts.some(row => row.id === observedAlert.json().alert.id));
  assert.ok(filteredAlerts.alerts.every(row => row.category === 'INTEGRATION' && row.severity === 'HIGH'));
  assert.ok(filteredAlerts.summary.groups.every(row => row.category === 'INTEGRATION' && row.severity === 'HIGH'));
  assert.deepEqual(await get(`${operationalAlertsPath}/export${alertsQuery}`, technicalActor),
    { schemaVersion: 1, ...filteredAlerts, filters: { status: 'OPEN', category: 'INTEGRATION', severity: 'HIGH', limit: 100 } });
  const trackedAlertFilters = { status: 'OPEN', reference: 'ops-piloto-01', ageBand: 'UNDER_24H' };
  const trackedAlertQuery = new URLSearchParams(trackedAlertFilters);
  const trackedAlerts = await get(`${operationalAlertsPath}?${trackedAlertQuery}`, technicalActor);
  assert.deepEqual(trackedAlerts.alerts.map(row => row.id), [observedAlert.json().alert.id]);
  assert.deepEqual(await get(`${operationalAlertsPath}/export?${trackedAlertQuery}`, technicalActor), {
    schemaVersion: 1, ...trackedAlerts, filters: { ...trackedAlertFilters, limit: 100 },
  });
  assert.equal((await get(`${operationalAlertsPath}?category=OTHER`, technicalActor, 400)).code, 'INVALID_OPERATIONAL_ALERT_CATEGORY');
  assert.equal((await get(`${operationalAlertsPath}/export?severity=OTHER`, technicalActor, 400)).code, 'INVALID_OPERATIONAL_ALERT_SEVERITY');
  const operationalAlertPath = `${operationalAlertsPath}/${observedAlert.json().alert.id}/actions`;
  const acknowledgedAlert = await post(controller, `${operationalAlertPath}/acknowledge`, { reason: 'Sintoma conferido na filial' });
  assert.equal(acknowledgedAlert.statusCode, 200, acknowledgedAlert.payload);
  const alertStageQuery = '?status=ACKNOWLEDGED&reference=ops-piloto-01&minStageHours=0';
  const alertStage = await get(`${operationalAlertsPath}${alertStageQuery}`, technicalActor);
  assert.equal(alertStage.alerts[0].id, observedAlert.json().alert.id);
  assert.equal(alertStage.alerts[0].stageAgeHours, 0);
  assert.deepEqual(await get(`${operationalAlertsPath}/export${alertStageQuery}`, technicalActor), {
    schemaVersion: 1, ...alertStage, filters: { status: 'ACKNOWLEDGED', reference: 'ops-piloto-01', minStageHours: 0, limit: 100 },
  });
  const closedAlert = await post(controller, `${operationalAlertPath}/close`, { reason: 'Fila normalizada', evidenceReference: 'OBS-OP-02' });
  const observedAlertDay = observedAlert.json().alert.createdAt.slice(0, 10);
  const datedAlertQuery = new URLSearchParams({ createdFrom: observedAlertDay, createdTo: observedAlertDay,
    reference: observedAlert.json().alert.reference });
  const datedAlertPage = await get(`${operationalAlertsPath}?${datedAlertQuery}`, technicalActor);
  assert.equal(datedAlertPage.alerts[0].id, observedAlert.json().alert.id);
  assert.deepEqual(datedAlertPage.statusCounts, { OPEN: '0', ACKNOWLEDGED: '0', CLOSED: '1' });
  assert.deepEqual(await get(`${operationalAlertsPath}/export?${datedAlertQuery}`, technicalActor), {
    schemaVersion: 1, ...datedAlertPage, filters: { status: null, limit: 100, ...Object.fromEntries(datedAlertQuery) },
  });
  assert.equal(closedAlert.statusCode, 200, closedAlert.payload);
  const alertClosureDay = closedAlert.json().alert.history.find(event => event.action === 'close').occurredAt.slice(0, 10);
  const closedAlertQuery = new URLSearchParams({ closedFrom: alertClosureDay, closedTo: alertClosureDay, reference: observedAlert.json().alert.reference });
  const alertClosurePage = await get(`${operationalAlertsPath}?${closedAlertQuery}`, technicalActor);
  const alertTargetQuery = new URLSearchParams(closedAlertQuery);
  alertTargetQuery.set('resolutionTargetMinutes', '525600');
  const alertTargetPage = await get(`${operationalAlertsPath}?${alertTargetQuery}`, technicalActor);
  assert.equal(alertTargetPage.alerts[0].resolutionTargetStatus, 'WITHIN');
  assert.equal(alertTargetPage.resolutionTarget.withinCount, '1');
  assert.equal((await get(`${operationalAlertsPath}/export?${alertTargetQuery}`, technicalActor)).filters.resolutionTargetMinutes, 525600);
  assert.deepEqual(alertClosurePage.alerts.map(row => row.id), [observedAlert.json().alert.id]);
  assert.equal(alertClosurePage.resolution.count, '1');
  assert.deepEqual(await get(`${operationalAlertsPath}/export?${closedAlertQuery}`, technicalActor), {
    schemaVersion: 1, ...alertClosurePage, filters: { status: null, limit: 100, ...Object.fromEntries(closedAlertQuery) },
  });
  const closedOperationalAlerts = await get(`${operationalAlertsPath}?status=CLOSED`, technicalActor);
  assert.equal(closedOperationalAlerts.alerts[0].history.length, 2);
  const alertDossierPath = `${operationalAlertsPath}/${observedAlert.json().alert.id}/export`;
  await get(alertDossierPath, requester, 403);
  await get(`${operationalAlertsPath}/${randomUUID()}/export`, technicalActor, 404);
  const alertDossierFile = await app.inject({ url: alertDossierPath, headers: { cookie: technicalActor } });
  assert.equal(alertDossierFile.statusCode, 200, alertDossierFile.payload);
  assert.equal(alertDossierFile.headers['content-disposition'], 'attachment; filename="dossie-alerta-operacional.json"');
  assert.equal(alertDossierFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(alertDossierFile.json(), { schemaVersion: 1, alert: closedOperationalAlerts.alerts.find(row => row.id === observedAlert.json().alert.id) });
  const alertExportPath = `${operationalAlertsPath}/export?status=CLOSED`;
  await get(alertExportPath, requester, 403);
  const alertDownload = await app.inject({ url: alertExportPath, headers: { cookie: technicalActor } });
  assert.equal(alertDownload.statusCode, 200, alertDownload.payload);
  assert.equal(alertDownload.headers['content-disposition'], 'attachment; filename="alertas-operacionais.json"');
  assert.equal(alertDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(alertDownload.json(), { schemaVersion: 1, ...closedOperationalAlerts, filters: { status: 'CLOSED', limit: 100 } });
  for (const suffix of ['A', 'B']) {
    const pagingAlert = await post(technicalActor, operationalAlertsPath, { reference: `OPS-PAGINA-${suffix}`, category: 'PROCESS',
      severity: 'LOW', summary: 'Ocorrência para verificar a página seguinte', evidenceReference: `EVID-PAGINA-${suffix}` });
    assert.equal(pagingAlert.statusCode, 201, pagingAlert.payload);
  }
  const alertPageScope = 'reference=OPS-PAGINA-&limit=1';
  const alertFirstPage = await get(`${operationalAlertsPath}?${alertPageScope}`, technicalActor);
  assert.equal(alertFirstPage.nextCursor, alertFirstPage.alerts[0].id);
  const alertPageQuery = `${alertPageScope}&cursor=${alertFirstPage.nextCursor}`;
  const alertNextPage = await get(`${operationalAlertsPath}?${alertPageQuery}`, technicalActor);
  assert.equal(alertNextPage.alerts.length, 1);
  assert.notEqual(alertNextPage.alerts[0].id, alertFirstPage.alerts[0].id);
  assert.deepEqual(alertNextPage.summary, alertFirstPage.summary);
  assert.equal(alertNextPage.summary.pendingCount, '2');
  assert.deepEqual(await get(`${operationalAlertsPath}/export?${alertPageQuery}`, technicalActor), {
    schemaVersion: 1, ...alertNextPage, filters: { status: null, limit: 1, reference: 'OPS-PAGINA-', cursor: alertFirstPage.nextCursor },
  });

  const traceProduct = await post(masterData, '/api/catalog/products', { sku: 'KIT-RASTRO', name: 'Kit rastreável de teste', unit: 'UN' });
  assert.equal(traceProduct.statusCode, 201, traceProduct.payload);
  const traceBom = await post(planner, '/api/manufacturing/boms', { sku: 'KIT-RASTRO', components: [{ sku: 'KIT', quantity: 1 }] });
  assert.equal(traceBom.statusCode, 201, traceBom.payload);
  const traceBomActivation = await post(productionManager, `/api/manufacturing/boms/${traceBom.json().bill.id}/actions/activate`, { reason: 'Estrutura do teste de rastreio' });
  assert.equal(traceBomActivation.statusCode, 200, traceBomActivation.payload);
  const inputOrder = await post(planner, productionUrl, { sku: 'KIT', quantity: 1 });
  assert.equal(inputOrder.statusCode, 201, inputOrder.payload);
  const traceInputActions = `${productionUrl}/${inputOrder.json().order.id}/actions`;
  assert.equal((await post(productionManager, `${traceInputActions}/release`, { reason: 'Preparar lote insumo' })).statusCode, 200);
  const inputLot = await post(operator, `${traceInputActions}/complete`, { lotCode: 'LOTE-INSUMO', reason: 'Fabricar lote de insumo' });
  assert.equal(inputLot.statusCode, 200, inputLot.payload);
  const traceCount = await post(controller, lotStockBase, { sku: 'KIT', lotCode: 'LOTE-INSUMO', action: 'initialize', quantity: 1, reason: 'Lote insumo conferido' });
  assert.equal(traceCount.statusCode, 200, traceCount.payload);
  const outputOrder = await post(planner, productionUrl, { sku: 'KIT-RASTRO', quantity: 1 });
  assert.equal(outputOrder.statusCode, 201, outputOrder.payload);
  const outputActions = `${productionUrl}/${outputOrder.json().order.id}/actions`;
  assert.equal((await post(productionManager, `${outputActions}/release`, { reason: 'Preparar montagem rastreável' })).statusCode, 200);
  const outputLot = await post(operator, `${outputActions}/complete`, { lotCode: 'LOTE-MONTADO', reason: 'Consumo de insumo identificado',
    inputLots: [{ sku: 'KIT', lotCode: 'LOTE-INSUMO', quantity: 1 }] });
  assert.equal(outputLot.statusCode, 200, outputLot.payload);
  const { lot: tracedLot } = await get('/api/production/lots?sku=KIT-RASTRO&lotCode=LOTE-MONTADO', planner);
  assert.deepEqual(tracedLot.inputLots.map(({ sku, lotCode, quantity }) => [sku, lotCode, String(quantity)]), [['KIT', 'LOTE-INSUMO', '1']]);
  const { lot: usedInput } = await get('/api/production/lots?sku=KIT&lotCode=LOTE-INSUMO', planner);
  assert.ok(usedInput.usedIn.some(row => row.lotCode === 'LOTE-MONTADO' && row.sku === 'KIT-RASTRO'));
  const { lot: inputStock } = await get(`${lotStockBase}?sku=KIT&lotCode=LOTE-INSUMO`, warehouse);
  assert.equal(inputStock.quantity, '0');
  assert.ok(inputStock.events.some(event => event.action === 'production_consume' && event.quantity === '1'));
  const lotReversalEvidencePath = `${lotStockBase}/reversal-evidence?sku=KIT&lotCode=LOTE-INSUMO`;
  await get(lotReversalEvidencePath, planner, 403);
  const lotReversalEvidence = await get(lotReversalEvidencePath, warehouse);
  assert.equal(lotReversalEvidence.status, 'BLOCKING_EVIDENCE');
  assert.equal(lotReversalEvidence.quantity, '0');
  assert.equal(lotReversalEvidence.productionConsumption.quantity, '1');
  const lotEvidenceExportPath = `${lotStockBase}/reversal-evidence/export?sku=KIT&lotCode=LOTE-INSUMO`;
  await get(lotEvidenceExportPath, planner, 403);
  const lotEvidenceDownload = await app.inject({ url: lotEvidenceExportPath, headers: { cookie: warehouse } });
  assert.equal(lotEvidenceDownload.statusCode, 200, lotEvidenceDownload.payload);
  assert.equal(lotEvidenceDownload.headers['content-disposition'], 'attachment; filename="evidencia-estorno-lote.json"');
  assert.equal(lotEvidenceDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(lotEvidenceDownload.json(), { schemaVersion: 1, ...lotReversalEvidence });
  const lotDossierPath = '/api/production/lots/export?sku=KIT&lotCode=LOTE-INSUMO';
  await get(lotDossierPath, requester, 403);
  assert.deepEqual(await get(lotDossierPath, planner), { schemaVersion: 1, lot: usedInput, stock: null });
  const lotDossierDownload = await app.inject({ url: lotDossierPath, headers: { cookie: warehouse } });
  assert.equal(lotDossierDownload.statusCode, 200, lotDossierDownload.payload);
  assert.equal(lotDossierDownload.headers['content-disposition'], 'attachment; filename="dossie-lote-producao.json"');
  assert.equal(lotDossierDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(lotDossierDownload.json(), { schemaVersion: 1, lot: usedInput, stock: inputStock });
  const issueLotSelection = { sku: 'KIT-RASTRO', lotCode: 'LOTE-MONTADO' };
  const issueLotCount = await post(controller, lotStockBase, { ...issueLotSelection, action: 'initialize', quantity: 1, reason: 'Conferência do lote a transferir' });
  assert.equal(issueLotCount.statusCode, 200, issueLotCount.payload);
  const issueLotItems = [{ ...issueLotSelection, quantity: 1 }];
  const issueTransfer = await post(warehouse, transferPath, { destinationBranchId: 'horizonte-mg', reference: 'MT-BAIXA-LOTE',
    reason: 'Transferir lote para consumo físico no destino', items: issueLotItems });
  assert.equal(issueTransfer.statusCode, 201, issueTransfer.payload);
  const issueTransferActions = `${transferPath}/${issueTransfer.json().transfer.id}/actions`;
  assert.equal((await post(warehouse, `${issueTransferActions}/dispatch`, { reason: 'Despacho identificado' })).statusCode, 200);
  assert.equal((await post(receivingWarehouse, `${issueTransferActions}/receive`, { receiptReference: 'REC-BAIXA-LOTE',
    reason: 'Recebimento no destino', items: issueLotItems })).statusCode, 200);
  const issueLot = (await get('/api/stock/transferred-lots', receivingWarehouse)).lots.find(row => row.lotCode === issueLotSelection.lotCode);
  assert.equal(issueLot.quantity, '1');
  const custodyIssuePath = '/api/stock/transferred-lots/issues';
  const issueRequest = await post(receivingWarehouse, custodyIssuePath, { reportId: issueLot.reportId, quantity: '1',
    evidenceReference: 'BAIXA-LOTE-01', reason: 'Saída física identificada conferida' });
  assert.equal(issueRequest.statusCode, 201, issueRequest.payload);
  const issueReview = await post(remoteController, `${custodyIssuePath}/${issueRequest.json().issue.id}/review`, {
    decision: 'approve', reason: 'Evidência da baixa aprovada no destino',
  });
  assert.equal(issueReview.statusCode, 200, issueReview.payload);
  const approvedCustodyIssues = await get(`${custodyIssuePath}?status=APPROVED`, receivingWarehouse);
  assert.ok(approvedCustodyIssues.issues.some(row => row.id === issueRequest.json().issue.id));
  assert.ok(approvedCustodyIssues.issues.every(row => row.status === 'APPROVED'));
  const issueRegistryExport = `${custodyIssuePath}/export?status=APPROVED`;
  await get(issueRegistryExport, requester, 403);
  const issueRegistryFile = await app.inject({ url: issueRegistryExport, headers: { cookie: receivingWarehouse } });
  assert.equal(issueRegistryFile.statusCode, 200, issueRegistryFile.payload);
  assert.equal(issueRegistryFile.headers['content-disposition'], 'attachment; filename="baixas-custodia.json"');
  assert.equal(issueRegistryFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(issueRegistryFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedCustodyIssues });
  assert.ok(!(await get(`${custodyIssuePath}?status=PENDING`, remoteController)).issues.some(row => row.id === issueRequest.json().issue.id));
  assert.equal((await get(`${custodyIssuePath}?status=INVALID`, remoteController, 400)).code, 'INVALID_CUSTODY_ISSUE_STATUS');
  await get(`${custodyIssuePath}?status=APPROVED`, requester, 403);
  const { lots: issueTrace } = await get(`/api/stock/transferred-lots/trace?${new URLSearchParams(issueLotSelection)}`, receivingWarehouse);
  assert.deepEqual([issueTrace[0].releasedQuantity, issueTrace[0].issuedQuantity, issueTrace[0].protectedQuantity], ['0', '1', '0']);
  assert.equal((await get('/api/stock', receivingWarehouse)).positions.find(item => item.sku === issueLotSelection.sku).onHand, 0);
  const issueReversalPath = '/api/stock/transferred-lots/issue-reversals';
  await get(issueReversalPath, requester, 403);
  const reversedIssueId = issueRequest.json().issue.id;
  const issueReversal = await post(receivingWarehouse, issueReversalPath, { issueId: reversedIssueId,
    evidenceReference: 'ESTORNO-CUSTODIA-01', reason: 'Retorno físico do lote verificado na filial' });
  assert.equal(issueReversal.statusCode, 201, issueReversal.payload);
  const approvedIssueReversal = await post(remoteController, `${issueReversalPath}/${issueReversal.json().reversal.id}/review`, {
    decision: 'approve', reason: 'Conferência independente do retorno à custódia',
  });
  assert.equal(approvedIssueReversal.statusCode, 200, approvedIssueReversal.payload);
  const approvedCustodyReversals = await get(`${issueReversalPath}?status=APPROVED`, remoteController);
  assert.ok(approvedCustodyReversals.reversals.some(row => row.id === issueReversal.json().reversal.id));
  assert.ok(approvedCustodyReversals.reversals.every(row => row.status === 'APPROVED'));
  assert.ok(!(await get(`${issueReversalPath}?status=PENDING`, receivingWarehouse)).reversals.some(row => row.id === issueReversal.json().reversal.id));
  assert.equal((await get(`${issueReversalPath}?status=INVALID`, remoteController, 400)).code, 'INVALID_CUSTODY_ISSUE_REVERSAL_STATUS');
  await get(`${issueReversalPath}?status=APPROVED`, requester, 403);
  const reversalRegistryPath = `${issueReversalPath}/export?status=APPROVED`;
  await get(reversalRegistryPath, requester, 403);
  const reversalRegistryFile = await app.inject({ url: reversalRegistryPath, headers: { cookie: remoteController } });
  assert.equal(reversalRegistryFile.statusCode, 200, reversalRegistryFile.payload);
  assert.equal(reversalRegistryFile.headers['content-disposition'], 'attachment; filename="estornos-baixas-custodia.json"');
  assert.equal(reversalRegistryFile.headers['cache-control'], 'private, no-store');
  assert.deepEqual(reversalRegistryFile.json(), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedCustodyReversals });
  const scopedCustodyFilters = { status: 'APPROVED', issueId: reversedIssueId, sku: issueLotSelection.sku };
  const scopedCustodyQuery = new URLSearchParams({ ...scopedCustodyFilters, limit: '1' });
  const scopedCustodyPage = await get(`${issueReversalPath}?${scopedCustodyQuery}`, remoteController);
  assert.equal(scopedCustodyPage.total, '1');
  assert.equal(scopedCustodyPage.reversals[0].id, issueReversal.json().reversal.id);
  assert.deepEqual(await get(`${issueReversalPath}/export?${scopedCustodyQuery}`, remoteController),
    { schemaVersion: 1, filters: { ...scopedCustodyFilters, limit: 1 }, ...scopedCustodyPage });
  const reversalDossierPath = `${issueReversalPath}/${issueReversal.json().reversal.id}/export`;
  await get(reversalDossierPath, requester, 403);
  await get(reversalDossierPath, warehouse, 404);
  const reversalDossierFile = await app.inject({ url: reversalDossierPath, headers: { cookie: remoteController } });
  assert.equal(reversalDossierFile.statusCode, 200, reversalDossierFile.payload);
  assert.equal(reversalDossierFile.headers['cache-control'], 'private, no-store');
  assert.equal(reversalDossierFile.headers['content-disposition'], 'attachment; filename="dossie-estorno-baixa-custodia.json"');
  const reversalDossier = reversalDossierFile.json();
  assert.equal(reversalDossier.issue.id, reversedIssueId);
  assert.deepEqual(reversalDossier.reversal, approvedIssueReversal.json().reversal);
  assert.deepEqual(reversalDossier.allocations.map(row => row.quantity), ['1']);
  assert.deepEqual(reversalDossier.movements.map(row => row.onHandDelta), ['-1', '1']);
  const { lots: restoredTrace } = await get(`/api/stock/transferred-lots/trace?${new URLSearchParams(issueLotSelection)}`, receivingWarehouse);
  assert.deepEqual([restoredTrace[0].issuedQuantity, restoredTrace[0].reversedQuantity, restoredTrace[0].protectedQuantity], ['0', '1', '1']);
  const restoredPosition = (await get('/api/stock', receivingWarehouse)).positions.find(item => item.sku === issueLotSelection.sku);
  assert.equal(restoredPosition.onHand, 1);
  assert.equal(restoredPosition.lotTracked, 1);
  const custodyReconciliationPath = `/api/stock/transferred-lots/reconciliation?${new URLSearchParams({ sku: issueLotSelection.sku })}`;
  await get(custodyReconciliationPath, requester, 403);
  assert.deepEqual((await get(custodyReconciliationPath, warehouse)).rows, []);
  const custodyReconciliation = await get(custodyReconciliationPath, receivingWarehouse);
  const reconciledCustody = custodyReconciliation.rows[0];
  assert.ok(reconciledCustody, 'A filial de destino deve conciliar o lote protegido restaurado');
  assert.deepEqual([reconciledCustody.protectedQuantity, reconciledCustody.issuedQuantity, reconciledCustody.reversedQuantity], ['1', '0', '1']);
  assert.deepEqual(reconciledCustody.issues, []);
  const custodyReconciliationExportPath = `/api/stock/transferred-lots/reconciliation/export?${new URLSearchParams({ sku: issueLotSelection.sku })}`;
  await get(custodyReconciliationExportPath, requester, 403);
  const custodyReportDownload = await app.inject({ url: custodyReconciliationExportPath, headers: { cookie: receivingWarehouse } });
  assert.equal(custodyReportDownload.statusCode, 200, custodyReportDownload.payload);
  assert.equal(custodyReportDownload.headers['content-disposition'], 'attachment; filename="conciliacao-lotes-custodia.json"');
  assert.equal(custodyReportDownload.headers['cache-control'], 'private, no-store');
  assert.deepEqual(custodyReportDownload.json(), { schemaVersion: 1, ...custodyReconciliation, filters: { sku: issueLotSelection.sku, limit: 50 } });
  const firstCustodyPage = await get(`${custodyReconciliationPath}&pagination=1&limit=1`, receivingWarehouse);
  assert.equal(firstCustodyPage.filteredCount, '1');
  assert.equal(firstCustodyPage.nextCursor, null);
  assert.deepEqual(firstCustodyPage.rows, [reconciledCustody]);
  const summarizedCustody = await get(`${custodyReconciliationPath}&pagination=1&summary=1&limit=1`, receivingWarehouse);
  assert.equal(BigInt(summarizedCustody.summary.matched) + BigInt(summarizedCustody.summary.divergent), BigInt(summarizedCustody.filteredCount));
  assert.deepEqual((await get(`${custodyReconciliationExportPath}&pagination=1&summary=1&limit=1`, receivingWarehouse)).summary,
    summarizedCustody.summary);
  assert.deepEqual(await get(`${custodyReconciliationPath}&status=MATCHED`, receivingWarehouse), custodyReconciliation);
  assert.deepEqual(await get(`${custodyReconciliationExportPath}&status=MATCHED`, receivingWarehouse), {
    schemaVersion: 1, ...custodyReconciliation, filters: { sku: issueLotSelection.sku, limit: 50, status: 'MATCHED' },
  });
  assert.deepEqual(await get(`${custodyReconciliationPath}&issue=MOVEMENT_MISMATCH`, receivingWarehouse), { rows: [], truncated: false });
  assert.deepEqual(await get(`${custodyReconciliationPath}&details=1`, receivingWarehouse), {
    ...custodyReconciliation,
    evidence: { receipts: { entries: [], truncated: false }, allocations: { entries: [], truncated: false },
      movements: { entries: [], truncated: false } },
  });
  await get('/api/stock/transferred-lots/reconciliation?details=1', receivingWarehouse, 400);
  const fullCustodySelection = '&details=1&evidenceScope=ALL';
  const custodyDossier = await get(`${custodyReconciliationPath}${fullCustodySelection}`, receivingWarehouse);
  assert.deepEqual(custodyDossier.rows, custodyReconciliation.rows);
  assert.ok(custodyDossier.evidence.receipts.entries.some(row => row.lotCode === issueLotSelection.lotCode && !row.quantityMismatch));
  assert.ok(custodyDossier.evidence.allocations.entries.some(row => row.purpose === 'ISSUE' && row.matchesScope));
  assert.deepEqual(new Set(custodyDossier.evidence.movements.entries.map(row => row.sourceType)),
    new Set(['custody_lot_issue', 'custody_lot_issue_reversal']));
  assert.equal(custodyDossier.evidence.movements.total, '2');
  assert.deepEqual(await get(`${custodyReconciliationExportPath}${fullCustodySelection}`, receivingWarehouse), {
    schemaVersion: 1, ...custodyDossier, filters: { sku: issueLotSelection.sku, limit: 50, details: '1', evidenceScope: 'ALL' },
  });
  assert.deepEqual(await get(`${custodyReconciliationPath}${fullCustodySelection}`, warehouse), { rows: [], truncated: false });

  const beforeOutputReversal = (await get('/api/stock', warehouse)).positions;
  const reversibleOrder = await post(planner, productionUrl, { sku: 'KIT', quantity: 1 });
  assert.equal(reversibleOrder.statusCode, 201, reversibleOrder.payload);
  const outputReversalActions = `${productionUrl}/${reversibleOrder.json().order.id}/actions`;
  assert.equal((await post(productionManager, `${outputReversalActions}/release`, { reason: 'Liberar lote sintético para teste de estorno' })).statusCode, 200);
  const reversibleOutput = await post(operator, `${outputReversalActions}/complete`, { lotCode: 'LOTE-ESTORNO', reason: 'Registro inicial do lote conferível' });
  assert.equal(reversibleOutput.statusCode, 200, reversibleOutput.payload);
  const outputToReverse = reversibleOutput.json().order.reports.find(row => row.lotCode === 'LOTE-ESTORNO');
  const outputCount = await post(controller, lotStockBase, { sku: 'KIT', lotCode: 'LOTE-ESTORNO', action: 'initialize', quantity: 1, reason: 'Contagem integral antes do estorno' });
  assert.equal(outputCount.statusCode, 200, outputCount.payload);
  const reverseOutputPath = `${outputReversalActions}/reverse-output`;
  const reverseOutputInput = { reportId: outputToReverse.id, reason: 'Corrigir produção integral após conferência' };
  assert.equal((await post(operator, reverseOutputPath, reverseOutputInput)).statusCode, 403);
  const reversedOutput = await post(productionManager, reverseOutputPath, reverseOutputInput);
  assert.equal(reversedOutput.statusCode, 200, reversedOutput.payload);
  assert.equal(reversedOutput.json().order.producedQuantity, 0);
  const reversedInputCostPath = `${productionUrl}/${reversibleOrder.json().order.id}/input-cost-preview`;
  const reversedInputCostScenario = { currency: 'BRL', unitCosts: [{ sku: 'CAIXA', unitCostMinor: '125' }], includeMovementCost: true };
  const reversedInputCost = await post(productionManager, reversedInputCostPath, reversedInputCostScenario);
  assert.equal(reversedInputCost.statusCode, 200, reversedInputCost.payload);
  assert.deepEqual(reversedInputCost.json().comparison, { processedQuantity: '0',
    inputs: [{ sku: 'CAIXA', expectedQuantity: '0', consumedQuantity: '0', varianceQuantity: '0' }],
  });
  assert.deepEqual(reversedInputCost.json().movementCosts.pricedSubtotals,
    { issuedMinor: '125', returnedMinor: '125', netMinor: '0' });
  assert.deepEqual(reversedInputCost.json().movementCosts.inputs[0].origins.find(row => row.sourceType === 'production_output_reversal'),
    { sourceType: 'production_output_reversal', issuedMinor: '0', returnedMinor: '125', netMinor: '-125' });
  assert.deepEqual((await post(productionManager, `${reversedInputCostPath}/export`, reversedInputCostScenario)).json(),
    { schemaVersion: 1, assumptions: reversedInputCostScenario, preview: reversedInputCost.json() });
  assert.ok(reversedOutput.json().order.reports.find(row => row.id === outputToReverse.id).reversal);
  const stockAfterOutputReversal = (await get('/api/stock', warehouse)).positions;
  for (const sku of ['KIT', 'CAIXA']) {
    assert.equal(stockAfterOutputReversal.find(row => row.sku === sku).onHand, beforeOutputReversal.find(row => row.sku === sku).onHand);
  }
  assert.equal((await post(productionManager, reverseOutputPath, reverseOutputInput)).statusCode, 409);
  const reversedOutputQuery = '?sku=KIT&lotCode=LOTE-ESTORNO';
  const reversedOutputTrace = await get(`/api/production/lots/export${reversedOutputQuery}`, warehouse);
  const outputReversal = reversedOutput.json().order.reports.find(row => row.id === outputToReverse.id).reversal;
  assert.equal(reversedOutputTrace.lot.outputReversal.id, outputReversal.id);
  assert.deepEqual(reversedOutputTrace.lot.outputReversal, reversedOutputTrace.stock.outputReversal);
  assert.equal(reversedOutputTrace.stock.quantity, '0');
  const reversedOutputQueue = await get(`${lotStockBase}/queue?sku=KIT&reversalStatus=REVERSED`, warehouse);
  assert.ok(reversedOutputQueue.lots.some(row => row.lotCode === 'LOTE-ESTORNO' && row.outputReversal.id === outputReversal.id));

  const replacementClosing = await post(controller, closingProposalsPath, { ...closingRequest, reason: 'Nova proposta após o estorno integral' });
  assert.equal(replacementClosing.statusCode, 201, replacementClosing.payload);
  const replacementClosingId = replacementClosing.json().proposal.id;
  assert.notEqual(replacementClosingId, closingDraftId);
  const replacementApproval = await post(localAccountingManager, `${closingProposalsPath}/${replacementClosingId}/review`, {
    decision: 'approve', reason: 'Nova revisão após a conferência do estorno',
  });
  assert.equal(replacementApproval.statusCode, 200, replacementApproval.payload);
  const reappliedClosing = await post(localAccountingManager, `${closingProposalsPath}/${replacementClosingId}/post`, postingReason);
  assert.equal(reappliedClosing.statusCode, 200, reappliedClosing.payload);
  assert.equal(reappliedClosing.json().posting.supersedesPostingId, postedClosing.json().posting.id);
  assert.equal((await get(readinessPath, localAccountingManager)).ready, true);
  const closingChain = (await get(`${closingProposalsPath}?period=2027-01`, controller)).proposals;
  assert.equal(closingChain.find(row => row.id === closingDraftId).posting.reversal.id, postedReversal.json().reversal.id);
  assert.equal(closingChain.find(row => row.id === replacementClosingId).posting.reversal, null);
  assert.equal((await get('/api/accounting/reconciliation?period=2027-01', controller)).balanced, true);
  const companyClose = await post(localAccountingManager, '/api/accounting/periods/2027-01/actions/close', {
    reason: 'Fechar competência após a nova efetivação de resultado',
  });
  assert.equal(companyClose.statusCode, 200, companyClose.payload);
  assert.equal(companyClose.json().period.status, 'CLOSED');
});
