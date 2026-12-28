import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createShipmentPackage, exportShipmentDossier, exportShipmentPackages, listShipmentPackages, readShipmentBillingCoverage } from './packaging.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('volumes preservam escopo, rastreio e quantidades expedidas por SKU e lote', { skip: !url }, async t => {
  const schema = `erp_package_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query('ALTER TABLE erp_sales_order ADD UNIQUE (company_id, branch_id, id)');
  await db.query(await readFile(new URL('./080-shipment-packaging.sql', import.meta.url), 'utf8'));
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('external','main','Outra','BR-SP');`);
  const saleId = randomUUID();
  const shipmentId = 'ENVIO-1';
  const snapshot = { shipments: [{ id: shipmentId, items: [
    { allocationId: 'R-1', sku: 'CAIXA', lotCode: 'L-1', quantity: 2 },
    { allocationId: 'R-2', sku: 'CAIXA', lotCode: 'L-1', quantity: 1 },
    { allocationId: 'R-3', sku: 'CAIXA', quantity: 1 },
  ] }, { id: 'ENVIO-2', items: [{ sku: 'CAIXA', lotCode: 'L-1', quantity: 1 }] },
  { id: 'ENVIO-3', items: [{ sku: 'CAIXA', lotCode: 'L-1', quantity: 103 }] }],
  invoices: [{ id: 'FAT-1', items: [
    { shipmentId, sku: 'CAIXA', quantity: 2 },
    { shipmentId: 'ENVIO-2', sku: 'CAIXA', quantity: 1 },
  ] }, { id: 'FAT-2', items: [{ shipmentId, sku: 'CAIXA', quantity: 1 }] }],
  returns: [{ id: 'DEV-1', invoiceId: 'FAT-1', items: [{ shipmentId, sku: 'CAIXA', quantity: 1 }] }] };
  await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)', [saleId, 'co', 'main', snapshot]);
  const warehouse = { id: 'logistica', role: 'warehouse', companyId: 'co', branchId: 'main' };
  const seller = { ...warehouse, id: 'vendas', role: 'sales' };
  const lot = { sku: 'CAIXA', lotCode: 'l-1', quantity: 2 };
  const save = (reference, items, actor = warehouse, selectedShipment = shipmentId) => transaction(db, client =>
    createShipmentPackage(client, actor, saleId, selectedShipment, { reference, items, kind: 'BOX', reason: 'Volume conferido' }));
  await assert.rejects(save('CX-1', [lot], seller), { code: 'SHIPMENT_PACKAGE_ACCESS_DENIED' });
  await assert.rejects(save('CX-1', [lot], { ...warehouse, branchId: 'other' }), { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  await assert.rejects(listShipmentPackages(db, { ...warehouse, companyId: 'external' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  await assert.rejects(save('CX-1', [{ ...lot, lotCode: 'L-2' }]), { code: 'SHIPMENT_PACKAGE_EXCEEDS_SHIPPED' });
  await assert.rejects(save('CX-1', [{ sku: 'CAIXA', quantity: 2 }]), { code: 'SHIPMENT_PACKAGE_EXCEEDS_SHIPPED' });
  await assert.rejects(save('CX-1', [lot, { ...lot, lotCode: 'L-1' }]), { code: 'INVALID_SHIPMENT_PACKAGE' });
  const attempts = await Promise.allSettled([save('CX-1', [lot]), save('CX-2', [lot])]);
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'SHIPMENT_PACKAGE_EXCEEDS_SHIPPED');
  const pkg = attempts.find(attempt => attempt.status === 'fulfilled').value;
  assert.equal(pkg.items[0].lotCode, 'L-1');
  await assert.rejects(save(pkg.reference.toLowerCase(), [{ sku: 'CAIXA', quantity: 1 }]), { code: 'SHIPMENT_PACKAGE_DUPLICATE_REFERENCE' });
  const result = await listShipmentPackages(db, seller, saleId, shipmentId);
  assert.deepEqual(result.remainingItems, [{ sku: 'CAIXA', lotCode: 'L-1', quantity: 1 }, { sku: 'CAIXA', quantity: 1 }]);
  assert.equal(result.packages[0].id, pkg.id);
  assert.deepEqual(await exportShipmentPackages(db, seller, saleId.toUpperCase(), ` ${shipmentId} `),
    { schemaVersion: 1, saleId, shipmentId, ...result });
  assert.deepEqual(await exportShipmentDossier(db, seller, saleId.toUpperCase(), ` ${shipmentId} `), {
    schemaVersion: 1, saleId, shipment: { ...snapshot.shipments[0], occurredAt: null, dispatchPackingId: null, dispatch: null }, packaging: result,
  });
  await assert.rejects(exportShipmentDossier(db, { ...seller, branchId: 'other' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  await assert.rejects(exportShipmentDossier(db, seller, saleId, 'ENVIO-NOVO'), { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  const billing = await readShipmentBillingCoverage(db, { ...seller, role: 'billing' }, saleId.toUpperCase(), ` ${shipmentId} `);
  assert.deepEqual(billing, { schemaVersion: 1, saleId, shipmentId, items: [
    { sku: 'CAIXA', shippedQuantity: '4', billedQuantity: '3', returnedQuantity: '1', unbilledQuantity: '1', status: 'PARTIALLY_BILLED' },
  ], invoices: [
    { id: 'FAT-1', occurredAt: null, items: [{ sku: 'CAIXA', quantity: '2' }] },
    { id: 'FAT-2', occurredAt: null, items: [{ sku: 'CAIXA', quantity: '1' }] },
  ], returns: [{ id: 'DEV-1', occurredAt: null, invoiceId: 'FAT-1', items: [{ sku: 'CAIXA', quantity: '1' }] }] });
  const filteredBilling = await readShipmentBillingCoverage(db, seller, saleId, shipmentId,
    { sku: ' CAIXA ', billingStatus: 'PARTIALLY_BILLED' });
  assert.deepEqual(filteredBilling, { ...billing, filters: { sku: 'CAIXA', billingStatus: 'PARTIALLY_BILLED' }, filteredCount: '1' });
  for (const filter of [{ sku: 'OUTRO' }, { billingStatus: 'BILLED' }]) {
    const empty = await readShipmentBillingCoverage(db, seller, saleId, shipmentId, filter);
    assert.deepEqual(empty, { ...billing, items: [], invoices: [], returns: [], filters: filter, filteredCount: '0' });
  }
  await assert.rejects(readShipmentBillingCoverage(null, seller, saleId, shipmentId, { billingStatus: 'UNKNOWN' }),
    { code: 'INVALID_SHIPMENT_BILLING_STATUS' });
  assert.equal((await readShipmentBillingCoverage(db, seller, saleId, 'ENVIO-2')).items[0].status, 'BILLED');
  assert.equal((await readShipmentBillingCoverage(db, seller, saleId, 'ENVIO-3')).items[0].status, 'UNBILLED');
  const detailed = await readShipmentBillingCoverage(db, seller, saleId, shipmentId, { returnReconciliation: '1' });
  assert.deepEqual(detailed.returnReconciliation, [
    { invoiceId: 'FAT-1', sku: 'CAIXA', billedQuantity: '2', returnedQuantity: '1', netQuantity: '1',
      status: 'CONSISTENT', returnIds: ['DEV-1'] },
    { invoiceId: 'FAT-2', sku: 'CAIXA', billedQuantity: '1', returnedQuantity: '0', netQuantity: '1',
      status: 'CONSISTENT', returnIds: [] },
  ]);
  const damagedSaleId = randomUUID();
  await db.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
    [damagedSaleId, 'co', 'main', { ...snapshot, returns: [
      { id: 'DEV-EXCESS', invoiceId: 'FAT-1', items: [{ shipmentId, sku: 'CAIXA', quantity: 3 }] },
      { id: 'DEV-UNKNOWN', invoiceId: 'FAT-UNKNOWN', items: [{ shipmentId, sku: 'AUX', quantity: 1 }] },
      { id: 'DEV-WRONG-SKU', invoiceId: 'FAT-2', items: [{ shipmentId, sku: 'AUX', quantity: 2 }] },
    ] }]);
  const damaged = await readShipmentBillingCoverage(db, seller, damagedSaleId, shipmentId, { returnReconciliation: '1' });
  assert.equal(damaged.items.find(row => row.sku === 'CAIXA').status, 'PARTIALLY_BILLED');
  assert.deepEqual(damaged.returnReconciliation.map(({ invoiceId, sku, status, netQuantity }) => [invoiceId, sku, status, netQuantity]), [
    ['FAT-1', 'CAIXA', 'EXCESS_RETURN', '-1'], ['FAT-2', 'AUX', 'SKU_NOT_BILLED', '-2'],
    ['FAT-2', 'CAIXA', 'CONSISTENT', '1'], ['FAT-UNKNOWN', 'AUX', 'INVOICE_MISSING', '-1'],
  ]);
  const selectedDamage = await readShipmentBillingCoverage(db, seller, damagedSaleId, shipmentId,
    { sku: 'CAIXA', returnReconciliation: '1' });
  assert.deepEqual(selectedDamage.returnReconciliation, damaged.returnReconciliation.filter(row => row.sku === 'CAIXA'));
  await assert.rejects(readShipmentBillingCoverage(null, seller, saleId, shipmentId, { returnReconciliation: '0' }),
    { code: 'INVALID_SHIPMENT_RETURN_RECONCILIATION' });
  await assert.rejects(readShipmentBillingCoverage(db, { ...seller, companyId: 'external' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  await assert.rejects(readShipmentBillingCoverage(db, { ...seller, branchId: 'other' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  await assert.rejects(readShipmentBillingCoverage(db, { ...seller, role: 'requester' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_ACCESS_DENIED' });
  await assert.rejects(exportShipmentPackages(db, { ...seller, role: 'requester' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_ACCESS_DENIED' });
  await assert.rejects(exportShipmentPackages(db, { ...seller, branchId: 'other' }, saleId, shipmentId),
    { code: 'SHIPMENT_PACKAGE_SOURCE_NOT_FOUND' });
  await db.query(`INSERT INTO erp_shipment_package
    (id, company_id, branch_id, sale_id, shipment_id, reference, kind, items, reason, created_by)
    SELECT gen_random_uuid(), 'co', 'main', $1, 'ENVIO-3', 'V-' || n, 'BOX',
      '[{"sku":"CAIXA","lotCode":"L-1","quantity":1}]'::jsonb, 'Conferido', $2
    FROM generate_series(1,101) n`, [saleId, warehouse.id]);
  const bulkReport = await exportShipmentPackages(db, seller, saleId, 'ENVIO-3');
  assert.equal(bulkReport.truncated, true);
  assert.equal(bulkReport.packages.length, 100);
  assert.deepEqual(bulkReport.remainingItems, [{ sku: 'CAIXA', lotCode: 'L-1', quantity: 2 }]);
  assert.equal(bulkReport.nextCursor, bulkReport.packages.at(-1).id);
  const nextSelection = { cursor: bulkReport.nextCursor };
  const nextPage = await listShipmentPackages(db, seller, saleId, 'ENVIO-3', nextSelection);
  const { rows: ordered } = await db.query(`SELECT id FROM erp_shipment_package WHERE sale_id = $1 AND shipment_id = 'ENVIO-3'
    ORDER BY created_at DESC, id DESC`, [saleId]);
  assert.deepEqual([...bulkReport.packages, ...nextPage.packages].map(record => record.id), ordered.map(row => row.id));
  assert.equal(nextPage.truncated, false);
  assert.deepEqual(nextPage.remainingItems, bulkReport.remainingItems);
  assert.deepEqual(await exportShipmentPackages(db, seller, saleId, 'ENVIO-3', nextSelection), {
    schemaVersion: 1, saleId, shipmentId: 'ENVIO-3', ...nextPage,
  });
  assert.deepEqual((await listShipmentPackages(db, seller, saleId, 'ENVIO-3', { limit: '1' })).packages, bulkReport.packages.slice(0, 1));
  await assert.rejects(listShipmentPackages(db, seller, saleId, shipmentId, nextSelection), { code: 'INVALID_SHIPMENT_PACKAGE_CURSOR' });
  await assert.rejects(listShipmentPackages(db, seller, saleId, shipmentId, { cursor: 'invalid' }), { code: 'INVALID_SHIPMENT_PACKAGE_CURSOR' });
  await assert.rejects(listShipmentPackages(db, seller, saleId, shipmentId, { limit: 101 }), { code: 'INVALID_SHIPMENT_PACKAGE_LIMIT' });
  await save('CX-3', result.remainingItems);
  assert.deepEqual((await listShipmentPackages(db, warehouse, saleId, shipmentId)).remainingItems, []);
  await save(pkg.reference, [{ ...lot, quantity: 1 }], warehouse, 'ENVIO-2');
  await assert.rejects(db.query('DELETE FROM erp_shipment_package WHERE id = $1', [pkg.id]), { code: 'P8001' });
  const { rows: [sale] } = await db.query('SELECT snapshot FROM erp_sales_order WHERE id = $1', [saleId]);
  assert.deepEqual(sale.snapshot, snapshot);
});
