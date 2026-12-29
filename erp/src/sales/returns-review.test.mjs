import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { exportSalesInvoiceRefundWorklist, exportSalesReturnsReview, getSalesInvoiceReturnsDossier,
  listSalesInvoiceRefundWorklist, listSalesReturnsReview } from './returns-review.mjs';

const actor = { companyId: 'a', branchId: 'sp', id: 'controller', role: 'controller' };
const url = process.env.ERP_TEST_DATABASE_URL;

test('conferência de devoluções valida perfil e filtros antes da leitura', async () => {
  await assert.rejects(listSalesReturnsReview(null, { ...actor, role: 'sales' }), { code: 'SALES_RETURN_REVIEW_ACCESS_DENIED' });
  await assert.rejects(listSalesReturnsReview(null, actor, { currency: 'brl' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { from: '2026-12-20', to: '2026-12-19' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(exportSalesReturnsReview(null, { ...actor, role: 'sales' }), { code: 'SALES_RETURN_REVIEW_ACCESS_DENIED' });
  await assert.rejects(exportSalesReturnsReview(null, actor, { limit: 101 }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { exception: 'PARTIAL' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { lotStockBreakdown: '0' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { orderId: 'PED-1' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { returnId: ['DEV-1'] }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { refundId: 'REEMB-1\0' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { sku: ['A'] }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { lotCode: 'LOTE %' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { refundFrom: '2026-02-30' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesReturnsReview(null, actor, { refundFrom: '2026-12-22', refundTo: '2026-12-21' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  for (const selection of [{ minCreditMinor: '1.5' }, { maxCreditMinor: '20\n' }, { minCreditMinor: '20', maxCreditMinor: '10' }]) {
    await assert.rejects(listSalesReturnsReview(null, actor, selection), { code: 'SALES_RETURN_REVIEW_INVALID_CREDIT_RANGE' });
  }
  await assert.rejects(listSalesReturnsReview(null, actor, { cursor: 'invalido' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  const invalidInstant = Buffer.from(JSON.stringify(['2026-02-30T00:00:00.000000Z', randomUUID(), 'DEV-1'])).toString('base64url');
  await assert.rejects(listSalesReturnsReview(null, actor, { cursor: invalidInstant }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, { ...actor, role: 'sales' }, randomUUID(), 'FAT-1'),
    { code: 'SALES_RETURN_REVIEW_ACCESS_DENIED' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, actor, randomUUID(), 'FAT-1', { limit: 101 }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, actor, randomUUID(), 'FAT-1', { refundProgress: 'PENDING' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, actor, randomUUID(), 'FAT-1', { returnMovementEvidence: '0' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, actor, randomUUID(), 'FAT-1', { returnMovementStatus: ['ISSUES'] }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, actor, randomUUID(), 'FAT-1', { invoiceQuantityEvidence: '0' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(null, actor, randomUUID(), 'FAT-1', { lotCode: ['LOTE-1'] }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
});

test('confere reembolsos com extrato, separa moedas e mantém valores exatos além da página', { skip: !url }, async t => {
  const schema = `erp_returns_review_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../manufacturing/010-bills-of-materials.sql', '../production/011-production-orders.sql',
    '../production/039-production-reports.sql', '../production/044-production-loss.sql', '../production/061-production-output-lots.sql',
    '../production/062-production-lot-stock.sql', '../production/065-sales-production-lots.sql', '../production/068-sales-lot-returns.sql',
    '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql', '../bank/109-sale-refund-bank-reconciliation.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('a','Empresa'), ('b','Outra empresa');
    INSERT INTO erp_branch VALUES ('a','sp','Matriz','BR-SP'), ('a','mg','Filial','BR-MG'), ('b','sp','Matriz','BR-SP')`);
  const document = { id: 'DEV-1', occurredAt: '2026-12-20T01:30:00Z', invoiceId: 'FAT-1', reason: 'Devolução conferida',
    lotInspectionReference: 'CONF-1', items: [{ sku: 'A', shipmentId: 'EXP-1', positionId: 'principal', lotCode: 'LOTE-1', quantity: 2 },
      { sku: 'B', shipmentId: 'EXP-1', positionId: 'principal', quantity: 1 }], amountMinor: Number.MAX_SAFE_INTEGER };
  const bankId = randomUUID();
  const unconfirmedBankId = randomUUID();
  const refund = { returnId: document.id, id: 'REEMB-1', occurredAt: '2026-12-21T03:00:00Z', amountMinor: 100 };
  const nextRefundDay = '2026-12-22T03:00:00Z';
  async function addSale(scope, currency, returns, refunds = [], invoices = []) {
    const id = randomUUID();
    await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [id, scope.companyId, scope.branchId, { currency, returns, refunds, invoices }]);
    return id;
  }
  const secondReturn = { ...document, id: 'DEV-2', amountMinor: 20, occurredAt: '2026-12-19T13:00:00Z' };
  const originalOrder = await addSale(actor, 'BRL', [document, secondReturn], [
    { ...refund, reconciliation: { statementEntryId: bankId } }, { ...refund, id: 'REEMB-2', amountMinor: 75 },
    { ...refund, id: 'REEMB-3', occurredAt: nextRefundDay, amountMinor: 50, reconciliation: { statementEntryId: unconfirmedBankId } },
    { ...refund, returnId: secondReturn.id, id: 'REEMB-4', occurredAt: nextRefundDay, amountMinor: 20 },
  ], [{ id: document.invoiceId, refundableMinor: 99 }]);
  await addSale(actor, 'BRL', [{ ...document, amountMinor: 10, occurredAt: '2026-12-19T23:00:00Z' }]);
  await addSale(actor, 'USD', [{ ...document, amountMinor: 250 }]);
  const otherBranchOrder = await addSale({ ...actor, branchId: 'mg' }, 'BRL', [document]);
  const otherCompanyOrder = await addSale({ ...actor, companyId: 'b' }, 'BRL', [document]);
  const billId = randomUUID();
  const lotOrder = randomUUID();
  const lotReport = randomUUID();
  const lotEvent = randomUUID();
  const secondLotEvent = randomUUID();
  await db.query(`INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('a','A','Produto','UN')`);
  await db.query("INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand) VALUES ('a','sp','A',10)");
  await db.query(`INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
    VALUES ($1,'a','A',1,'DRAFT','planner')`, [billId]);
  await db.query(`INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by)
    VALUES ($1,'a','sp','A',$2,1,10,'DRAFT','planner')`, [lotOrder, billId]);
  await db.query(`INSERT INTO erp_production_report (id, company_id, order_id, quantity, reported_by, reason, lot_branch_id, lot_sku, lot_code)
    VALUES ($1,'a',$2,10,'operator','fixture','sp','A','LOTE-1')`, [lotReport, lotOrder]);
  await db.query(`INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity) VALUES ($1,'a','sp','A',10)`, [lotReport]);
  await db.query(`UPDATE erp_sales_order SET snapshot = snapshot || $2::jsonb WHERE id = $1`, [originalOrder, {
    stockEffects: [document, secondReturn].map((record, index) => ({ id: `S-${index + 1}`, kind: 'RETURN', reference: record.id })),
  }]);
  await db.query(`INSERT INTO erp_production_lot_stock_event
    (id, report_id, action, quantity, actor_id, reason, sale_order_id, sale_stock_effect_id)
    VALUES ($1,$3,'sale_return',2,'warehouse','fixture',$4,'S-1'),
      ($2,$3,'sale_return',1,'warehouse','fixture',$4,'S-2')`, [lotEvent, secondLotEvent, lotReport, originalOrder]);
  const account = randomUUID();
  await db.query(`INSERT INTO erp_bank_statement_account (id, company_id, branch_id, code, label, registered_by)
    VALUES ($1,'a','sp','C1','Conta','treasury')`, [account]);
  await db.query(`INSERT INTO erp_bank_statement_entry (id, company_id, branch_id, account_id, reference, posted_on,
    currency, direction, amount_minor, imported_by, matched_sale_id, matched_refund_id, sale_matched_by, sale_matched_at)
    VALUES ($1,'a','sp',$2,'EXTRATO-1','2026-12-21','BRL','DEBIT',100,'treasury',$3,'REEMB-1','controller',now())`, [bankId, account, originalOrder]);

  const filters = { from: '2026-12-19', to: '2026-12-19', limit: 1, currency: 'BRL' };
  const report = await listSalesReturnsReview(db, actor, filters);
  assert.equal(report.timeZone, 'America/Sao_Paulo');
  assert.equal(report.truncated, true);
  assert.deepEqual(report.summary, [{ currency: 'BRL', returnCount: '3', creditMinor: '9007199254741021', pendingRefundMinor: '145',
    reconciledRefundMinor: '100', residualCreditMinor: '9007199254740776', noRefundCount: '1', partialRefundCount: '1', fullRefundCount: '1' }]);
  assert.deepEqual(report.orderSummary, [{ orderId: originalOrder, currency: 'BRL', returnCount: '2', creditMinor: '9007199254741011',
    pendingRefundMinor: '145', reconciledRefundMinor: '100', residualCreditMinor: '9007199254740766', noRefundCount: '0', partialRefundCount: '1', fullRefundCount: '1' }]);
  assert.equal(report.returns[0].orderId, originalOrder);
  const highCredit = { ...filters, minCreditMinor: '9007199254740991', maxCreditMinor: '9007199254740991' };
  const highCreditPage = await listSalesReturnsReview(db, actor, highCredit);
  assert.deepEqual(highCreditPage.returns, report.returns);
  assert.equal(highCreditPage.summary[0].creditMinor, '9007199254740991');
  assert.equal(highCreditPage.summary[0].returnCount, '1');
  assert.equal(highCreditPage.truncated, false);
  assert.deepEqual(await exportSalesReturnsReview(db, actor, highCredit), { schemaVersion: 1, ...highCreditPage });
  assert.deepEqual((await listSalesReturnsReview(db, actor, { ...filters, maxCreditMinor: '20' })).summary
    .map(({ creditMinor, returnCount }) => [creditMinor, returnCount]), [['30', '2']]);
  assert.equal(report.returns[0].lotInspectionReference, 'CONF-1');
  assert.deepEqual(report.returns[0].items.map(item => [item.sku, item.lotCode, item.quantity]), [['A', 'LOTE-1', '2'], ['B', null, '1']]);
  assert.deepEqual(report.returns[0].lotStockEvidence, [{ sku: 'A', lotCode: 'LOTE-1', expectedQuantity: '2',
    recordedQuantity: '2', differenceQuantity: '0', status: 'MATCHED', eventIds: [lotEvent] }]);
  const itemFilters = { ...filters, sku: ' a ', lotCode: 'lote-1' };
  const matchingItems = await listSalesReturnsReview(db, actor, itemFilters);
  assert.deepEqual(matchingItems, { ...report, sku: 'A', lotCode: 'LOTE-1' });
  const itemPage = await exportSalesReturnsReview(db, actor, { ...itemFilters, cursor: matchingItems.nextCursor });
  assert.equal(itemPage.sku, 'A');
  assert.equal(itemPage.lotCode, 'LOTE-1');
  assert.deepEqual(itemPage.summary, matchingItems.summary);
  assert.notEqual(itemPage.returns[0].orderId, matchingItems.returns[0].orderId);
  const differentItems = await listSalesReturnsReview(db, actor, { ...itemFilters, sku: 'B' });
  assert.deepEqual(differentItems.returns, []);
  assert.deepEqual(differentItems.summary, []);
  const lotEvidence = await listSalesReturnsReview(db, actor, { ...filters, limit: 10 });
  assert.deepEqual(lotEvidence.returns.find(row => row.returnId === secondReturn.id).lotStockEvidence,
    [{ sku: 'A', lotCode: 'LOTE-1', expectedQuantity: '2', recordedQuantity: '1', differenceQuantity: '-1',
      status: 'DIVERGENT', eventIds: [secondLotEvent] }]);
  assert.deepEqual(lotEvidence.returns.find(row => row.orderId !== originalOrder).lotStockEvidence,
    [{ sku: 'A', lotCode: 'LOTE-1', expectedQuantity: '2', recordedQuantity: '0', differenceQuantity: '-2',
      status: 'MISSING', eventIds: [] }]);
  assert.deepEqual((await listSalesReturnsReview(db, actor, { ...filters, lotStockStatus: 'MATCHED' })).returns, report.returns);
  const divergentLots = await listSalesReturnsReview(db, actor, { ...filters, lotStockStatus: 'DIVERGENT', refundProgress: 'FULL' });
  assert.deepEqual(divergentLots.returns.map(row => row.returnId), [secondReturn.id]);
  assert.equal(divergentLots.summary[0].returnCount, '1');
  const missingLots = { ...filters, currency: undefined, lotStockStatus: 'MISSING' };
  const missingFirst = await listSalesReturnsReview(db, actor, missingLots);
  assert.equal(missingFirst.truncated, true);
  assert.deepEqual(missingFirst.summary.map(row => [row.currency, row.returnCount]), [['BRL', '1'], ['USD', '1']]);
  const missingNext = await exportSalesReturnsReview(db, actor, { ...missingLots, cursor: missingFirst.nextCursor });
  assert.equal(missingNext.lotStockStatus, 'MISSING');
  assert.deepEqual(missingNext.summary, missingFirst.summary);
  assert.notEqual(missingNext.returns[0].orderId, missingFirst.returns[0].orderId);
  assert.equal(missingNext.returns[0].lotStockEvidence[0].status, 'MISSING');
  assert.equal(missingNext.truncated, false);
  const lotBreakdown = await listSalesReturnsReview(db, actor, { ...filters, currency: undefined, lotStockBreakdown: '1' });
  assert.deepEqual(lotBreakdown.lotStockSummary, [
    { currency: 'BRL', status: 'DIVERGENT', returnCount: '1', creditMinor: '20' },
    { currency: 'BRL', status: 'MATCHED', returnCount: '1', creditMinor: String(Number.MAX_SAFE_INTEGER) },
    { currency: 'BRL', status: 'MISSING', returnCount: '1', creditMinor: '10' },
    { currency: 'USD', status: 'MISSING', returnCount: '1', creditMinor: '250' },
  ]);
  const missingBreakdown = await exportSalesReturnsReview(db, actor, {
    ...missingLots, lotStockBreakdown: '1', cursor: missingFirst.nextCursor,
  });
  assert.deepEqual(missingBreakdown.lotStockSummary, lotBreakdown.lotStockSummary);
  assert.deepEqual(missingBreakdown.returns, missingNext.returns);
  const withoutLot = { ...document, occurredAt: '2001-02-01T10:00:00Z', items: document.items.slice(1) };
  const noLotOrder = await addSale(actor, 'BRL', [withoutLot]);
  const noLot = await listSalesReturnsReview(db, actor, {
    from: '2001-02-01', to: '2001-02-01', lotStockStatus: 'NO_LOT', lotStockBreakdown: '1',
  });
  assert.deepEqual(noLot.returns.map(row => [row.orderId, row.lotStockEvidence]), [[noLotOrder, []]]);
  assert.deepEqual(noLot.lotStockSummary, [{
    currency: 'BRL', status: 'NO_LOT', returnCount: '1', creditMinor: String(Number.MAX_SAFE_INTEGER),
  }]);
  assert.deepEqual((await listSalesReturnsReview(db, { ...actor, branchId: 'mg' }, { ...missingLots, orderId: noLotOrder })).returns, []);
  await assert.rejects(listSalesReturnsReview(null, actor, { ...filters, lotStockStatus: 'UNKNOWN' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  assert.deepEqual(report.returns[0].refunds.map(row => row.status), ['RECONCILED', 'PENDING', 'LINK_UNCONFIRMED']);
  const stateFilters = { ...filters, refundProgress: 'PARTIAL', refundReconciliationStatus: 'PARTIAL' };
  const statePage = await listSalesReturnsReview(db, actor, stateFilters);
  assert.deepEqual(statePage.returns, report.returns);
  assert.equal(statePage.summary[0].returnCount, '1');
  assert.equal(statePage.summary[0].pendingRefundMinor, '125');
  assert.equal(statePage.summary[0].reconciledRefundMinor, '100');
  assert.equal(statePage.truncated, false);
  assert.equal(statePage.refundProgress, 'PARTIAL');
  assert.equal(statePage.refundReconciliationStatus, 'PARTIAL');
  assert.deepEqual(await exportSalesReturnsReview(db, actor, stateFilters), { schemaVersion: 1, ...statePage });
  assert.deepEqual((await listSalesReturnsReview(db, actor, { ...stateFilters, refundReconciliationStatus: 'RECONCILED' })).returns, []);
  await assert.rejects(listSalesReturnsReview(null, actor, { refundProgress: 'UNKNOWN' }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  const invoiceWithRefunds = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, { limit: 1 });
  assert.deepEqual(invoiceWithRefunds.returns[0].lotStockEvidence, report.returns[0].lotStockEvidence);
  const byStatus = [
    { status: 'PENDING', refundCount: '2', amountMinor: '95' },
    { status: 'LINK_UNCONFIRMED', refundCount: '1', amountMinor: '50' },
    { status: 'RECONCILED', refundCount: '1', amountMinor: '100' },
  ];
  assert.deepEqual(invoiceWithRefunds.refundSummaryByStatus, byStatus);
  assert.deepEqual(invoiceWithRefunds.invoiceRefundSummaryByStatus, byStatus);
  const itemDossierOptions = { sku: ' a ', lotCode: 'lote-1', limit: 1 };
  const itemDossier = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, itemDossierOptions);
  assert.equal(itemDossier.sku, 'A');
  assert.equal(itemDossier.lotCode, 'LOTE-1');
  assert.equal(itemDossier.selectedAllocatedMinor, '99');
  assert.deepEqual(itemDossier.returns, invoiceWithRefunds.returns);
  const nextItemDossier = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { ...itemDossierOptions, cursor: itemDossier.nextCursor });
  assert.deepEqual(nextItemDossier.returns.map(row => row.returnId), [secondReturn.id]);
  assert.deepEqual(nextItemDossier.summary, itemDossier.summary);
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { sku: 'A', cursor: itemDossier.nextCursor }), { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  const splitItemDossier = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { sku: 'B', lotCode: 'LOTE-1' });
  assert.deepEqual(splitItemDossier.returns, []);
  assert.equal(splitItemDossier.summary.returnCount, '0');
  assert.equal(splitItemDossier.selectedAllocatedMinor, '0');
  assert.deepEqual(splitItemDossier.invoiceSummary, invoiceWithRefunds.invoiceSummary);
  assert.deepEqual(splitItemDossier.invoiceRefundSummaryByStatus, byStatus);
  assert.deepEqual(splitItemDossier.refundAllocation, invoiceWithRefunds.refundAllocation);
  assert.equal(invoiceWithRefunds.returnMovements, undefined);
  await db.query(`INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand)
    VALUES ('a','sp','C',1), ('a','mg','A',5)`);
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
    VALUES ('a','sp','A','sales',$1,4,0), ('a','sp','C','sales',$1,1,0), ('a','sp','A','sales',$1,-9,0),
      ('a','sp','A','purchase',$1,5,0), ('a','mg','A','sales',$1,5,0), ('a','sp','A','sales',$2,5,0)`, [originalOrder, otherBranchOrder]);
  const movementOptions = { limit: 1, returnMovementEvidence: '1' };
  const movements = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, movementOptions);
  assert.deepEqual(movements.returnMovements, { scope: 'ORDER', rows: [
    { sku: 'A', expectedQuantity: '4', recordedQuantity: '4', differenceQuantity: '0', movementCount: '1', status: 'MATCHED' },
    { sku: 'B', expectedQuantity: '2', recordedQuantity: '0', differenceQuantity: '-2', movementCount: '0', status: 'MISSING' },
    { sku: 'C', expectedQuantity: '0', recordedQuantity: '1', differenceQuantity: '1', movementCount: '1', status: 'EXTRA' },
  ] });
  const issueMovements = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { limit: '1', returnMovementStatus: 'ISSUES' });
  assert.deepEqual(issueMovements.returnMovements, {
    scope: 'ORDER', statusFilter: 'ISSUES', countsByStatus: { MATCHED: 1, MISSING: 1, EXTRA: 1, DIVERGENT: 0 },
    rows: movements.returnMovements.rows.slice(1),
  });
  assert.deepEqual(issueMovements.returns, movements.returns);
  assert.equal(issueMovements.nextCursor, movements.nextCursor);
  const extras = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { before: '2026-12-18', returnMovementStatus: 'EXTRA' });
  assert.equal(extras.returns.length, 0);
  assert.deepEqual(extras.returnMovements, { ...issueMovements.returnMovements, statusFilter: 'EXTRA',
    rows: movements.returnMovements.rows.slice(2) });
  const filteredMovements = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { ...movementOptions, before: '2026-12-18' });
  assert.equal(filteredMovements.returns.length, 0);
  assert.deepEqual(filteredMovements.returnMovements, movements.returnMovements);
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
    VALUES ('a','sp','A','sales',$1,1,0)`, [originalOrder]);
  const updatedMovements = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, movementOptions);
  assert.deepEqual(updatedMovements.returnMovements.rows[0],
    { sku: 'A', expectedQuantity: '4', recordedQuantity: '5', differenceQuantity: '1', movementCount: '2', status: 'DIVERGENT' });
  const allMovements = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { returnMovementStatus: 'ALL' });
  assert.deepEqual(allMovements.returnMovements, {
    scope: 'ORDER', statusFilter: 'ALL', countsByStatus: { MATCHED: 0, MISSING: 1, EXTRA: 1, DIVERGENT: 1 },
    rows: updatedMovements.returnMovements.rows,
  });
  const auditOptions = { limit: 1, bankEvidence: '1' };
  const audit = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, auditOptions);
  assert.equal(audit.bankEvidence, '1');
  assert.deepEqual(audit.summary, invoiceWithRefunds.summary);
  assert.deepEqual(audit.returns[0].refunds.map(row => row.bankEvidence), [
    { recordedStatementEntryId: bankId, issues: [] },
    { recordedStatementEntryId: null, issues: ['NO_RECORDED_LINK'] },
    { recordedStatementEntryId: unconfirmedBankId, issues: ['STATEMENT_ENTRY_UNAVAILABLE'] },
  ]);
  await db.query(`INSERT INTO erp_bank_statement_entry
    (id, company_id, branch_id, account_id, reference, posted_on, currency, direction, amount_minor, imported_by)
    VALUES ($1,'a','sp',$2,'EXTRATO-DIVERGENTE','2026-12-22','USD','CREDIT',51,'treasury')`, [unconfirmedBankId, account]);
  const divergentAudit = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, auditOptions);
  assert.deepEqual(divergentAudit.summary, audit.summary);
  assert.deepEqual(divergentAudit.returns[0].refunds.find(row => row.refundId === 'REEMB-3').bankEvidence.issues,
    ['REFUND_LINK_MISMATCH', 'CURRENCY_MISMATCH', 'DIRECTION_MISMATCH', 'AMOUNT_MISMATCH']);
  assert.deepEqual(divergentAudit.bankIssueSummary.find(row => row.code === 'NO_RECORDED_LINK'),
    { code: 'NO_RECORDED_LINK', refundCount: '2', amountMinor: '95' });
  const amountMismatch = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { bankIssue: 'AMOUNT_MISMATCH', limit: 1 });
  assert.equal(amountMismatch.bankIssue, 'AMOUNT_MISMATCH');
  assert.deepEqual(amountMismatch.bankIssueSummary, divergentAudit.bankIssueSummary);
  assert.deepEqual(amountMismatch.bankIssueSummary.find(row => row.code === 'AMOUNT_MISMATCH'),
    { code: 'AMOUNT_MISMATCH', refundCount: '1', amountMinor: '50' });
  assert.equal(amountMismatch.summary.returnCount, '1');
  assert.equal(amountMismatch.invoiceSummary.returnCount, '2');
  assert.deepEqual(amountMismatch.returns.map(row => row.returnId), [document.id]);
  assert.equal(amountMismatch.nextCursor, null);
  await assert.rejects(getSalesInvoiceReturnsDossier(db, { ...actor, branchId: 'mg' }, originalOrder, document.invoiceId, auditOptions),
    { code: 'SALES_RETURN_INVOICE_NOT_FOUND' });
  assert.equal(invoiceWithRefunds.returns[0].refunds[0].bankEvidence, undefined);
  const filteredDossier = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { refundProgress: 'PARTIAL', refundReconciliationStatus: 'PARTIAL', exception: 'REFUND_DUE', limit: 1 });
  assert.equal(filteredDossier.refundProgress, 'PARTIAL');
  assert.equal(filteredDossier.refundReconciliationStatus, 'PARTIAL');
  assert.equal(filteredDossier.summary.returnCount, '1');
  assert.deepEqual(filteredDossier.returns.map(row => row.returnId), [document.id]);
  assert.deepEqual(filteredDossier.refundSummaryByStatus, [{ status: 'PENDING', refundCount: '1', amountMinor: '75' }, ...byStatus.slice(1)]);
  assert.deepEqual(filteredDossier.invoiceRefundSummaryByStatus, byStatus);
  assert.deepEqual(filteredDossier.invoiceSummary, invoiceWithRefunds.invoiceSummary);
  const invoiceRefundDue = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, { exception: 'REFUND_DUE', limit: 1 });
  assert.equal(invoiceRefundDue.exception, 'REFUND_DUE');
  assert.equal(invoiceRefundDue.summary.returnCount, '1');
  assert.equal(invoiceRefundDue.summary.eligibleRefundMinor, '99');
  assert.deepEqual(invoiceRefundDue.invoiceSummary, invoiceWithRefunds.summary);
  assert.deepEqual(invoiceRefundDue.invoiceRefundSummaryByStatus, byStatus);
  assert.deepEqual(invoiceRefundDue.refundSummaryByStatus, [{ status: 'PENDING', refundCount: '1', amountMinor: '75' }, ...byStatus.slice(1)]);
  assert.deepEqual(invoiceRefundDue.returns.map(row => row.returnId), [document.id]);
  assert.equal(invoiceRefundDue.nextCursor, null);
  const invoicePending = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { exception: 'RECONCILIATION_PENDING', limit: 1 });
  const invoicePendingNext = await getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId,
    { exception: 'RECONCILIATION_PENDING', cursor: invoicePending.nextCursor, limit: 1 });
  assert.deepEqual(invoicePendingNext.refundSummaryByStatus, byStatus);
  assert.deepEqual(invoicePendingNext.returns.map(row => row.returnId), [secondReturn.id]);
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, originalOrder, document.invoiceId, { cursor: invoicePending.nextCursor }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  assert.equal(report.returns[0].refundProgress, 'PARTIAL');
  assert.equal(report.returns[0].refundReconciliationStatus, 'PARTIAL');
  assert.equal(report.returns[0].residualCreditMinor, '9007199254740766');
  assert.equal(report.returns[0].eligibleRefundMinor, '99');
  const download = await exportSalesReturnsReview(db, actor, filters);
  assert.deepEqual(JSON.parse(JSON.stringify(download)), { schemaVersion: 1, ...report });
  const orderFilters = { ...filters, orderId: originalOrder.toUpperCase() };
  const orderReport = await listSalesReturnsReview(db, actor, orderFilters);
  assert.equal(orderReport.orderId, originalOrder);
  assert.equal(orderReport.truncated, true);
  assert.deepEqual(orderReport.returns, report.returns);
  assert.deepEqual(orderReport.orderSummary, report.orderSummary);
  assert.deepEqual(orderReport.summary, report.orderSummary.map(({ orderId, ...totals }) => totals));
  assert.deepEqual(await exportSalesReturnsReview(db, actor, orderFilters), { schemaVersion: 1, ...orderReport });
  const returnFilters = { ...orderFilters, returnId: secondReturn.id };
  const exactReturn = await listSalesReturnsReview(db, actor, returnFilters);
  assert.equal(exactReturn.returnId, secondReturn.id);
  assert.deepEqual(exactReturn.returns.map(row => row.returnId), [secondReturn.id]);
  assert.equal(exactReturn.summary[0].creditMinor, '20');
  const refundFilters = { ...filters, refundId: 'REEMB-2', exception: 'RECONCILIATION_PENDING' };
  const exactRefund = await listSalesReturnsReview(db, actor, refundFilters);
  assert.equal(exactRefund.refundId, 'REEMB-2');
  assert.deepEqual(exactRefund.returns, report.returns);
  assert.equal(exactRefund.summary[0].pendingRefundMinor, '125');
  assert.equal(exactRefund.truncated, false);
  assert.deepEqual(await exportSalesReturnsReview(db, actor, refundFilters), { schemaVersion: 1, ...exactRefund });
  assert.deepEqual((await listSalesReturnsReview(db, actor, { ...refundFilters, returnId: secondReturn.id })).returns, []);
  assert.deepEqual((await listSalesReturnsReview(db, actor, { ...refundFilters, refundId: 'reemb-2' })).returns, []);
  assert.deepEqual((await listSalesReturnsReview(db, { ...actor, branchId: 'mg' }, refundFilters)).returns, []);
  const refundDateFilters = { ...filters, refundFrom: '2026-12-21', refundTo: '2026-12-21' };
  const refundDatePage = await listSalesReturnsReview(db, actor, refundDateFilters);
  assert.equal(refundDatePage.refundFrom, refundDateFilters.refundFrom);
  assert.equal(refundDatePage.refundTo, refundDateFilters.refundTo);
  assert.equal(refundDatePage.truncated, false);
  assert.equal(refundDatePage.summary[0].returnCount, '1');
  assert.equal(refundDatePage.summary[0].pendingRefundMinor, '125');
  assert.deepEqual(refundDatePage.returns, exactRefund.returns);
  assert.deepEqual(await exportSalesReturnsReview(db, actor, refundDateFilters), { schemaVersion: 1, ...refundDatePage });
  assert.deepEqual((await listSalesReturnsReview(db, actor, { ...refundDateFilters, refundId: 'REEMB-3' })).returns, []);
  const laterRefunds = await listSalesReturnsReview(db, actor, { ...filters, refundFrom: '2026-12-22' });
  assert.equal(laterRefunds.summary[0].returnCount, '2');
  const laterPage = await listSalesReturnsReview(db, actor, { ...filters, refundFrom: '2026-12-22', cursor: laterRefunds.nextCursor });
  assert.deepEqual(laterPage.returns.map(row => row.returnId), [secondReturn.id]);
  assert.deepEqual(laterPage.summary, laterRefunds.summary);
  const orderNextFilters = { ...orderFilters, cursor: orderReport.nextCursor };
  const orderNext = await listSalesReturnsReview(db, actor, orderNextFilters);
  assert.equal(orderNext.cursor, orderReport.nextCursor);
  assert.equal(orderNext.nextCursor, null);
  assert.equal(orderNext.truncated, false);
  assert.deepEqual(orderNext.returns.map(row => row.returnId), [secondReturn.id]);
  assert.deepEqual(orderNext.summary, orderReport.summary);
  assert.deepEqual(orderNext.orderSummary, orderReport.orderSummary);
  assert.deepEqual(await exportSalesReturnsReview(db, actor, orderNextFilters), { schemaVersion: 1, ...orderNext });
  for (const orderId of [otherBranchOrder, otherCompanyOrder, randomUUID()]) {
    const empty = await listSalesReturnsReview(db, actor, { ...orderFilters, orderId });
    assert.deepEqual(empty.returns, []);
    assert.deepEqual(empty.summary, []);
    assert.deepEqual(empty.orderSummary, []);
    assert.equal(empty.truncated, false);
  }
  const all = await listSalesReturnsReview(db, actor, { from: '2026-12-19', to: '2026-12-19' });
  assert.deepEqual(all.summary.map(row => row.currency), ['BRL', 'USD']);
  const full = all.returns.find(row => row.returnId === secondReturn.id);
  assert.equal(full.refundProgress, 'FULL');
  assert.equal(full.refundReconciliationStatus, 'PENDING');
  assert.equal(full.eligibleRefundMinor, '0');
  const unknown = all.returns.find(row => row.currency === 'USD');
  assert.equal(unknown.refundProgress, 'NO_REFUND');
  assert.equal(unknown.eligibleRefundMinor, null);
  const refundDue = await listSalesReturnsReview(db, actor, { ...filters, exception: 'REFUND_DUE' });
  assert.equal(refundDue.exception, 'REFUND_DUE');
  assert.equal(refundDue.truncated, false);
  assert.deepEqual(refundDue.returns.map(row => row.returnId), [document.id]);
  assert.equal(refundDue.summary[0].returnCount, '1');
  assert.equal(refundDue.summary[0].pendingRefundMinor, '125');
  assert.equal(refundDue.orderSummary[0].returnCount, '1');

  const pendingFilters = { ...filters, exception: 'RECONCILIATION_PENDING' };
  const pending = await listSalesReturnsReview(db, actor, pendingFilters);
  assert.equal(pending.truncated, true);
  assert.deepEqual(pending.returns.map(row => row.returnId), [document.id]);
  assert.equal(pending.summary[0].returnCount, '2');
  assert.equal(pending.summary[0].pendingRefundMinor, '145');
  assert.equal(pending.orderSummary[0].returnCount, '2');
  const onlyPending = await listSalesReturnsReview(db, actor, { ...pendingFilters, limit: 2 });
  assert.deepEqual(onlyPending.returns.map(row => row.returnId), [document.id, secondReturn.id]);
  assert.equal(onlyPending.truncated, false);
  assert.deepEqual(await exportSalesReturnsReview(db, actor, pendingFilters), { schemaVersion: 1, ...pending });
  assert.deepEqual((await listSalesReturnsReview(db, actor, { from: '2026-12-20', to: '2026-12-20' })).returns, []);

  const precise = '2026-12-21T12:00:00.123456Z';
  await addSale(actor, 'BRL', [
    { ...document, id: 'B', occurredAt: precise }, { ...document, id: 'A', occurredAt: precise },
    { ...document, id: 'C', occurredAt: '2026-12-21T12:00:00.123455Z' },
  ]);
  await addSale(actor, 'BRL', [{ ...document, id: 'A', occurredAt: precise }]);
  const preciseFilters = { from: '2026-12-21', to: '2026-12-21', currency: 'BRL' };
  const preciseFull = await listSalesReturnsReview(db, actor, preciseFilters);
  const pages = [];
  const key = row => [row.orderId, row.returnId];
  let cursor;
  for (let i = 0; i < preciseFull.returns.length; i++) {
    const page = await listSalesReturnsReview(db, actor, { ...preciseFilters, cursor, limit: 1 });
    assert.equal(page.returns.length, 1);
    assert.deepEqual(page.summary, preciseFull.summary);
    assert.deepEqual(page.orderSummary, preciseFull.orderSummary.filter(row => row.orderId === page.returns[0].orderId));
    pages.push(...page.returns);
    cursor = page.nextCursor;
  }
  assert.deepEqual(pages.map(key), preciseFull.returns.map(key));
  assert.equal(cursor, null);

  const legacyA = { ...document, id: 'DEV-A', occurredAt: '2025-01-02T01:30:00Z' };
  const legacyB = { ...legacyA, id: 'DEV-B', occurredAt: '2025-01-03T01:30:00.000001Z' };
  const invoiceA = { id: 'FAT-1', totalMinor: Number.MAX_SAFE_INTEGER, outstandingMinor: 0, refundableMinor: 99 };
  const invoiceB = { ...invoiceA, id: 'FAT-2', refundableMinor: 12 };
  const invoiceC = { ...invoiceA, id: 'FAT-3', refundableMinor: 0 };
  const invoiceD = { ...invoiceA, id: 'FAT-4', refundableMinor: null };
  const reconciliationHistory = [{ statementEntryId: bankId, matchedBy: actor.id, unmatchedBy: actor.id,
    unmatchReason: 'Banco informou vínculo incorreto' }];
  const dossierOrder = await addSale(actor, 'BRL', [
    legacyA, legacyB, { ...legacyB, id: 'DEV-D', invoiceId: 'FAT-2', amountMinor: 30 },
    { ...legacyB, id: 'DEV-C', invoiceId: 'FAT-2', amountMinor: 4 },
    { ...legacyB, id: 'DEV-E', invoiceId: 'FAT-4', amountMinor: 30 },
  ], [
    { ...refund, returnId: legacyB.id, amountMinor: 5, reconciliationHistory },
  ], [invoiceA, invoiceB, invoiceC, invoiceD]);
  const dossier = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder.toUpperCase(), invoiceA.id, { limit: 1 });
  assert.equal(dossier.schemaVersion, 1);
  assert.equal(dossier.orderId, dossierOrder);
  assert.equal(dossier.invoiceId, invoiceA.id);
  assert.equal(dossier.currency, 'BRL');
  assert.deepEqual(dossier.invoice, { totalMinor: '9007199254740991', outstandingMinor: '0', refundableMinor: '99' });
  assert.deepEqual(dossier.summary, { returnCount: '2', creditMinor: '18014398509481982', residualCreditMinor: '18014398509481977',
    eligibleRefundMinor: '99', pendingRefundMinor: '5', reconciledRefundMinor: '0' });
  const allocation = { strategy: 'OLDEST_FIRST', scope: 'INVOICE', totalAllocatedMinor: '99', unallocatedCeilingMinor: '0' };
  assert.deepEqual(dossier.refundAllocation, allocation);
  assert.deepEqual(dossier.returns.map(row => row.returnId), [legacyB.id]);
  assert.equal(dossier.returns[0].eligibleRefundMinor, '99');
  assert.equal(dossier.returns[0].allocatedRefundMinor, '0');
  assert.deepEqual(dossier.returns[0].refunds[0].reconciliationHistory, reconciliationHistory);
  assert.equal(dossier.returns[0].refunds[0].status, 'PENDING');
  const dossierNext = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id, { cursor: dossier.nextCursor, limit: 1 });
  assert.deepEqual(dossierNext.returns.map(row => row.returnId), [legacyA.id]);
  assert.deepEqual(dossierNext.summary, dossier.summary);
  assert.deepEqual(dossierNext.refundAllocation, allocation);
  assert.equal(dossierNext.returns[0].allocatedRefundMinor, '99');
  assert.equal(dossierNext.nextCursor, null);
  const olderOptions = { before: '2025-01-03', limit: 1 };
  const olderPage = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id, olderOptions);
  assert.equal(olderPage.before, olderOptions.before);
  assert.deepEqual(olderPage.returns.map(row => row.returnId), [legacyB.id]);
  assert.equal(olderPage.selectedAllocatedMinor, '99');
  const olderNext = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id,
    { ...olderOptions, cursor: olderPage.nextCursor });
  assert.deepEqual(olderNext.returns.map(row => [row.returnId, row.allocatedRefundMinor]), [[legacyA.id, '99']]);
  assert.equal(olderNext.selectedAllocatedMinor, olderPage.selectedAllocatedMinor);
  assert.deepEqual(olderNext.invoiceSummary, dossier.invoiceSummary);
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id, { cursor: olderPage.nextCursor }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id, { before: '2025-01-02', cursor: olderPage.nextCursor }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  const pendingDossier = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id, { exception: 'RECONCILIATION_PENDING' });
  assert.deepEqual(pendingDossier.returns.map(row => [row.returnId, row.allocatedRefundMinor]), [[legacyB.id, '0']]);
  assert.deepEqual(pendingDossier.refundAllocation, allocation);
  const tiedDossier = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceB.id);
  assert.deepEqual(tiedDossier.returns.map(row => [row.returnId, row.allocatedRefundMinor]), [['DEV-C', '4'], ['DEV-D', '8']]);
  const noRefundFilters = { refundProgress: 'NO_REFUND', refundReconciliationStatus: 'NO_REFUND', before: '2025-01-04', limit: 1 };
  const noRefundFirst = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceB.id, noRefundFilters);
  const noRefundNext = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceB.id,
    { ...noRefundFilters, cursor: noRefundFirst.nextCursor });
  assert.deepEqual([...noRefundFirst.returns, ...noRefundNext.returns], tiedDossier.returns);
  assert.equal(noRefundNext.selectedAllocatedMinor, '12');
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceB.id,
    { ...noRefundFilters, refundReconciliationStatus: 'PENDING', cursor: noRefundFirst.nextCursor }),
  { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  const worklistFilters = { from: '2025-01-01', to: '2025-01-03', orderId: dossierOrder.toUpperCase(), currency: 'BRL', limit: 1 };
  const worklist = await listSalesInvoiceRefundWorklist(db, actor, worklistFilters);
  assert.equal(worklist.orderId, dossierOrder);
  assert.equal(worklist.truncated, true);
  assert.deepEqual(worklist.invoices.map(row => [row.invoiceId, row.eligibleRefundMinor]), [[invoiceA.id, '99']]);
  assert.deepEqual(worklist.summary.map(row => [row.invoiceCount, row.returnCount, row.eligibleRefundMinor, row.pendingRefundMinor]),
    [['2', '4', '111', '5']]);
  assert.equal(worklist.invoices[0].allocatedEligibleRefundMinor, '99');
  assert.equal(worklist.summary[0].allocatedEligibleRefundMinor, '111');
  assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, worklistFilters), { schemaVersion: 1, ...worklist });
  assert.equal(typeof worklist.nextCursor, 'string');
  assert.equal(Object.hasOwn(worklist.invoices[0], 'cursorAt'), false);
  const nextWorklistFilters = { ...worklistFilters, cursor: worklist.nextCursor };
  const nextWorklist = await listSalesInvoiceRefundWorklist(db, actor, nextWorklistFilters);
  assert.deepEqual(nextWorklist.invoices.map(row => [row.invoiceId, row.eligibleRefundMinor]), [[invoiceB.id, '12']]);
  assert.deepEqual(nextWorklist.summary, worklist.summary);
  assert.equal(nextWorklist.cursor, worklist.nextCursor);
  assert.equal(nextWorklist.truncated, false);
  assert.equal(nextWorklist.nextCursor, null);
  assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, nextWorklistFilters), { schemaVersion: 1, ...nextWorklist });
  const emptyWorklistPage = await listSalesInvoiceRefundWorklist(db, actor,
    { ...nextWorklistFilters, exception: 'RECONCILIATION_PENDING' });
  assert.deepEqual(emptyWorklistPage.invoices, []);
  assert.equal(emptyWorklistPage.summary[0].invoiceCount, '1');
  assert.equal(emptyWorklistPage.nextCursor, null);
  await assert.rejects(listSalesInvoiceRefundWorklist(db, actor, { ...worklistFilters, cursor: dossier.nextCursor }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(listSalesInvoiceRefundWorklist(db, actor, { ...worklistFilters, cursor: 'invalido' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceA.id, { cursor: worklist.nextCursor }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  const pendingWork = await listSalesInvoiceRefundWorklist(db, actor, { ...worklistFilters, exception: 'RECONCILIATION_PENDING' });
  const bankWindow = { ...filters, orderId: originalOrder };
  const bankBreakdown = await listSalesInvoiceRefundWorklist(db, actor, { ...bankWindow, bankBreakdown: '1' });
  assert.equal(bankBreakdown.invoices[0].unlinkedRefundMinor, '95');
  assert.equal(bankBreakdown.invoices[0].unconfirmedRefundMinor, '50');
  assert.equal(bankBreakdown.invoices[0].pendingRefundMinor, '145');
  assert.equal(bankBreakdown.summary[0].unlinkedRefundMinor, '95');
  assert.equal(bankBreakdown.summary[0].unconfirmedRefundMinor, '50');
  const agingSelection = { ...bankWindow, minimumPendingDays: '1', agingAsOf: '2026-12-22' };
  const aged = await listSalesInvoiceRefundWorklist(db, actor, agingSelection);
  assert.equal(aged.agingAsOf, '2026-12-22');
  assert.equal(aged.minimumPendingDays, 1);
  assert.equal(aged.invoices[0].pendingRefundMinor, '145');
  assert.equal(aged.invoices[0].agedPendingRefundMinor, '75');
  assert.equal(aged.invoices[0].oldestAgedPendingRefundOn, '2026-12-21');
  assert.equal(aged.summary[0].agedPendingRefundMinor, '75');
  const issueQueue = await listSalesInvoiceRefundWorklist(db, actor, { ...bankWindow, bankIssue: 'AMOUNT_MISMATCH' });
  assert.deepEqual(issueQueue.invoices[0].bankIssues, divergentAudit.bankIssueSummary);
  assert.equal(issueQueue.invoices[0].pendingRefundMinor, '145');
  assert.deepEqual(issueQueue.invoices[0].bankAffected, { refundCount: '3', amountMinor: '145' });
  assert.deepEqual(issueQueue.bankAffectedSummary,
    [{ currency: 'BRL', invoiceCount: '1', refundCount: '3', amountMinor: '145' }]);
  assert.equal(Object.hasOwn(bankBreakdown, 'bankAffectedSummary'), false);
  assert.equal(Object.hasOwn(bankBreakdown.invoices[0], 'bankAffected'), false);
  const tooYoungIssue = await listSalesInvoiceRefundWorklist(db, actor, { ...agingSelection, bankIssue: 'AMOUNT_MISMATCH' });
  assert.deepEqual(tooYoungIssue.invoices, []);
  assert.deepEqual(tooYoungIssue.bankIssueSummary,
    [{ code: 'NO_RECORDED_LINK', currency: 'BRL', invoiceCount: '1', refundCount: '1', amountMinor: '75' }]);
  assert.deepEqual(tooYoungIssue.bankAffectedSummary,
    [{ currency: 'BRL', invoiceCount: '1', refundCount: '1', amountMinor: '75' }]);
  assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, agingSelection), { schemaVersion: 1, ...aged });
  const todayAged = await listSalesInvoiceRefundWorklist(db, actor, { ...agingSelection, minimumPendingDays: '0' });
  assert.equal(todayAged.invoices[0].agedPendingRefundMinor, '145');
  const youngerLink = await listSalesInvoiceRefundWorklist(db, actor, { ...agingSelection, bankStatus: 'LINK_UNCONFIRMED' });
  assert.deepEqual(youngerLink.invoices, []);
  await assert.rejects(listSalesInvoiceRefundWorklist(null, actor, { ...agingSelection, bankStatus: 'RECONCILED' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  for (const bankStatus of ['PENDING', 'LINK_UNCONFIRMED', 'RECONCILED']) {
    const bankSelection = { ...bankWindow, bankStatus };
    const filtered = await listSalesInvoiceRefundWorklist(db, actor, bankSelection);
    assert.equal(filtered.bankStatus, bankStatus);
    assert.deepEqual(filtered.invoices, bankBreakdown.invoices);
    assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, bankSelection), { schemaVersion: 1, ...filtered });
  }
  for (const [bankStatus, refundCount, amountMinor] of [
    ['PENDING', '2', '95'], ['LINK_UNCONFIRMED', '1', '50'], ['RECONCILED', '0', '0'],
  ]) {
    const withEvidence = await listSalesInvoiceRefundWorklist(db, actor, { ...bankWindow, bankStatus, bankEvidence: '1' });
    assert.deepEqual(withEvidence.invoices[0].bankAffected, { refundCount, amountMinor });
    assert.deepEqual(withEvidence.bankAffectedSummary,
      refundCount === '0' ? [] : [{ currency: 'BRL', invoiceCount: '1', refundCount, amountMinor }]);
  }
  const filteredLinks = await listSalesInvoiceRefundWorklist(db, actor, {
    ...filters, bankStatus: 'LINK_UNCONFIRMED',
  });
  assert.deepEqual(filteredLinks.invoices.map(row => row.orderId), [originalOrder]);
  assert.equal(filteredLinks.summary[0].invoiceCount, '1');
  assert.deepEqual((await listSalesInvoiceRefundWorklist(db, { ...actor, branchId: 'mg' }, bankWindow)).invoices, []);
  await assert.rejects(listSalesInvoiceRefundWorklist(null, actor, { bankStatus: 'UNKNOWN' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  assert.equal(pendingWork.truncated, false);
  assert.deepEqual(pendingWork.invoices.map(row => [row.invoiceId, row.returnCount]), [[invoiceA.id, '2']]);
  const narrowedWork = await listSalesInvoiceRefundWorklist(db, actor,
    { ...worklistFilters, from: '2025-01-02', to: '2025-01-02', limit: 10, exception: 'REFUND_DUE' });
  assert.deepEqual(narrowedWork.invoices.map(row => [row.invoiceId, row.eligibleRefundMinor, row.allocatedEligibleRefundMinor]),
    [[invoiceA.id, '99', '0'], [invoiceB.id, '12', '12']]);
  assert.equal(narrowedWork.summary[0].allocatedEligibleRefundMinor, '12');
  const allocationWindow = { ...worklistFilters, from: '2025-01-02', to: '2025-01-02', limit: 1, exception: 'REFUND_DUE' };
  const deferredFilters = { ...allocationWindow, allocation: 'DEFERRED' };
  const deferred = await listSalesInvoiceRefundWorklist(db, actor, deferredFilters);
  assert.deepEqual(deferred.invoices.map(row => row.invoiceId), [invoiceA.id]);
  assert.equal(deferred.summary[0].invoiceCount, '1');
  assert.equal(deferred.summary[0].allocatedEligibleRefundMinor, '0');
  assert.equal(deferred.invoices[0].deferredEligibleRefundMinor, '99');
  assert.equal(deferred.summary[0].deferredEligibleRefundMinor, '99');
  assert.equal(deferred.summary[0].partialAllocationInvoiceCount, '0');
  assert.equal(deferred.summary[0].unknownCeilingInvoiceCount, '0');
  assert.equal(deferred.truncated, false);
  assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, deferredFilters), { schemaVersion: 1, ...deferred });
  const available = await listSalesInvoiceRefundWorklist(db, actor, { ...allocationWindow, allocation: 'AVAILABLE' });
  assert.deepEqual(available.invoices.map(row => row.invoiceId), [invoiceB.id]);
  assert.equal(available.summary[0].allocatedEligibleRefundMinor, '12');
  assert.equal(available.summary[0].deferredEligibleRefundMinor, '0');
  assert.equal(available.summary[0].partialAllocationInvoiceCount, '0');
  assert.equal(available.truncated, false);
  const noPartialAllocation = await listSalesInvoiceRefundWorklist(db, actor, { ...allocationWindow, allocation: 'PARTIAL' });
  assert.deepEqual(noPartialAllocation.invoices, []);
  assert.deepEqual(noPartialAllocation.summary, []);
  await assert.rejects(listSalesInvoiceRefundWorklist(null, actor, { allocation: 'ALL' }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });

  const earlier = { ...legacyA, occurredAt: '2025-01-04T02:59:59.999999Z', amountMinor: 70 };
  const firstInDay = { ...legacyB, occurredAt: '2025-01-04T03:00:00Z', amountMinor: 70 };
  const nextDay = { ...firstInDay, id: 'DEV-AFTER', occurredAt: '2025-01-05T03:00:00Z' };
  const unknownCeiling = { ...firstInDay, id: 'DEV-UNKNOWN', invoiceId: invoiceD.id };
  const boundaryOrder = await addSale(actor, 'BRL', [earlier, firstInDay, nextDay, unknownCeiling], [
    { ...refund, returnId: earlier.id, amountMinor: 10 },
    { ...refund, id: 'REEMB-UNKNOWN', returnId: unknownCeiling.id, amountMinor: 1 },
  ], [invoiceA, invoiceD]);
  const boundaryWork = await listSalesInvoiceRefundWorklist(db, actor,
    { from: '2025-01-04', to: '2025-01-04', orderId: boundaryOrder });
  assert.deepEqual(boundaryWork.invoices.map(row => [row.invoiceId, row.eligibleRefundMinor, row.allocatedEligibleRefundMinor]),
    [[invoiceA.id, '70', '39'], [invoiceD.id, null, null]]);
  assert.equal(boundaryWork.summary[0].allocatedEligibleRefundMinor, '39');
  assert.equal(boundaryWork.summary[0].deferredEligibleRefundMinor, '31');
  assert.equal(boundaryWork.summary[0].partialAllocationInvoiceCount, '1');
  assert.equal(boundaryWork.summary[0].unknownCeilingInvoiceCount, '1');
  assert.equal(boundaryWork.summary[0].returnCount, '2');
  const priorReturns = await getSalesInvoiceReturnsDossier(db, actor, boundaryOrder, invoiceA.id, { before: boundaryWork.from });
  assert.deepEqual(priorReturns.returns.map(row => [row.returnId, row.allocatedRefundMinor]), [[earlier.id, '60']]);
  assert.equal(priorReturns.selectedAllocatedMinor, '60');
  assert.equal(priorReturns.summary.returnCount, '1');
  assert.equal(priorReturns.invoiceSummary.returnCount, '3');
  const sameDay = { from: boundaryWork.from, to: boundaryWork.to };
  const periodDossier = await getSalesInvoiceReturnsDossier(db, actor, boundaryOrder, invoiceA.id, sameDay);
  assert.deepEqual(periodDossier.returns.map(row => [row.returnId, row.allocatedRefundMinor]), [[firstInDay.id, '39']]);
  assert.equal(periodDossier.selectedAllocatedMinor, '39');
  assert.deepEqual(periodDossier.invoiceSummary, priorReturns.invoiceSummary);
  assert.deepEqual(periodDossier.refundAllocation, priorReturns.refundAllocation);
  const pagedPeriod = { ...sameDay, to: '2025-01-05', limit: 1 };
  const periodFirst = await getSalesInvoiceReturnsDossier(db, actor, boundaryOrder, invoiceA.id, pagedPeriod);
  assert.deepEqual(periodFirst.returns.map(row => row.returnId), [nextDay.id]);
  assert.equal(periodFirst.selectedAllocatedMinor, '39');
  const periodNext = await getSalesInvoiceReturnsDossier(db, actor, boundaryOrder, invoiceA.id,
    { ...pagedPeriod, cursor: periodFirst.nextCursor });
  assert.deepEqual(periodNext.returns.map(row => row.returnId), [firstInDay.id]);
  assert.equal(periodNext.selectedAllocatedMinor, periodFirst.selectedAllocatedMinor);
  for (const invalid of [{ from: sameDay.from }, { ...sameDay, before: sameDay.from },
    { ...sameDay, cursor: periodFirst.nextCursor }]) {
    await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, boundaryOrder, invoiceA.id, invalid),
      { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  }
  assert.equal((await getSalesInvoiceReturnsDossier(db, actor, boundaryOrder, invoiceD.id,
    { before: boundaryWork.from })).selectedAllocatedMinor, null);
  const partialFilters = { from: '2025-01-04', to: '2025-01-04', orderId: boundaryOrder, allocation: 'PARTIAL', limit: 1 };
  const partialAllocation = await listSalesInvoiceRefundWorklist(db, actor, partialFilters);
  assert.equal(partialAllocation.allocation, 'PARTIAL');
  assert.deepEqual(partialAllocation.invoices.map(row => [row.invoiceId, row.allocatedEligibleRefundMinor, row.deferredEligibleRefundMinor]),
    [[invoiceA.id, '39', '31']]);
  assert.equal(partialAllocation.summary[0].partialAllocationInvoiceCount, '1');
  assert.equal(partialAllocation.summary[0].unknownCeilingInvoiceCount, '0');
  assert.equal(partialAllocation.truncated, false);
  assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, partialFilters), { schemaVersion: 1, ...partialAllocation });
  const positiveAllocation = await listSalesInvoiceRefundWorklist(db, actor, { ...partialFilters, allocation: 'AVAILABLE' });
  assert.deepEqual(positiveAllocation.invoices, partialAllocation.invoices);
  const unknownAllocation = await listSalesInvoiceRefundWorklist(db, actor,
    { from: '2025-01-04', to: '2025-01-04', orderId: boundaryOrder, allocation: 'UNKNOWN' });
  assert.deepEqual(unknownAllocation.invoices.map(row => row.invoiceId), [invoiceD.id]);
  assert.equal(unknownAllocation.invoices[0].deferredEligibleRefundMinor, null);
  assert.equal(unknownAllocation.summary[0].unknownCeilingInvoiceCount, '1');
  assert.equal(unknownAllocation.summary[0].partialAllocationInvoiceCount, '0');
  assert.equal(unknownAllocation.summary[0].invoiceCount, '1');
  const openCredit = { ...unknownCeiling, id: 'DEV-NO-CEILING', occurredAt: '2025-01-06T09:00:00Z' };
  const missingInvoice = { ...openCredit, id: 'DEV-NO-INVOICE', invoiceId: 'FAT-MISSING' };
  const settledCredit = { ...openCredit, id: 'DEV-SETTLED' };
  const noCeilingOrder = await addSale(actor, 'BRL', [openCredit, missingInvoice, settledCredit],
    [{ ...refund, returnId: settledCredit.id, amountMinor: 70 }], [invoiceD]);
  const noCeilingWindow = { from: '2025-01-06', to: '2025-01-06' };
  const noCeilingFilters = { ...noCeilingWindow, orderId: noCeilingOrder, exception: 'CEILING_UNKNOWN', limit: 1 };
  const noCeiling = await listSalesInvoiceRefundWorklist(db, actor, noCeilingFilters);
  assert.deepEqual(noCeiling.invoices.map(row => [row.invoiceId, row.residualCreditMinor, row.eligibleRefundMinor, row.pendingRefundMinor]),
    [[invoiceD.id, '70', null, '70']]);
  assert.equal(noCeiling.summary[0].unknownCeilingInvoiceCount, '1');
  assert.deepEqual(await exportSalesInvoiceRefundWorklist(db, actor, noCeilingFilters), { schemaVersion: 1, ...noCeiling });
  const noCeilingReturns = await exportSalesReturnsReview(db, actor, noCeilingFilters);
  assert.deepEqual(noCeilingReturns.returns.map(row => row.returnId), [openCredit.id]);
  assert.equal(noCeilingReturns.summary[0].residualCreditMinor, '70');
  assert.equal(noCeilingReturns.truncated, false);
  const noCeilingDossier = await getSalesInvoiceReturnsDossier(db, actor, noCeilingOrder, invoiceD.id,
    { ...noCeilingWindow, exception: 'CEILING_UNKNOWN' });
  assert.deepEqual(noCeilingDossier.returns.map(row => [row.returnId, row.allocatedRefundMinor]), [[openCredit.id, null]]);
  assert.equal(noCeilingDossier.summary.returnCount, '1');
  assert.equal(noCeilingDossier.invoiceSummary.returnCount, '2');
  const noPendingOrder = await addSale(actor, 'BRL', [openCredit], [], [invoiceD]);
  const noPendingFilters = { ...noCeilingFilters, orderId: noPendingOrder };
  assert.deepEqual((await listSalesInvoiceRefundWorklist(db, actor, { ...noPendingFilters, exception: undefined })).invoices, []);
  assert.equal((await listSalesInvoiceRefundWorklist(db, actor, noPendingFilters)).invoices[0].pendingRefundMinor, '0');
  assert.deepEqual((await listSalesInvoiceRefundWorklist(db, { ...actor, branchId: 'mg' }, noPendingFilters)).invoices, []);
  const outOfScope = await listSalesInvoiceRefundWorklist(db, { ...actor, branchId: 'mg' }, worklistFilters);
  assert.deepEqual(outOfScope.invoices, []);
  assert.deepEqual(outOfScope.summary, []);
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceB.id, { cursor: dossier.nextCursor }),
    { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });
  await assert.rejects(getSalesInvoiceReturnsDossier(db, { ...actor, branchId: 'mg' }, dossierOrder, invoiceA.id),
    { code: 'SALES_RETURN_INVOICE_NOT_FOUND' });
  await assert.rejects(getSalesInvoiceReturnsDossier(db, actor, dossierOrder, 'FAT-99'), { code: 'SALES_RETURN_INVOICE_NOT_FOUND' });
  const emptyInvoice = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceC.id);
  assert.equal(emptyInvoice.summary.returnCount, '0');
  assert.equal(emptyInvoice.summary.eligibleRefundMinor, '0');
  assert.deepEqual(emptyInvoice.returns, []);
  assert.deepEqual(emptyInvoice.refundSummaryByStatus.map(row => [row.refundCount, row.amountMinor]),
    [['0', '0'], ['0', '0'], ['0', '0']]);
  const unavailableAllocation = await getSalesInvoiceReturnsDossier(db, actor, dossierOrder, invoiceD.id);
  assert.equal(unavailableAllocation.refundAllocation.totalAllocatedMinor, null);
  assert.equal(unavailableAllocation.refundAllocation.unallocatedCeilingMinor, null);
  assert.equal(unavailableAllocation.returns[0].allocatedRefundMinor, null);

  const issueReturn = { ...document, occurredAt: '2020-01-01T15:00:00Z' };
  const issueRefund = { ...refund, occurredAt: issueReturn.occurredAt, amountMinor: Number.MAX_SAFE_INTEGER };
  const firstIssueOrder = await addSale(actor, 'BRL', [issueReturn], [issueRefund], [invoiceA]);
  const secondIssueOrder = await addSale(actor, 'BRL', [issueReturn], [issueRefund], [invoiceA]);
  const usdIssueOrder = await addSale(actor, 'USD', [issueReturn], [{ ...issueRefund, amountMinor: 200 }], [invoiceA]);
  await addSale({ ...actor, branchId: 'mg' }, 'BRL', [issueReturn], [issueRefund], [invoiceA]);
  const branchIssueFilters = { from: '2020-01-01', to: '2020-01-01', bankIssue: 'NO_RECORDED_LINK', limit: 1 };
  const firstIssuePage = await listSalesInvoiceRefundWorklist(db, actor, branchIssueFilters);
  const secondIssuePage = await listSalesInvoiceRefundWorklist(db, actor, { ...branchIssueFilters, cursor: firstIssuePage.nextCursor });
  const lastIssuePage = await listSalesInvoiceRefundWorklist(db, actor, { ...branchIssueFilters, cursor: secondIssuePage.nextCursor });
  assert.deepEqual([firstIssuePage, secondIssuePage, lastIssuePage].map(page => page.invoices[0].orderId).sort(),
    [firstIssueOrder, secondIssueOrder, usdIssueOrder].sort());
  assert.deepEqual(firstIssuePage.bankIssueSummary, [
    { code: 'NO_RECORDED_LINK', currency: 'BRL', invoiceCount: '2', refundCount: '2', amountMinor: '18014398509481982' },
    { code: 'NO_RECORDED_LINK', currency: 'USD', invoiceCount: '1', refundCount: '1', amountMinor: '200' },
  ]);
  assert.deepEqual(secondIssuePage.bankIssueSummary, firstIssuePage.bankIssueSummary);
  assert.deepEqual(lastIssuePage.bankIssueSummary, firstIssuePage.bankIssueSummary);
  const expectedAffected = firstIssuePage.bankIssueSummary.map(({ code, ...row }) => row);
  assert.deepEqual(firstIssuePage.bankAffectedSummary, expectedAffected);
  assert.deepEqual(secondIssuePage.bankAffectedSummary, expectedAffected);
  assert.deepEqual(lastIssuePage.bankAffectedSummary, expectedAffected);
  assert.equal(lastIssuePage.nextCursor, null);
  await assert.rejects(listSalesInvoiceRefundWorklist(db, actor,
    { ...branchIssueFilters, bankIssue: 'AMOUNT_MISMATCH', cursor: firstIssuePage.nextCursor }),
  { code: 'SALES_RETURN_REVIEW_INVALID_FILTER' });

  await t.test('consolida o saldo quantitativo da fatura por expedição e SKU antes dos filtros de devolução', async () => {
    const quantityItem = (shipmentId, sku, quantity) => ({ shipmentId, sku, quantity });
    const billedItems = [quantityItem('EXP-1', 'A', 5), quantityItem('EXP-1', 'B', 1), quantityItem('EXP-2', 'A', 4)];
    const quantityOrder = await addSale(actor, 'BRL', [
      { ...document, items: [...document.items, quantityItem('EXP-3', 'A', 1)] },
      { ...secondReturn, occurredAt: '2026-12-18T12:00:00Z', items: [quantityItem('EXP-1', 'A', 3), quantityItem('EXP-1', 'B', 1)] },
      { ...secondReturn, id: 'DEV-OUTRA-FATURA', invoiceId: 'FAT-2', items: billedItems },
    ], [], [{ id: document.invoiceId, refundableMinor: 0, items: billedItems }, { id: 'FAT-2', refundableMinor: 0 }]);
    const options = { invoiceQuantityEvidence: '1', from: '2026-12-19', to: '2026-12-19', limit: 1 };
    const dossier = await getSalesInvoiceReturnsDossier(db, actor, quantityOrder, document.invoiceId, options);
    assert.deepEqual(dossier.returns.map(row => row.returnId), [document.id]);
    assert.equal(dossier.invoiceQuantities.scope, 'INVOICE');
    assert.equal(dossier.invoiceQuantities.billedItemsAvailable, true);
    assert.deepEqual(dossier.invoiceQuantities.rows.map(({ shipmentId, sku, billedQuantity, returnedQuantity, balanceQuantity, status }) =>
      [shipmentId, sku, billedQuantity, returnedQuantity, balanceQuantity, status]), [
      ['EXP-1', 'A', '5', '5', '0', 'FULLY_RETURNED'],
      ['EXP-1', 'B', '1', '2', '-1', 'EXCESS_RETURN'],
      ['EXP-2', 'A', '4', '0', '4', 'AVAILABLE'],
      ['EXP-3', 'A', '0', '1', '-1', 'NOT_BILLED'],
    ]);
    const pageOptions = { invoiceQuantityEvidence: '1', limit: 1 };
    const firstPage = await getSalesInvoiceReturnsDossier(db, actor, quantityOrder, document.invoiceId, pageOptions);
    const lastPage = await getSalesInvoiceReturnsDossier(db, actor, quantityOrder, document.invoiceId,
      { ...pageOptions, cursor: firstPage.nextCursor });
    assert.deepEqual(lastPage.returns.map(row => row.returnId), [secondReturn.id]);
    assert.deepEqual(lastPage.invoiceQuantities, dossier.invoiceQuantities);
    const firstLotOnly = await getSalesInvoiceReturnsDossier(db, actor, quantityOrder, document.invoiceId,
      { ...pageOptions, sku: 'A', lotCode: 'LOTE-1' });
    assert.deepEqual(firstLotOnly.returns, firstPage.returns);
    assert.equal(firstLotOnly.summary.returnCount, '1');
    assert.equal(firstLotOnly.nextCursor, null);
    assert.deepEqual(firstLotOnly.invoiceSummary, dossier.invoiceSummary);
    assert.deepEqual(firstLotOnly.invoiceQuantities, dossier.invoiceQuantities);
    const historical = await getSalesInvoiceReturnsDossier(db, actor, quantityOrder, 'FAT-2', options);
    assert.deepEqual(historical.invoiceQuantities, { scope: 'INVOICE', billedItemsAvailable: false, rows: [] });
    await assert.rejects(getSalesInvoiceReturnsDossier(db, { ...actor, branchId: 'mg' }, quantityOrder, document.invoiceId, options),
      { code: 'SALES_RETURN_INVOICE_NOT_FOUND' });
  });
});
