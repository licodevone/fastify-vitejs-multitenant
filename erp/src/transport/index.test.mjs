import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applySalesAction } from '../sales/index.mjs';
import { actOnTransportRecord, createTransportRecord, getTransportRecord, listEligibleShipments, listTransportCarriers, listTransportRecords } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('transporte usa expedição real do agregado, evita duplicação e mantém a trilha da entrega', { skip: !url }, async t => {
  const schema = `erp_transport_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', './017-transport.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const partner = async (company, name, kind, taxId, active = true) => {
    const id = randomUUID();
    await db.query('INSERT INTO erp_partner (id,company_id,name,tax_id,kind,active) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, company, name, taxId, kind, active]);
    return id;
  };
  const carrier = await partner('co', 'Cargas 100% Piloto', 'supplier', '00000000000001');
  const customer = await partner('co', 'Não transporta', 'customer', '00000000000002');
  const inactive = await partner('co', 'Inativa', 'supplier', '00000000000003', false);
  const externalCarrier = await partner('external', 'Externa', 'both', '00000000000001');
  const actor = (role, id = role) => ({ id, role, companyId: 'co', branchId: 'main' });
  const dispatcher = actor('transport_dispatcher', 'desk');
  const dispatchShift = actor('transport_dispatcher', 'shift');
  const receiver = actor('transport_receiver', 'receiver');
  const other = { ...dispatcher, branchId: 'other' };
  const external = { ...dispatcher, companyId: 'external' };
  const sale = async (branchId, shipped) => {
    const seller = { ...actor('sales'), branchId };
    const warehouse = { ...actor('warehouse'), branchId };
    const id = randomUUID();
    let snapshot = applySalesAction(null, 'create', { id, customer: 'Cliente piloto', items: [{ sku: 'AA', quantity: 2, unitPriceMinor: 100 }] }, seller);
    if (shipped) {
      snapshot = applySalesAction(snapshot, 'confirm', {}, { ...actor('sales_manager'), branchId });
      snapshot = applySalesAction(snapshot, 'allocate', { allocationId: 'R-1', items: [{ sku: 'AA', positionId: 'principal', quantity: 1, availableQuantity: 2 }] }, warehouse);
      snapshot = applySalesAction(snapshot, 'ship', { shipmentId: 'E-1', items: [{ sku: 'AA', positionId: 'principal', allocationId: 'R-1', quantity: 1 }] }, warehouse);
    }
    await db.query('INSERT INTO erp_sales_order (id,company_id,branch_id,snapshot) VALUES ($1,$2,$3,$4)', [id, 'co', branchId, snapshot]);
    return snapshot;
  };
  const first = await sale('main', true);
  const second = await sale('main', false);
  await sale('other', true);
  const create = (actor, saleId = first.id, carrierId = carrier, shipmentId = 'E-1') =>
    transaction(db, client => createTransportRecord(client, actor, { saleId, carrierId, shipmentId }));
  assert.deepEqual(await listTransportCarriers(db, dispatcher, { search: '%' }), [{ id: carrier, name: 'Cargas 100% Piloto' }]);
  assert.deepEqual(await listTransportCarriers(db, dispatcher, { search: '_' }), []);
  await assert.rejects(listTransportCarriers(db, receiver), { code: 'TRANSPORT_ACCESS_DENIED' });
  assert.deepEqual((await listEligibleShipments(db, dispatcher)).map(({ saleId, shipmentId }) => [saleId, shipmentId]), [[first.id, 'E-1']]);
  assert.deepEqual(await listEligibleShipments(db, external), []);
  await assert.rejects(create(other), { code: 'TRANSPORT_SALE_NOT_FOUND' });
  await assert.rejects(create(receiver), { code: 'TRANSPORT_ACCESS_DENIED' });
  await assert.rejects(create(dispatcher, second.id), { code: 'TRANSPORT_SHIPMENT_UNAVAILABLE' });
  await assert.rejects(create(dispatcher, first.id, carrier, 'E-2'), { code: 'TRANSPORT_SHIPMENT_UNAVAILABLE' });
  await assert.rejects(create(dispatcher, first.id, externalCarrier), { code: 'TRANSPORT_CARRIER_NOT_FOUND' });
  await assert.rejects(create(dispatcher, first.id, customer), { code: 'TRANSPORT_CARRIER_INELIGIBLE' });
  await assert.rejects(create(dispatcher, first.id, inactive), { code: 'TRANSPORT_CARRIER_INELIGIBLE' });

  const raced = await Promise.allSettled([create(dispatcher), create(dispatcher)]);
  const ready = raced.find(result => result.status === 'fulfilled').value;
  assert.equal(raced.find(result => result.status === 'rejected').reason.code, 'TRANSPORT_SHIPMENT_DUPLICATE');
  assert.equal(ready.status, 'READY');
  assert.equal(ready.shippedAt.toISOString(), first.shipments[0].occurredAt);
  assert.deepEqual(await listEligibleShipments(db, dispatcher), []);
  assert.deepEqual(await listTransportRecords(db, other), []);
  await assert.rejects(getTransportRecord(db, other, ready.id), { code: 'TRANSPORT_RECORD_NOT_FOUND' });
  const act = (actor, operation, occurrenceType) => transaction(db, client =>
    actOnTransportRecord(client, actor, ready.id, operation, { reason: 'Evidência de teste', occurrenceType }));
  await assert.rejects(act(receiver, 'deliver'), { code: 'TRANSPORT_STATE_CONFLICT' });
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [carrier]);
  await assert.rejects(act(dispatchShift, 'dispatch'), { code: 'TRANSPORT_CARRIER_INELIGIBLE' });
  await db.query('UPDATE erp_partner SET active = true WHERE id = $1', [carrier]);
  assert.equal((await act(dispatchShift, 'dispatch')).status, 'DISPATCHED');
  await assert.rejects(act({ ...receiver, id: dispatcher.id }, 'deliver'), { code: 'TRANSPORT_SEGREGATION_REQUIRED' });
  await assert.rejects(act({ ...receiver, id: dispatchShift.id }, 'occurrence', 'DAMAGE'), { code: 'TRANSPORT_SEGREGATION_REQUIRED' });
  await assert.rejects(act(receiver, 'occurrence', 'ALTERED'), { code: 'INVALID_TRANSPORT_OCCURRENCE' });
  assert.equal((await act(receiver, 'occurrence', 'DELAY')).status, 'DISPATCHED');
  const delivered = await act(receiver, 'deliver');
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(delivered.deliveredBy, receiver.id);
  assert.deepEqual(delivered.history.map(event => event.action), ['create', 'dispatch', 'occurrence', 'deliver']);
  assert.equal(delivered.history[2].occurrenceType, 'DELAY');
  await assert.rejects(act(receiver, 'deliver'), { code: 'TRANSPORT_STATE_CONFLICT' });
  assert.deepEqual((await db.query('SELECT snapshot FROM erp_sales_order WHERE id = $1', [first.id])).rows[0].snapshot, first);
});
