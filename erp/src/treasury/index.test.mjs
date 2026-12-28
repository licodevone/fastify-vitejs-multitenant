import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { buildCashForecast, exportCashForecast, getCashForecast } from './index.mjs';

const asOf = '2026-12-20';

test('projeta por moeda, por vencimento e separa valor bloqueado sem confundir vencimento de reembolso', () => {
  const purchases = [
    { id: 'P1', currency: 'BRL', invoices: [
      { id: 'A', status: 'PARTIALLY_PAID', totalMinor: 600, paidMinor: 100, dueDate: '2026-12-19' },
      { id: 'B', status: 'BLOCKED', totalMinor: 10_000, paidMinor: 0, dueDate: asOf },
      { id: 'C', status: 'PAID', totalMinor: 20, paidMinor: 20 },
      { id: 'D', status: 'REVERSED', totalMinor: 15, paidMinor: 0 },
      { id: 'E', status: 'OPEN', totalMinor: 10, paidMinor: 0 },
    ] },
    { id: 'P2', currency: 'USD', invoices: [{ id: 'F', status: 'OPEN', totalMinor: 75, dueDate: '2027-01-20' }] },
    { id: 'legacy', invoices: [{ id: 'G', status: 'OPEN', totalMinor: 7, dueDate: '2026-11-31' }] },
  ];
  const sales = [{ id: 'S1', currency: 'BRL', invoices: [
    { id: 'X', outstandingMinor: 800, refundableMinor: 0, dueDate: '2026-12-27' },
    { id: 'Y', outstandingMinor: 0, refundableMinor: 125, dueDate: '2026-12-22' },
    { id: 'Z', outstandingMinor: 0, refundableMinor: 25, refundDueDate: '2026-12-28' },
  ] }];
  const forecast = buildCashForecast({ purchases, sales, asOf });
  const brl = forecast.currencies.find(row => row.currency === 'BRL');
  assert.equal(forecast.basis, 'OPEN_DOCUMENTS_CURRENT_BALANCES');
  assert.equal(brl.payableMinor, '510');
  assert.equal(brl.blockedPayableMinor, '10000');
  assert.equal(brl.collectibleMinor, '800');
  assert.equal(brl.refundableMinor, '150');
  assert.equal(brl.netProjectedMinor, '140');
  assert.equal(brl.buckets.overdue.payableMinor, '500');
  assert.equal(brl.buckets.dueToday.blockedPayableMinor, '10000');
  assert.equal(brl.buckets.next7Days.collectibleMinor, '800');
  assert.equal(brl.buckets.next30Days.refundableMinor, '25');
  assert.equal(brl.buckets.unknownDueDate.refundableMinor, '125');
  assert.equal(forecast.currencies.find(row => row.currency === 'USD').buckets.later.netProjectedMinor, '-75');
  assert.equal(forecast.currencies.find(row => row.currency === null).buckets.unknownDueDate.payableMinor, '7');
  assert.equal(forecast.documents.length, 8);
  const scoped = buildCashForecast({ purchases, sales, asOf, currency: 'BRL', bucket: 'unknownDueDate', field: 'refundableMinor' });
  assert.deepEqual(scoped.filters, { currency: 'BRL', bucket: 'unknownDueDate', field: 'refundableMinor' });
  assert.deepEqual(scoped.documents.map(doc => doc.invoiceId), ['Y']);
  assert.equal(scoped.currencies[0].netProjectedMinor, '-125');
  assert.deepEqual(buildCashForecast({ purchases, sales, asOf, currency: 'UNKNOWN' }).documents.map(doc => doc.invoiceId), ['G']);
  const exactWindow = buildCashForecast({ purchases, sales, asOf, currency: 'BRL', dueFrom: asOf, dueTo: '2026-12-27' });
  assert.deepEqual(exactWindow.documents.map(doc => doc.invoiceId), ['B', 'X']);
  assert.equal(exactWindow.currencies[0].netProjectedMinor, '800');
  const refundsOnLastDay = buildCashForecast({ purchases, sales, asOf, field: 'refundableMinor', dueTo: '2026-12-28' });
  assert.deepEqual(refundsOnLastDay.documents.map(doc => doc.invoiceId), ['Z']);
  assert.equal(refundsOnLastDay.currencies[0].refundableMinor, '25');
  const lowerBound = buildCashForecast({ purchases, sales, asOf, dueFrom: '2026-12-28' });
  assert.deepEqual(lowerBound.documents.map(doc => doc.invoiceId), ['F', 'Z']);
  const aged = buildCashForecast({ purchases, sales, asOf, minOverdueDays: '1' });
  assert.deepEqual(aged.filters, { minOverdueDays: 1 });
  assert.deepEqual(aged.documents.map(doc => [doc.invoiceId, doc.overdueDays]), [['A', 1]]);
  assert.equal(aged.currencies[0].netProjectedMinor, '-500');
  assert.deepEqual(buildCashForecast({ purchases, sales, asOf, minOverdueDays: '2' }).documents, []);
  assert.deepEqual(buildCashForecast({ purchases, sales, asOf: '2026-12-29', minOverdueDays: '1', field: 'refundableMinor' })
    .documents.map(doc => [doc.invoiceId, doc.overdueDays]), [['Z', 1]]);
});

test('preserva centavos em totais agregados maiores que a precisão inteira de Number', () => {
  const sales = [{ id: 'S', currency: 'BRL', invoices: [
    { id: 'A', outstandingMinor: Number.MAX_SAFE_INTEGER }, { id: 'B', outstandingMinor: '2' },
  ] }];
  assert.equal(buildCashForecast({ purchases: [], sales, asOf }).currencies[0].collectibleMinor, '9007199254740993');
  assert.throws(() => buildCashForecast({ purchases: [], sales, asOf: '2026-02-29' }), { code: 'INVALID_FORECAST_DATE' });
});

test('separa homônimos, papel comercial, moeda e saldos de documentos sem vínculo', () => {
  const firstId = '3c0f3914-2a15-4c5a-991a-eb5ecd783ea7';
  const secondId = 'bff8dc12-0d07-4fa1-82bb-9897ab13a25d';
  const supplier = 'Universal';
  const purchases = [
    { id: 'A', supplier, supplierPartner: { id: firstId }, currency: 'BRL', invoices: [
      { id: 'A1', status: 'PARTIALLY_PAID', totalMinor: '9007199254740994', paidMinor: '1' },
      { id: 'A2', status: 'BLOCKED', totalMinor: '8' },
    ] },
    { id: 'B', supplier, supplierPartner: { id: secondId }, currency: 'BRL', invoices: [{ id: 'B1', status: 'OPEN', totalMinor: '21' }] },
    { id: 'C', supplier, supplierPartner: { id: firstId }, currency: 'USD', invoices: [{ id: 'C1', status: 'OPEN', totalMinor: '7' }] },
    { id: 'D', supplier, invoices: [{ id: 'D1', status: 'OPEN', totalMinor: '3' }] },
  ];
  const sales = [{ id: 'E', customer: supplier, customerPartner: { id: firstId }, currency: 'BRL',
    invoices: [{ id: 'E1', outstandingMinor: '120', refundableMinor: '12' }] }];
  const forecast = buildCashForecast({ purchases, sales, asOf });
  assert.deepEqual(forecast.counterpartySummary, [
    { counterparty: supplier, role: 'customer', currency: 'BRL', linked: true, payableMinor: '0', blockedPayableMinor: '0',
      collectibleMinor: '120', refundableMinor: '12', netProjectedMinor: '108' },
    { counterparty: supplier, role: 'supplier', currency: null, linked: false, ordinal: 1, payableMinor: '3', blockedPayableMinor: '0',
      collectibleMinor: '0', refundableMinor: '0', netProjectedMinor: '-3' },
    { counterparty: supplier, role: 'supplier', currency: 'BRL', linked: true, ordinal: 2, payableMinor: '9007199254740993', blockedPayableMinor: '8',
      collectibleMinor: '0', refundableMinor: '0', netProjectedMinor: '-9007199254740993' },
    { counterparty: supplier, role: 'supplier', currency: 'USD', linked: true, ordinal: 2, payableMinor: '7', blockedPayableMinor: '0',
      collectibleMinor: '0', refundableMinor: '0', netProjectedMinor: '-7' },
    { counterparty: supplier, role: 'supplier', currency: 'BRL', linked: true, ordinal: 3, payableMinor: '21', blockedPayableMinor: '0',
      collectibleMinor: '0', refundableMinor: '0', netProjectedMinor: '-21' },
  ]);
  assert.deepEqual(forecast.documents.map(doc => doc.counterpartyOrdinal), [2, 2, 3, 2, 1, undefined, undefined]);
  assert.ok([firstId, secondId].every(id => !JSON.stringify(forecast).includes(id)));
});

const connectionString = process.env.ERP_TEST_DATABASE_URL;
test('consulta PostgreSQL isola empresa, filial e papel', { skip: !connectionString }, async () => {
  const schema = `erp_cash_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString });
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  const treasury = { role: 'treasury', companyId: 'comp1', branchId: 'sp' };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../platform/001-initial.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../platform/002-stock-and-sales.sql', import.meta.url), 'utf8'));
    await pool.query("INSERT INTO erp_company VALUES ('comp1','Companhia 1'),('comp2','Companhia 2'); INSERT INTO erp_branch VALUES ('comp1','sp','SP','BR-SP'),('comp1','mg','MG','BR-MG'),('comp2','sp','SP','BR-SP')");
    const payable = { supplier: 'Fornecedor Açúcar %_', supplierPartner: { id: randomUUID() }, currency: 'BRL',
      invoices: [{ id: 'P', status: 'OPEN', paidMinor: 0, totalMinor: 100, dueDate: asOf }] };
    const receivable = { customer: 'Cliente Norte', currency: 'USD',
      invoices: [{ id: 'S', status: 'OPEN', outstandingMinor: '9007199254740993', refundableMinor: 0 }] };
    const purchaseId = randomUUID();
    const saleId = randomUUID();
    await pool.query("INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,'comp1','sp',$4),($2,'comp1','mg',$4),($3,'comp2','sp',$4)",
      [purchaseId, randomUUID(), randomUUID(), payable]);
    await pool.query("INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,'comp1','sp',$3),($2,'comp2','sp',$3)",
      [saleId, randomUUID(), receivable]);
    const forecast = await getCashForecast(pool, treasury, { asOf });
    assert.deepEqual(forecast.documents.map(doc => doc.documentId), [purchaseId, saleId]);
    assert.deepEqual(forecast.documents.map(doc => doc.counterparty), [payable.supplier, receivable.customer]);
    assert.deepEqual(forecast.currencies.map(row => row.netProjectedMinor), ['-100', '9007199254740993']);
    assert.deepEqual(forecast.counterpartySummary.map(row => [row.counterparty, row.linked, row.netProjectedMinor]),
      [[receivable.customer, false, '9007199254740993'], [payable.supplier, true, '-100']]);
    assert.equal(JSON.stringify(forecast).includes(payable.supplierPartner.id), false);
    assert.deepEqual(await getCashForecast(pool, { ...treasury, role: 'accounting_manager' }, { asOf }), forecast);
    await assert.rejects(getCashForecast(pool, { ...treasury, role: 'warehouse' }, { asOf }), { code: 'FORECAST_ACCESS_DENIED' });
    const exported = await exportCashForecast(pool, treasury, { asOf });
    assert.deepEqual(JSON.parse(JSON.stringify(exported)), { schemaVersion: 1, ...forecast });
    const supplierFilters = { asOf, counterparty: '  AÇÚCAR %_ ', field: 'payableMinor', limit: 1 };
    const supplierForecast = await getCashForecast(pool, treasury, supplierFilters);
    assert.deepEqual(supplierForecast.documents, [forecast.documents[0]]);
    assert.deepEqual(supplierForecast.currencies, [forecast.currencies[0]]);
    assert.deepEqual(supplierForecast.counterpartySummary, [forecast.counterpartySummary[1]]);
    assert.deepEqual(supplierForecast.filters, { counterparty: 'AÇÚCAR %_', field: 'payableMinor' });
    assert.deepEqual(await exportCashForecast(pool, treasury, supplierFilters), { schemaVersion: 1, ...supplierForecast });
    const unlinkedCustomerFilters = { asOf, counterpartyRole: 'customer', counterpartyLink: 'UNLINKED', limit: 1, offset: 1 };
    const unlinkedCustomers = await getCashForecast(pool, treasury, unlinkedCustomerFilters);
    assert.deepEqual(unlinkedCustomers.documents, []);
    assert.deepEqual(unlinkedCustomers.pagination, { limit: 1, offset: 1, nextOffset: null, total: 1 });
    assert.deepEqual(unlinkedCustomers.currencies, [forecast.currencies[1]]);
    assert.deepEqual(unlinkedCustomers.counterpartySummary, [forecast.counterpartySummary[0]]);
    assert.deepEqual(await exportCashForecast(pool, treasury, unlinkedCustomerFilters), { schemaVersion: 1, ...unlinkedCustomers });
    assert.deepEqual((await getCashForecast(pool, treasury, { ...unlinkedCustomerFilters, offset: 0 })).documents, [forecast.documents[1]]);
    assert.deepEqual((await getCashForecast(pool, treasury, { ...unlinkedCustomerFilters, counterpartyRole: 'supplier' })).currencies, []);
    assert.deepEqual((await getCashForecast(pool, { ...treasury, branchId: 'mg' }, unlinkedCustomerFilters)).counterpartySummary, []);
    await assert.rejects(getCashForecast(null, treasury, { counterpartyRole: 'both' }), { code: 'INVALID_FORECAST_FILTER' });
    await assert.rejects(getCashForecast(null, treasury, { counterpartyLink: ['LINKED'] }), { code: 'INVALID_FORECAST_FILTER' });
    assert.deepEqual((await getCashForecast(pool, treasury, { asOf, counterparty: 'norte' })).documents, [forecast.documents[1]]);
    assert.deepEqual((await getCashForecast(pool, treasury, { asOf, counterparty: '%NAO_VALE%' })).documents, []);
    await assert.rejects(getCashForecast(null, treasury, { counterparty: ['norte'] }), { code: 'INVALID_FORECAST_FILTER' });
    assert.deepEqual((await exportCashForecast(pool, { ...treasury, branchId: 'mg' }, { asOf })).documents.map(doc => doc.field), ['payableMinor']);
    const filters = { asOf, currency: 'USD', bucket: 'unknownDueDate', field: 'collectibleMinor' };
    const filtered = await getCashForecast(pool, treasury, filters);
    assert.deepEqual(filtered.documents.map(doc => doc.documentId), [saleId]);
    assert.equal(filtered.currencies[0].netProjectedMinor, '9007199254740993');
    assert.deepEqual(await exportCashForecast(pool, treasury, filters), { schemaVersion: 1, ...filtered });
    const exactAmount = { ...filters, minAmountMinor: '9007199254740993', maxAmountMinor: '9007199254740993', limit: 1, offset: 1 };
    const amountPage = await getCashForecast(pool, treasury, exactAmount);
    assert.deepEqual(amountPage.documents, []);
    assert.deepEqual(amountPage.pagination, { limit: 1, offset: 1, total: 1, nextOffset: null });
    assert.deepEqual(amountPage.currencies, filtered.currencies);
    assert.deepEqual(amountPage.counterpartySummary, filtered.counterpartySummary);
    assert.equal(amountPage.filters.minAmountMinor, exactAmount.minAmountMinor);
    assert.equal(amountPage.filters.maxAmountMinor, exactAmount.maxAmountMinor);
    assert.deepEqual(await exportCashForecast(pool, treasury, exactAmount), { schemaVersion: 1, ...amountPage });
    assert.deepEqual((await getCashForecast(pool, treasury, { ...exactAmount, offset: 0 })).documents, filtered.documents);
    assert.deepEqual((await getCashForecast(pool, treasury, { ...filters, maxAmountMinor: '9007199254740992' })).currencies, []);
    assert.deepEqual((await getCashForecast(pool, treasury, { ...filters, minAmountMinor: '9007199254740994' })).currencies, []);
    for (const invalid of [{ minAmountMinor: '-1' }, { maxAmountMinor: '1.5' }, { maxAmountMinor: '100\n' },
      { maxAmountMinor: '1'.repeat(31) }, { minAmountMinor: ['100'] }, { minAmountMinor: 9007199254740992 },
      { minAmountMinor: '2', maxAmountMinor: '1' }]) {
      await assert.rejects(getCashForecast(null, treasury, { currency: 'USD', ...invalid }), { code: 'INVALID_FORECAST_AMOUNT_RANGE' });
    }
    for (const currency of [undefined, 'UNKNOWN']) {
      await assert.rejects(getCashForecast(null, treasury, { currency, minAmountMinor: '1' }), { code: 'INVALID_FORECAST_AMOUNT_CURRENCY' });
    }
    const firstPage = await getCashForecast(pool, treasury, { asOf, limit: '1' });
    assert.deepEqual(firstPage.documents, [forecast.documents[0]]);
    assert.deepEqual(firstPage.currencies, forecast.currencies);
    assert.deepEqual(firstPage.counterpartySummary, forecast.counterpartySummary);
    assert.deepEqual(firstPage.pagination, { offset: 0, limit: 1, total: 2, nextOffset: 1 });
    const pageFilters = { asOf, offset: firstPage.pagination.nextOffset, limit: 1 };
    const secondPage = await getCashForecast(pool, treasury, pageFilters);
    assert.deepEqual(secondPage.documents, [forecast.documents[1]]);
    assert.deepEqual(secondPage.currencies, forecast.currencies);
    assert.deepEqual(secondPage.counterpartySummary, forecast.counterpartySummary);
    assert.deepEqual(secondPage.pagination, { offset: 1, limit: 1, total: 2, nextOffset: null });
    assert.deepEqual(await exportCashForecast(pool, treasury, pageFilters), { schemaVersion: 1, ...secondPage });
    const filteredPage = await getCashForecast(pool, treasury, { ...filters, limit: '1', offset: '1' });
    assert.deepEqual(filteredPage.documents, []);
    assert.deepEqual(filteredPage.currencies, filtered.currencies);
    assert.deepEqual(filteredPage.counterpartySummary, filtered.counterpartySummary);
    assert.deepEqual(filteredPage.pagination, { offset: 1, limit: 1, total: 1, nextOffset: null });
    const invoiceSelection = { ...filters, documentId: saleId.toUpperCase(), invoiceId: ' S ', limit: 1 };
    const invoicePage = await getCashForecast(pool, treasury, invoiceSelection);
    assert.deepEqual(invoicePage.filters, { currency: 'USD', bucket: 'unknownDueDate', field: 'collectibleMinor',
      documentId: saleId, invoiceId: 'S' });
    assert.deepEqual(invoicePage.documents, [forecast.documents[1]]);
    assert.deepEqual(invoicePage.currencies, filtered.currencies);
    assert.deepEqual(invoicePage.pagination, { offset: 0, limit: 1, total: 1, nextOffset: null });
    assert.deepEqual(await exportCashForecast(pool, treasury, invoiceSelection), { schemaVersion: 1, ...invoicePage });
    const datedFilters = { asOf, dueFrom: asOf, dueTo: asOf, limit: 1 };
    const datedPage = await getCashForecast(pool, treasury, datedFilters);
    assert.deepEqual(datedPage.documents, [forecast.documents[0]]);
    assert.equal(datedPage.currencies[0].payableMinor, '100');
    assert.deepEqual(datedPage.pagination, { offset: 0, limit: 1, total: 1, nextOffset: null });
    assert.deepEqual(await exportCashForecast(pool, treasury, datedFilters), { schemaVersion: 1, ...datedPage });
    assert.deepEqual((await getCashForecast(pool, treasury, { ...datedFilters, bucket: 'unknownDueDate' })).documents, []);
    const overdueSelection = { asOf: '2026-12-22', minOverdueDays: '2', limit: 1, offset: 1 };
    const overduePage = await getCashForecast(pool, treasury, overdueSelection);
    assert.deepEqual(overduePage.documents, []);
    assert.deepEqual(overduePage.pagination, { offset: 1, limit: 1, total: 1, nextOffset: null });
    assert.equal(overduePage.currencies[0].payableMinor, '100');
    assert.equal(overduePage.counterpartySummary[0].payableMinor, '100');
    assert.deepEqual(await exportCashForecast(pool, treasury, overdueSelection), { schemaVersion: 1, ...overduePage });
    for (const minOverdueDays of ['0', '1.5', '-1', ['1'], null]) {
      await assert.rejects(getCashForecast(null, treasury, { minOverdueDays }), { code: 'INVALID_FORECAST_OVERDUE_DAYS' });
    }
    for (const invalid of [{ dueFrom: '2026-12-21', dueTo: asOf }, { dueTo: '2026-02-29' }, { dueFrom: [asOf] }]) {
      await assert.rejects(getCashForecast(null, treasury, invalid), { code: 'INVALID_FORECAST_DUE_WINDOW' });
    }
    assert.deepEqual((await getCashForecast(pool, treasury, { asOf, invoiceId: 'P' })).documents, [forecast.documents[0]]);
    assert.deepEqual((await getCashForecast(pool, treasury, { ...invoiceSelection, invoiceId: 's' })).currencies, []);
    assert.deepEqual((await getCashForecast(pool, { ...treasury, branchId: 'mg' }, { asOf, documentId: saleId })).documents, []);
    assert.deepEqual((await getCashForecast(pool, { ...treasury, companyId: 'comp2' }, { asOf, documentId: saleId })).documents, []);
    for (const invalid of [{ limit: '0' }, { limit: '101' }, { offset: '-1' }, { offset: ['1'] }]) {
      await assert.rejects(getCashForecast(null, treasury, invalid), { code: 'INVALID_FORECAST_PAGE' });
    }
    assert.deepEqual((await getCashForecast(pool, { ...treasury, branchId: 'mg' }, filters)).documents, []);
    for (const invalid of [{ currency: '' }, { bucket: 'all' }, { field: 'netProjectedMinor' }, { documentId: 'invalido' },
      { invoiceId: '' }, { invoiceId: 'A\0' }, { invoiceId: ['P'] }]) {
      await assert.rejects(getCashForecast(null, treasury, invalid), { code: 'INVALID_FORECAST_FILTER' });
    }
    await assert.rejects(exportCashForecast(pool, { ...treasury, role: 'warehouse' }, { asOf }), { code: 'FORECAST_ACCESS_DENIED' });
    await assert.rejects(exportCashForecast(pool, treasury, { asOf: '2026-02-29' }), { code: 'INVALID_FORECAST_DATE' });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
