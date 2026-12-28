import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnTransportRecord, createTransportRecord } from '../transport/index.mjs';
import { actOnTransportLoad, createTransportLoad } from '../transport/loads.mjs';
import { buildTransportFiscalLoadPacket, listTransportFiscalLoads } from './load-packets.mjs';
import {
  compareTransportFiscalPreview, createTransportFiscalPreview, exportTransportFiscalPreviewDossier, exportTransportFiscalPreviews, getTransportFiscalPreview, listTransportFiscalPreviews,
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
    '../accounting/004-accounting.sql', '../master-data/005-master-data.sql', '../transport/017-transport.sql',
    './032-transport-fiscal.sql', '../transport/054-transport-loads.sql', '../transport/055-transport-freight.sql',
    '../transport/059-transport-freight-contracts.sql', '../transport/117-transport-promised-delivery.sql']) {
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
  assert.deepEqual(await compareTransportFiscalPreview(db, preparer, current.id), {
    schemaVersion: 1, previewId: current.id, transportId: actual.id, model: 'CTE', version: 2,
    previewStatus: 'DRAFT', comparisonStatus: 'MATCHED', changes: [],
  });
  await assert.rejects(compareTransportFiscalPreview(db, other, current.id), { code: 'TRANSPORT_FISCAL_PREVIEW_NOT_FOUND' });
  await assert.rejects(compareTransportFiscalPreview(db, { ...preparer, role: 'warehouse' }, current.id),
    { code: 'TRANSPORT_FISCAL_ACCESS_DENIED' });
  const unavailable = randomUUID();
  await db.query(`INSERT INTO erp_transport_fiscal_preview (id, company_id, branch_id, transport_id, model, version,
    status, origin_jurisdiction, snapshot, created_by) VALUES ($1, 'co', 'main', $2, 'CTE', 1, 'DRAFT', 'BR-SP', '{}', 'preparer')`,
  [unavailable, foreign.id]);
  const unavailableReport = await compareTransportFiscalPreview(db, reviewer, unavailable);
  assert.equal(unavailableReport.comparisonStatus, 'SOURCE_UNAVAILABLE');
  assert.deepEqual(unavailableReport.changes, []);
  await db.query('DELETE FROM erp_transport_fiscal_preview WHERE id = $1', [unavailable]);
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
  const changed = await compareTransportFiscalPreview(db, reviewer, current.id);
  assert.equal(changed.comparisonStatus, 'CHANGED');
  assert.equal(changed.previewStatus, 'RETURNED');
  assert.deepEqual(changed.changes, [{ field: 'transportStatus', captured: 'READY', current: 'DISPATCHED' }]);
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

  await t.test('filtra a situação antes do limite e preserva a versão mais recente', async () => {
    await db.query(`INSERT INTO erp_transport_fiscal_preview (id, company_id, branch_id, transport_id, model, version,
        status, origin_jurisdiction, snapshot, created_by, created_at)
      SELECT gen_random_uuid(), 'co', 'main', $1, 'CTE', version,
        'DRAFT', 'BR-SP', '{}'::jsonb, 'preparer', statement_timestamp() + interval '1 second'
      FROM generate_series(4, 104) AS version`, [actual.id]);
    const unfiltered = await listTransportFiscalPreviews(db, preparer, { transportId: actual.id });
    assert.equal(unfiltered.length, 100);
    assert.ok(unfiltered.every(preview => preview.status === 'DRAFT'));
    const approvedPreviews = await listTransportFiscalPreviews(db, preparer, { transportId: actual.id, status: 'APPROVED' });
    assert.deepEqual(approvedPreviews.map(preview => [preview.id, preview.isLatest]), [[revised.id, false]]);
    const manifestSelection = { transportId: actual.id, status: 'DRAFT', model: 'MDFE', revision: 'LATEST' };
    const selectedManifest = await listTransportFiscalPreviews(db, preparer, manifestSelection);
    assert.deepEqual(selectedManifest.map(preview => preview.id), [manifest.id]);
    assert.deepEqual(await exportTransportFiscalPreviews(db, preparer, manifestSelection), {
      schemaVersion: 1, filters: manifestSelection, previews: selectedManifest, truncated: false,
    });
    assert.deepEqual(await listTransportFiscalPreviews(db, reviewer, { status: 'APPROVED', model: 'CTE', revision: 'LATEST' }), []);
    assert.deepEqual(await listTransportFiscalPreviews(db, reviewer, { status: 'APPROVED', model: 'CTE', revision: 'SUPERSEDED' }), approvedPreviews);
    await assert.rejects(listTransportFiscalPreviews(db, reviewer, { revision: 'UNKNOWN' }), { code: 'INVALID_TRANSPORT_FISCAL_REVISION' });
    await assert.rejects(listTransportFiscalPreviews(db, reviewer, { model: 'NFE' }), { code: 'INVALID_TRANSPORT_FISCAL_MODEL' });
    const historic = await getTransportFiscalPreview(db, reviewer, revised.id);
    assert.deepEqual(await exportTransportFiscalPreviewDossier(db, preparer, revised.id), { schemaVersion: 1, preview: historic });
    assert.deepEqual(historic.history.map(item => item.action), ['create', 'review']);
    await assert.rejects(exportTransportFiscalPreviewDossier(db, other, revised.id), { code: 'TRANSPORT_FISCAL_PREVIEW_NOT_FOUND' });
    assert.deepEqual(await exportTransportFiscalPreviews(db, preparer, { transportId: actual.id.toUpperCase(), status: 'APPROVED' }), {
      schemaVersion: 1, filters: { transportId: actual.id, status: 'APPROVED' }, previews: approvedPreviews, truncated: false,
    });
    assert.deepEqual(await exportTransportFiscalPreviews(db, preparer, { transportId: actual.id }), {
      schemaVersion: 1, filters: { transportId: actual.id, status: null }, previews: unfiltered, truncated: true,
      nextCursor: unfiltered.at(-1).id,
    });
    const firstPage = await exportTransportFiscalPreviews(db, reviewer, { transportId: actual.id, model: 'CTE' });
    const reviewedDay = new Date(approved.reviewedAt).toISOString().slice(0, 10);
    const reviewedSelection = { transportId: actual.id, status: 'APPROVED', reviewedFrom: reviewedDay, reviewedTo: reviewedDay };
    const reviewedExport = await exportTransportFiscalPreviews(db, reviewer, reviewedSelection);
    assert.deepEqual(reviewedExport, { schemaVersion: 1, filters: reviewedSelection, previews: approvedPreviews, truncated: false, filteredCount: '1' });
    const reviewedAfter = await exportTransportFiscalPreviews(db, reviewer, { ...reviewedSelection, cursor: revised.id });
    assert.deepEqual(reviewedAfter.previews, []);
    assert.equal(reviewedAfter.filteredCount, '1');
    const afterReviewedDay = new Date(Date.parse(reviewedDay) + 86_400_000).toISOString().slice(0, 10);
    assert.deepEqual(await listTransportFiscalPreviews(db, reviewer, { ...reviewedSelection, reviewedFrom: afterReviewedDay, reviewedTo: undefined }), []);
    assert.deepEqual(await listTransportFiscalPreviews(db, reviewer, { ...reviewedSelection, status: 'DRAFT' }), []);
    assert.equal((await exportTransportFiscalPreviews(db, other, reviewedSelection)).filteredCount, '0');
    await assert.rejects(listTransportFiscalPreviews(null, reviewer, { reviewedFrom: afterReviewedDay, reviewedTo: reviewedDay }),
      { code: 'INVALID_TRANSPORT_FISCAL_REVIEW_RANGE' });
    await assert.rejects(listTransportFiscalPreviews(null, reviewer, { reviewedFrom: '2026-02-30' }),
      { code: 'INVALID_TRANSPORT_FISCAL_REVIEW_RANGE' });
    const nextPage = await exportTransportFiscalPreviews(db, reviewer, {
      transportId: actual.id, model: 'CTE', cursor: firstPage.nextCursor.toUpperCase(),
    });
    assert.deepEqual(nextPage.filters, { transportId: actual.id, status: null, model: 'CTE', cursor: firstPage.nextCursor });
    assert.equal(nextPage.truncated, false);
    assert.equal(nextPage.previews.length, 4);
    assert.ok(nextPage.previews.every(preview => !unfiltered.some(first => first.id === preview.id)));
    const uuidSearch = { previewId: revised.id.toUpperCase(), status: 'APPROVED', model: 'CTE', revision: 'SUPERSEDED' };
    assert.deepEqual(await exportTransportFiscalPreviews(db, reviewer, uuidSearch), {
      schemaVersion: 1, filters: { ...uuidSearch, transportId: null, previewId: revised.id }, previews: approvedPreviews, truncated: false,
    });
    assert.deepEqual(await listTransportFiscalPreviews(db, other, uuidSearch), []);
    await assert.rejects(listTransportFiscalPreviews(db, other, { cursor: firstPage.nextCursor }),
      { code: 'INVALID_TRANSPORT_FISCAL_CURSOR' });
    assert.deepEqual((await exportTransportFiscalPreviews(db, other, { status: 'APPROVED' })).previews, []);
    await assert.rejects(exportTransportFiscalPreviews(db, { ...reviewer, role: 'warehouse' }),
      { code: 'TRANSPORT_FISCAL_ACCESS_DENIED' });
    await assert.rejects(exportTransportFiscalPreviews(db, reviewer, { status: 'INVALID' }),
      { code: 'INVALID_TRANSPORT_FISCAL_STATUS' });
    const returnedPreviews = await listTransportFiscalPreviews(db, reviewer, { status: 'RETURNED' });
    assert.deepEqual(returnedPreviews.map(preview => preview.id), [current.id]);
    assert.deepEqual(await listTransportFiscalPreviews(db, preparer, { transportId: foreign.id, status: 'APPROVED' }), []);
    assert.deepEqual(await listTransportFiscalPreviews(db, other, { status: 'APPROVED' }), []);
    assert.deepEqual(await listTransportFiscalPreviews(db, external, { status: 'APPROVED' }), []);
    await assert.rejects(listTransportFiscalPreviews(db, { ...reviewer, role: 'warehouse' }, { status: 'APPROVED' }),
      { code: 'TRANSPORT_FISCAL_ACCESS_DENIED' });
    for (const status of ['', 'REJECTED']) {
      await assert.rejects(listTransportFiscalPreviews(db, reviewer, { status }), { code: 'INVALID_TRANSPORT_FISCAL_STATUS' });
    }
  });

  await t.test('recompõe revisão e última versão antes da meia-noite UTC', async () => {
    const transport = await source('main');
    const first = randomUUID();
    const successor = randomUUID();
    await db.query(`INSERT INTO erp_transport_fiscal_preview (id, company_id, branch_id, transport_id, model, version,
      status, origin_jurisdiction, snapshot, created_by, created_at, reviewed_by, reviewed_at, review_reason)
      VALUES ($1, 'co', 'main', $3, 'CTE', 1, 'APPROVED', 'BR-SP', '{}', 'preparer',
        '2030-01-01T23:59:59.999999Z', 'reviewer', '2030-01-02T00:00:00Z', 'Parecer posterior'),
        ($2, 'co', 'main', $3, 'CTE', 2, 'DRAFT', 'BR-SP', '{}', 'preparer',
        '2030-01-02T00:00:00Z', NULL, NULL, NULL)`, [first, successor, transport.id]);
    const before = { transportId: transport.id, asOf: '2030-01-01', revision: 'LATEST', status: 'DRAFT' };
    const historic = await exportTransportFiscalPreviews(db, reviewer, before);
    assert.equal(historic.filteredCount, '1');
    assert.deepEqual(historic.filters, before);
    assert.deepEqual(historic.previews.map(row => [row.id, row.isLatest, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
      [[first, true, 'DRAFT', null, null, null]]);
    const waiting = await exportTransportFiscalPreviews(db, reviewer, { ...before, minPendingHours: '0' });
    assert.deepEqual(waiting, { ...historic, filters: { ...before, minPendingHours: 0 } });
    assert.equal((await exportTransportFiscalPreviews(db, reviewer, { ...before, minPendingHours: '1' })).filteredCount, '0');
    assert.deepEqual((await listTransportFiscalPreviews(db, reviewer,
      { transportId: transport.id, asOf: '2030-01-02', minPendingHours: '23' })).map(row => row.id), [successor]);
    assert.deepEqual(await listTransportFiscalPreviews(db, reviewer,
      { transportId: transport.id, asOf: '2030-01-02', minPendingHours: '24' }), []);
    await assert.rejects(exportTransportFiscalPreviews(null, reviewer, { minPendingHours: '-1' }),
      { code: 'INVALID_TRANSPORT_FISCAL_PENDING_HOURS' });
    assert.deepEqual((await exportTransportFiscalPreviews(db, reviewer, { ...before, reviewedFrom: '2030-01-01' })).previews, []);
    assert.equal((await exportTransportFiscalPreviews(db, other, before)).filteredCount, '0');
    await assert.rejects(exportTransportFiscalPreviews(db, reviewer, { ...before, cursor: successor }),
      { code: 'INVALID_TRANSPORT_FISCAL_CURSOR' });
    await assert.rejects(exportTransportFiscalPreviews(null, reviewer, { asOf: '2030-02-30' }),
      { code: 'INVALID_TRANSPORT_FISCAL_CUTOFF' });
    const after = { ...before, asOf: '2030-01-02', status: 'APPROVED', revision: 'SUPERSEDED', reviewedFrom: '2030-01-02' };
    const reviewed = await exportTransportFiscalPreviews(db, reviewer, after);
    assert.deepEqual(reviewed.previews.map(row => [row.id, row.isLatest, row.status, row.reviewReason]),
      [[first, false, 'APPROVED', 'Parecer posterior']]);
  });

  await t.test('dossiê usa somente transportes da carga e últimas revisões aprovadas na filial', async () => {
    const included = [await source('main'), await source('main')];
    const dispatcher = { ...preparer, role: 'transport_dispatcher' };
    const load = await transaction(db, client => createTransportLoad(client, dispatcher, {
      reference: 'CARGA-FISCAL', reason: 'Agrupar para conferência', transportIds: included.map(item => item.id),
    }));
    const packetFor = actor => buildTransportFiscalLoadPacket(db, actor, load.id);
    const initial = await packetFor(preparer);
    assert.equal(initial.kind, 'INTERNAL_TRANSPORT_FISCAL_LOAD_PACKET');
    assert.equal(initial.ready, false);
    assert.deepEqual(initial.issues.map(issue => issue.code), [
      'LOAD_NOT_RELEASED', 'MISSING_PREVIEW', 'MISSING_PREVIEW', 'MISSING_PREVIEW', 'MISSING_PREVIEW',
    ]);
    assert.deepEqual(initial.shipments.map(row => row.transportId), included.map(row => row.id));
    assert.deepEqual((await listTransportFiscalLoads(db, reviewer)).loads.map(row => [row.id, row.shipmentCount]), [[load.id, 2]]);
    assert.deepEqual((await listTransportFiscalLoads(db, other)).loads, []);
    await assert.rejects(packetFor(other), { code: 'TRANSPORT_FISCAL_LOAD_NOT_FOUND' });
    await assert.rejects(packetFor(external), { code: 'TRANSPORT_FISCAL_LOAD_NOT_FOUND' });
    await assert.rejects(packetFor(dispatcher), { code: 'TRANSPORT_FISCAL_ACCESS_DENIED' });

    await transaction(db, client => actOnTransportLoad(client, dispatcher, load.id, 'release', { reason: 'Expedições conferidas' }));
    for (const transport of included) {
      for (const model of ['CTE', 'MDFE']) {
        const draft = await create(preparer, model, transport.id);
        await review(reviewer, draft.id);
      }
    }
    const ready = await packetFor(reviewer);
    assert.equal(ready.ready, true);
    assert.deepEqual(ready.issues, []);
    assert.equal(ready.shipments[0].previews.CTE.reviewedBy, reviewer.id);
    const newer = await create(preparer, 'CTE', included[0].id);
    const outdated = await packetFor(reviewer);
    assert.equal(outdated.ready, false);
    assert.equal(outdated.shipments[0].previews.CTE.id, newer.id);
    assert.deepEqual(outdated.issues, [{ code: 'PREVIEW_NOT_APPROVED', model: 'CTE', transportId: included[0].id }]);
    await review(reviewer, newer.id, 'RETURNED');
    assert.equal((await packetFor(reviewer)).ready, false);

    await transaction(db, client => actOnTransportLoad(client, dispatcher, load.id, 'cancel', { reason: 'Encerrar conferência' }));
    const cancelled = await packetFor(reviewer);
    assert.equal(cancelled.load.status, 'CANCELLED');
    assert.equal(cancelled.issues.filter(issue => issue.code === 'INACTIVE_SHIPMENT_LINK').length, 2);
    assert.ok(cancelled.shipments.every(row => row.transportStatus === 'READY'));
  });

  await t.test('dossiê aponta mudanças em prévias aprovadas e volta a conferir com capturas atualizadas', async () => {
    const included = [await source('main'), await source('main')];
    const dispatcher = { ...preparer, role: 'transport_dispatcher' };
    const load = await transaction(db, client => createTransportLoad(client, dispatcher, {
      reference: 'CARGA-CAPTURA-ALTERADA', reason: 'Conferir a origem', transportIds: included.map(item => item.id),
    }));
    await transaction(db, client => actOnTransportLoad(client, dispatcher, load.id, 'release', { reason: 'Carga conferida' }));
    async function approveLatest(transport) {
      for (const model of ['CTE', 'MDFE']) {
        const draft = await create(preparer, model, transport.id);
        await review(reviewer, draft.id);
      }
    }
    await approveLatest(included[0]);
    await approveLatest(included[1]);
    const read = () => buildTransportFiscalLoadPacket(db, reviewer, load.id);
    assert.equal((await read()).ready, true);
    await transaction(db, client => actOnTransportRecord(client, dispatcher, included[0].id, 'dispatch', { reason: 'Despacho registrado' }));
    const changed = await read();
    assert.equal(changed.ready, false);
    const changes = [{ field: 'transportStatus', captured: 'READY', current: 'DISPATCHED' }];
    assert.deepEqual(changed.issues, ['CTE', 'MDFE'].map(model => ({
      code: 'PREVIEW_SOURCE_CHANGED', transportId: included[0].id, model, changes,
    })));
    assert.deepEqual((await compareTransportFiscalPreview(db, reviewer, changed.shipments[0].previews.CTE.id)).changes, changes);
    await approveLatest(included[0]);
    assert.equal((await read()).ready, true);
  });
});
