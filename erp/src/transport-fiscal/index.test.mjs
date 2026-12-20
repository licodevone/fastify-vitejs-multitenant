import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnTransportRecord, createTransportRecord } from '../transport/index.mjs';
import {
  createTransportFiscalPreview, getTransportFiscalPreview, listTransportFiscalPreviews,
  listTransportFiscalSources, reviewTransportFiscalPreview,
} from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('prévia fiscal preserva o transporte real, versões e revisão independente', { skip: !url }, async t => {
  const schema = `erp_transport_fiscal_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', '../transport/017-transport.sql', './032-transport-fiscal.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('co','portugal','Filial PT','PT'), ('external','main','Externa','BR-SP');`);
  const carrier = randomUUID();
  await db.query("INSERT INTO erp_partner (id,company_id,name,tax_id,kind) VALUES ($1,'co','Transportador piloto','00000000000001','supplier')", [carrier]);
  const source = async branchId => {
    const saleId = randomUUID();
    const shipment = { id: 'SHIP-1', occurredAt: '2026-12-20T12:00:00.000Z', items: [{ sku: 'A', quantity: 1 }] };
    await db.query("INSERT INTO erp_sales_order (id,company_id,branch_id,snapshot) VALUES ($1,'co',$2,$3)",
      [saleId, branchId, { id: saleId, status: 'SHIPPED', shipments: [shipment] }]);
    return transaction(db, client => createTransportRecord(client,
      { id: 'desk', role: 'transport_dispatcher', companyId: 'co', branchId }, { saleId, shipmentId: shipment.id, carrierId: carrier }));
  };
  const actual = await source('main');
  await source('other');
  const foreign = await source('portugal');
  const preparer = { id: 'preparer', role: 'transport_fiscal_preparer', companyId: 'co', branchId: 'main' };
  const reviewer = { ...preparer, id: 'reviewer', role: 'transport_fiscal_reviewer' };
  const other = { ...preparer, branchId: 'other' };
  const external = { ...preparer, companyId: 'external' };
  const foreignActor = { ...preparer, branchId: 'portugal' };
  const create = (actor, model, transportId = actual.id) => transaction(db, client =>
    createTransportFiscalPreview(client, actor, { model, reason: 'Conferência preliminar', transportId }));
  assert.deepEqual((await listTransportFiscalSources(db, preparer)).map(item => item.id), [actual.id]);
  assert.deepEqual(await listTransportFiscalSources(db, foreignActor), []);
  await assert.rejects(create(reviewer, 'CTE'), { code: 'TRANSPORT_FISCAL_ACCESS_DENIED' });
  await assert.rejects(create(preparer, 'NFE'), { code: 'INVALID_TRANSPORT_FISCAL_MODEL' });
  await assert.rejects(create(other, 'CTE'), { code: 'TRANSPORT_FISCAL_SOURCE_NOT_FOUND' });
  await assert.rejects(create(foreignActor, 'CTE', foreign.id), { code: 'TRANSPORT_FISCAL_JURISDICTION_UNSUPPORTED' });

  const raced = await Promise.all([create(preparer, 'CTE'), create(preparer, 'CTE')]);
  const [old, current] = raced.sort((left, right) => left.version - right.version);
  assert.deepEqual([old.version, current.version], [1, 2]);
  assert.equal(current.originJurisdiction, 'BR-SP');
  assert.deepEqual(current.snapshot, {
    saleId: actual.saleId, shipmentId: actual.shipmentId, shippedAt: '2026-12-20T12:00:00.000Z',
    carrierId: carrier, carrierName: 'Transportador piloto', carrierVersion: 1, transportStatus: 'READY',
  });
  const review = (actor, id, decision = 'APPROVED') => transaction(db, client =>
    reviewTransportFiscalPreview(client, actor, id, { decision, reason: 'Revisão interna de teste' }));
  await assert.rejects(review(reviewer, old.id), { code: 'TRANSPORT_FISCAL_STATE_CONFLICT' });
  await assert.rejects(review({ ...reviewer, id: preparer.id }, current.id), { code: 'TRANSPORT_FISCAL_SEGREGATION_REQUIRED' });
  assert.deepEqual(await listTransportFiscalPreviews(db, external), []);
  await assert.rejects(getTransportFiscalPreview(db, other, current.id), { code: 'TRANSPORT_FISCAL_PREVIEW_NOT_FOUND' });
  const returned = await review(reviewer, current.id, 'RETURNED');
  assert.equal(returned.status, 'RETURNED');
  assert.deepEqual(returned.history.map(item => item.action), ['create', 'review']);
  await assert.rejects(review(reviewer, current.id), { code: 'TRANSPORT_FISCAL_STATE_CONFLICT' });

  await transaction(db, client => actOnTransportRecord(client, { ...preparer, id: 'desk', role: 'transport_dispatcher' }, actual.id,
    'dispatch', { reason: 'Expedição piloto' }));
  const revised = await create(preparer, 'CTE');
  assert.equal(revised.version, 3);
  assert.equal(revised.snapshot.transportStatus, 'DISPATCHED');
  assert.equal((await getTransportFiscalPreview(db, preparer, current.id)).snapshot.transportStatus, 'READY');
  const manifest = await create(preparer, 'MDFE');
  assert.equal(manifest.version, 1);
  const approved = await review(reviewer, revised.id);
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.reviewedBy, reviewer.id);
  const rows = await listTransportFiscalPreviews(db, preparer, { transportId: actual.id });
  assert.deepEqual(rows.filter(item => item.isLatest).map(item => item.id).sort(), [manifest.id, revised.id].sort());
  assert.equal((await db.query('SELECT status FROM erp_transport_record WHERE id = $1', [actual.id])).rows[0].status, 'DISPATCHED');
});
