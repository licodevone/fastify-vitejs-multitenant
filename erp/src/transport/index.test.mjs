import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applySalesAction } from '../sales/index.mjs';
import { actOnTransportRecord, createTransportRecord, exportTransportRecordRegistry, getTransportRecord,
  listEligibleShipments, listTransportCarriers, listTransportRecordPage, listTransportRecords } from './index.mjs';
import { actOnTransportLoad, createTransportLoad, exportTransportLoadRegistry, getTransportLoad, listEligibleTransportLoadRecords, listTransportLoads } from './loads.mjs';
import { compareFreightEstimates, createFreightEstimate, exportFreightEstimates, listFreightEstimates, reviewFreightEstimate } from './freight.mjs';
import { actOnFreightContract, createFreightContract, exportFreightContracts, listFreightContracts, readFreightContractCoverage } from './freight-contracts.mjs';
import { exportCarrierPerformance, getCarrierPerformance, getCarrierPerformanceDispatches } from './carrier-performance.mjs';
import { exportTransportLoadDeadlines, getTransportLoadDeadlineEvidence, listTransportLoadDeadlines } from './load-deadlines.mjs';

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
    '../accounting/004-accounting.sql', '../master-data/005-master-data.sql', './017-transport.sql', './054-transport-loads.sql',
    './055-transport-freight.sql', './059-transport-freight-contracts.sql', './117-transport-promised-delivery.sql']) {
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
  const create = (actor, saleId = first.id, carrierId = carrier, shipmentId = 'E-1', promisedDeliveryOn) =>
    transaction(db, client => createTransportRecord(client, actor, { saleId, carrierId, shipmentId, promisedDeliveryOn }));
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

  await assert.rejects(create(dispatcher, first.id, carrier, 'E-1', '2026-02-30'), { code: 'INVALID_TRANSPORT_DELIVERY_PROMISE' });
  const promised = () => create(dispatcher, first.id, carrier, 'E-1', '2026-12-23');
  const raced = await Promise.allSettled([promised(), promised()]);
  const ready = raced.find(result => result.status === 'fulfilled').value;
  assert.equal(raced.find(result => result.status === 'rejected').reason.code, 'TRANSPORT_SHIPMENT_DUPLICATE');
  assert.equal(ready.status, 'READY');
  assert.equal(ready.promisedDeliveryOn, '2026-12-23');
  await assert.rejects(db.query('UPDATE erp_transport_record SET promised_delivery_on = NULL WHERE id = $1', [ready.id]), { code: '55000' });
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
  assert.equal(delivered.promisedDeliveryOn, ready.promisedDeliveryOn);
  assert.equal(delivered.deliveredBy, receiver.id);
  assert.deepEqual(delivered.history.map(event => event.action), ['create', 'dispatch', 'occurrence', 'deliver']);
  assert.equal(delivered.history[2].occurrenceType, 'DELAY');
  await assert.rejects(act(receiver, 'deliver'), { code: 'TRANSPORT_STATE_CONFLICT' });
  assert.deepEqual((await db.query('SELECT snapshot FROM erp_sales_order WHERE id = $1', [first.id])).rows[0].snapshot, first);

  await t.test('consolida transportes da mesma filial e transportadora sem mudar os despachos', async () => {
    const transport = async (who = dispatcher, supplierId = carrier) => create(who, (await sale(who.branchId, true)).id, supplierId);
    const [a, b, foreign, mixed] = await Promise.all([transport(), transport(), transport(other), transport(dispatcher,
      await partner('co', 'Segunda transportadora', 'supplier', '00000000000004'))]);
    const request = (who, reference, transportIds) => transaction(db, client => createTransportLoad(client, who, {
      reference, transportIds, reason: 'Agrupar os volumes já preparados',
    }));
    const action = (who, loadId, name) => transaction(db, client => actOnTransportLoad(client, who, loadId, name, {
      reason: 'Conferência do despacho no piloto',
    }));
    const listing = await listEligibleTransportLoadRecords(db, dispatcher);
    assert.deepEqual(new Set(listing.records.map(record => record.id)), new Set([a.id, b.id, mixed.id]));
    await assert.rejects(request(dispatcher, 'Outra filial', [a.id, foreign.id]), { code: 'TRANSPORT_LOAD_RECORD_NOT_FOUND' });
    await assert.rejects(request(dispatcher, 'Misturada', [a.id, mixed.id]), { code: 'TRANSPORT_LOAD_MIXED_CARRIERS' });
    await assert.rejects(request(receiver, 'Sem acesso', [a.id, b.id]), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });
    await assert.rejects(request(dispatcher, 'Repetida', [a.id, a.id.toUpperCase()]), { code: 'INVALID_TRANSPORT_LOAD_RECORDS' });

    const racing = await Promise.allSettled([request(dispatcher, 'Carga A', [a.id, b.id]), request(dispatcher, 'Carga B', [b.id, a.id])]);
    const load = racing.find(result => result.status === 'fulfilled').value;
    assert.equal(racing.find(result => result.status === 'rejected').reason.code, 'TRANSPORT_LOAD_SHIPMENT_CLAIMED');
    assert.equal(load.status, 'DRAFT');
    assert.equal(load.carrierId, carrier);
    assert.equal(load.shipments.length, 2);
    assert.deepEqual((await listTransportLoads(db, other)).loads, []);
    assert.deepEqual((await listTransportLoads(db, receiver)).loads.map(item => item.id), [load.id]);
    await assert.rejects(getTransportLoad(db, external, load.id), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await assert.rejects(action(receiver, load.id, 'release'), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });
    await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [carrier]);
    await assert.rejects(action(dispatchShift, load.id, 'release'), { code: 'TRANSPORT_LOAD_CARRIER_INACTIVE' });
    await db.query('UPDATE erp_partner SET active = true WHERE id = $1', [carrier]);
    const released = await action(dispatchShift, load.id, 'release');
    assert.equal(released.status, 'RELEASED');
    assert.equal((await getTransportRecord(db, dispatcher, a.id)).status, 'READY');
    const cancelled = await action(dispatcher, load.id, 'cancel');
    assert.equal(cancelled.status, 'CANCELLED');
    assert.deepEqual(cancelled.history.map(event => event.action), ['create', 'release', 'cancel']);
    assert.deepEqual(cancelled.shipments, released.shipments);
    await assert.rejects(db.query('DELETE FROM erp_transport_load_event WHERE load_id = $1', [load.id]), { code: 'P0001' });

    const draft = await request(dispatcher, 'Nova carga', [a.id, b.id]);
    await transaction(db, client => actOnTransportRecord(client, dispatchShift, a.id, 'dispatch', { reason: 'Despacho individual' }));
    await assert.rejects(action(dispatchShift, draft.id, 'release'), { code: 'TRANSPORT_LOAD_RECORD_NOT_READY' });
    assert.equal((await action(dispatcher, draft.id, 'cancel')).status, 'CANCELLED');
    assert.deepEqual(new Set((await listEligibleTransportLoadRecords(db, dispatcher)).records.map(record => record.id)), new Set([b.id, mixed.id]));
  });

  await t.test('estima frete com cálculo exato, revisão independente e retrato da carga', async freightTest => {
    const a = await create(dispatcher, (await sale('main', true)).id);
    const b = await create(dispatcher, (await sale('main', true)).id);
    const load = await transaction(db, client => createTransportLoad(client, dispatcher, {
      reference: 'FRETE-PILOTO', transportIds: [a.id, b.id], reason: 'Preparação da carga para estimar frete',
    }));
    const estimateData = { currency: 'BRL', baseMinor: '9007199254740993', distanceKm: 7, perKmMinor: 1350,
      tollsMinor: '25', surchargeMinor: 3, reason: 'Estimativa de transporte interno' };
    const estimate = (who, data = estimateData) => transaction(db, client => createFreightEstimate(client, who, load.id, data));
    const review = (who, estimateId, decision = 'approve') => transaction(db, client =>
      reviewFreightEstimate(client, who, load.id, estimateId, { decision, reason: 'Verificação interna dos componentes' }));

    await assert.rejects(estimate(receiver), { code: 'TRANSPORT_FREIGHT_ACCESS_DENIED' });
    await assert.rejects(estimate(other), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await assert.rejects(estimate(dispatcher, { ...estimateData, totalMinor: '1' }), { code: 'INVALID_TRANSPORT_FREIGHT_INPUT' });
    await assert.rejects(estimate(dispatcher, { ...estimateData, baseMinor: 9007199254740992 }), { code: 'INVALID_TRANSPORT_FREIGHT_AMOUNT' });
    const racing = await Promise.allSettled([estimate(dispatcher), estimate(dispatchShift)]);
    const draft = racing.find(result => result.status === 'fulfilled').value;
    assert.equal(racing.find(result => result.status === 'rejected').reason.code, 'TRANSPORT_FREIGHT_PENDING');
    assert.equal(draft.status, 'DRAFT');
    assert.equal(draft.revision, 1);
    assert.equal(draft.distanceMinor, '9450');
    assert.equal(draft.totalMinor, '9007199254750471');
    assert.deepEqual(draft.loadSnapshot.shipments, load.shipments);
    assert.equal(draft.loadSnapshot.status, 'DRAFT');
    await assert.rejects(review(dispatcher, draft.id), { code: 'TRANSPORT_FREIGHT_ACCESS_DENIED' });
    await assert.rejects(review({ ...receiver, id: draft.createdBy }, draft.id), { code: 'TRANSPORT_FREIGHT_SEGREGATION' });
    await transaction(db, client => actOnTransportLoad(client, dispatchShift, load.id, 'release', { reason: 'Carga conferida' }));
    const reviewed = await Promise.allSettled([review(receiver, draft.id), review(receiver, draft.id)]);
    assert.equal(reviewed.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(reviewed.find(result => result.status === 'rejected').reason.code, 'TRANSPORT_FREIGHT_REVIEWED');

    await freightTest.test('controla a contratação da estimativa aprovada sem gerar efeitos financeiros', async () => {
      const request = { estimateId: draft.id, reference: 'CONTRATO-PILOTO', reason: 'Registrar compromisso para revisão interna' };
      const createContract = (actor, payload = request) => transaction(db, client => createFreightContract(client, actor, load.id, payload));
      await assert.rejects(createContract(receiver), { code: 'FREIGHT_CONTRACT_ACCESS_DENIED' });
      await assert.rejects(createContract(other), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
      const contracts = await Promise.allSettled([createContract(dispatcher), createContract(dispatchShift)]);
      assert.equal(contracts.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(contracts.find(result => result.status === 'rejected').reason.code, 'FREIGHT_CONTRACT_CONFLICT');
      const contract = contracts.find(result => result.status === 'fulfilled').value;
      assert.equal(contract.totalMinor, '9007199254750471');
      const pendingCoverage = await readFreightContractCoverage(db, dispatcher, { carrierId: load.carrierId, coverage: 'PENDING' });
      assert.equal(pendingCoverage.loads.find(row => row.loadId === load.id).contractId, contract.id);
      assert.equal(contract.estimateSnapshot.totalMinor, contract.totalMinor);
      assert.deepEqual(contract.estimateSnapshot.loadSnapshot.shipments, load.shipments);
      await assert.rejects(transaction(db, client => actOnTransportLoad(client, dispatcher, load.id, 'cancel', { reason: 'Inspecionar dependência' })),
        { code: 'TRANSPORT_LOAD_HAS_FREIGHT_CONTRACT' });
      const decide = (actor, action) => transaction(db, client => actOnFreightContract(client, actor, load.id, contract.id, action, {
        reason: 'Registrar decisão interna',
      }));
      await assert.rejects(decide(dispatcher, 'confirm'), { code: 'FREIGHT_CONTRACT_ACCESS_DENIED' });
      await assert.rejects(decide({ ...receiver, id: contract.createdBy }, 'confirm'), { code: 'FREIGHT_CONTRACT_SEGREGATION' });
      const actionSelection = { contractActions: '1' };
      const available = { allowed: true, blocker: null };
      const blocked = blocker => ({ allowed: false, blocker });
      const diagnosis = await listFreightContracts(db, receiver, load.id, actionSelection);
      assert.deepEqual(diagnosis.contracts[0].contractActions, { confirm: available, reject: available, cancel: available });
      assert.deepEqual((await listFreightContracts(db, dispatcher, load.id, actionSelection)).contracts[0].contractActions,
        { confirm: blocked('FREIGHT_CONTRACT_ACCESS_DENIED'), reject: blocked('FREIGHT_CONTRACT_ACCESS_DENIED'), cancel: available });
      assert.equal((await listFreightContracts(db, { ...receiver, id: contract.createdBy }, load.id, actionSelection))
        .contracts[0].contractActions.confirm.blocker, 'FREIGHT_CONTRACT_SEGREGATION');
      assert.deepEqual(await exportFreightContracts(db, receiver, load.id, actionSelection),
        { schemaVersion: 1, loadId: load.id, filters: actionSelection, ...diagnosis });
      await assert.rejects(listFreightContracts(db, receiver, load.id, { contractActions: '0' }),
        { code: 'INVALID_FREIGHT_CONTRACT_ACTION_DIAGNOSIS' });
      await transaction(db, async client => {
        await client.query('SAVEPOINT test_unavailable_carrier');
        await client.query('UPDATE erp_partner SET active = false WHERE id = $1', [load.carrierId]);
        const { contracts: [pending] } = await listFreightContracts(client, receiver, load.id, actionSelection);
        assert.deepEqual(pending.contractActions, { confirm: blocked('FREIGHT_CONTRACT_CARRIER_UNAVAILABLE'), reject: available, cancel: available });
        await assert.rejects(actOnFreightContract(client, receiver, load.id, contract.id, 'confirm', { reason: 'Conferir transportadora' }),
          { code: 'FREIGHT_CONTRACT_CARRIER_UNAVAILABLE' });
        await client.query('ROLLBACK TO SAVEPOINT test_unavailable_carrier');
      });
      const confirmed = await decide(receiver, 'confirm');
      assert.equal(confirmed.status, 'CONFIRMED');
      assert.deepEqual((await listFreightContracts(db, receiver, load.id, actionSelection)).contracts[0].contractActions,
        { confirm: blocked('FREIGHT_CONTRACT_STATE_CONFLICT'), reject: blocked('FREIGHT_CONTRACT_STATE_CONFLICT'), cancel: available });
      const hiddenContract = await listFreightContracts(db, receiver, load.id, { reference: 'outro', limit: '1' });
      assert.deepEqual(hiddenContract, { contracts: [], truncated: false, total: '0', activeContract: true, nextCursor: null });
      const confirmedCoverage = await readFreightContractCoverage(db, receiver, { carrierId: load.carrierId, coverage: 'CONFIRMED' });
      assert.deepEqual(confirmedCoverage.summary, [{ coverage: 'CONFIRMED', loadCount: '1' }]);
      assert.deepEqual(confirmedCoverage.contractTotals, [{ status: 'CONFIRMED', currency: 'BRL', contractCount: '1', totalMinor: contract.totalMinor }]);
      assert.equal(confirmedCoverage.loads[0].estimateStatus, 'APPROVED');
      const releaseDate = confirmedCoverage.loads[0].releasedAt.slice(0, 10);
      assert.equal((await readFreightContractCoverage(db, receiver, { from: releaseDate, to: releaseDate, coverage: 'CONFIRMED' })).loads[0].loadId, load.id);
      assert.deepEqual((await readFreightContractCoverage(db, other, { coverage: 'CONFIRMED' })).loads, []);
      assert.deepEqual((await readFreightContractCoverage(db, receiver, { coverage: 'CONFIRMED', minUncontractedHours: '0' })).loads, []);
      assert.deepEqual((await readFreightContractCoverage(db, receiver, { coverage: 'CONFIRMED', maxUncontractedHours: '87600' })).loads, []);
      await assert.rejects(readFreightContractCoverage(null, receiver, { minUncontractedHours: '87601' }),
        { code: 'INVALID_FREIGHT_COVERAGE_AGE' });
      await assert.rejects(readFreightContractCoverage(null, receiver, { from: '2027-01-01', to: '2026-01-01' }), { code: 'INVALID_FREIGHT_COVERAGE_FILTER' });
      await assert.rejects(readFreightContractCoverage(null, receiver, { cursor: '2026-01-01|invalid' }), { code: 'INVALID_FREIGHT_COVERAGE_CURSOR' });
      await assert.rejects(decide(dispatcher, 'cancel'), { code: 'FREIGHT_CONTRACT_STATE_CONFLICT' });
      await assert.rejects(db.query('UPDATE erp_transport_freight_contract SET reference = $1 WHERE id = $2',
        ['alterada', contract.id]), { code: 'P0001' });
      assert.equal((await decide(receiver, 'cancel')).status, 'CANCELLED');
      const missingContract = await readFreightContractCoverage(db, receiver, { coverage: 'APPROVED_ESTIMATE' });
      assert.equal(missingContract.loads.find(row => row.loadId === load.id).contractId, null);
      assert.deepEqual(missingContract.contractTotals, []);
      await db.query(`INSERT INTO erp_transport_load
        (id, company_id, branch_id, carrier_id, carrier_name, reference, status, created_by, decided_by, decided_at, decision_reason)
        SELECT gen_random_uuid(), company_id, branch_id, carrier_id, carrier_name, 'SEM-EST-' || seq, 'RELEASED',
          created_by, decided_by, statement_timestamp() - interval '36 hours 1 minute', 'Teste do recorte'
        FROM erp_transport_load CROSS JOIN generate_series(1, 51) AS seq WHERE id = $1`, [load.id]);
      const coveragePage = await readFreightContractCoverage(db, receiver, { carrierId: load.carrierId, coverage: 'NO_ESTIMATE' });
      assert.equal(coveragePage.loads.length, 50);
      assert.ok(coveragePage.nextCursor);
      const coverageTail = await readFreightContractCoverage(db, receiver, { carrierId: load.carrierId, coverage: 'NO_ESTIMATE',
        cursor: coveragePage.nextCursor });
      assert.deepEqual(coverageTail.summary, coveragePage.summary);
      assert.ok(coverageTail.loads.length > 0 && coverageTail.loads.every(row => !coveragePage.loads.some(first => first.loadId === row.loadId)));
      const agedSelection = { carrierId: load.carrierId, coverage: 'NO_ESTIMATE', minUncontractedHours: '36' };
      const agedPage = await readFreightContractCoverage(db, receiver, agedSelection);
      assert.equal(agedPage.filters.minUncontractedHours, 36);
      assert.deepEqual(agedPage.summary, [{ coverage: 'NO_ESTIMATE', loadCount: '51' }]);
      assert.ok(agedPage.loads.every(row => row.uncontractedHours === '36'));
      const agedTail = await readFreightContractCoverage(db, receiver, { ...agedSelection, cursor: agedPage.nextCursor });
      assert.deepEqual(agedTail.summary, agedPage.summary);
      assert.equal(agedTail.loads.length, 1);
      assert.equal(agedTail.loads[0].uncontractedHours, '36');
      const ageBand = { ...agedSelection, maxUncontractedHours: '36' };
      const ageBandPage = await readFreightContractCoverage(db, receiver, ageBand);
      assert.equal(ageBandPage.filters.maxUncontractedHours, 36);
      assert.deepEqual(ageBandPage.loads, agedPage.loads);
      assert.deepEqual(ageBandPage.summary, agedPage.summary);
      assert.deepEqual((await readFreightContractCoverage(db, receiver, { ...ageBand, cursor: ageBandPage.nextCursor })).loads,
        agedTail.loads);
      const upperOnly = { carrierId: load.carrierId, coverage: 'NO_ESTIMATE', maxUncontractedHours: '35' };
      assert.deepEqual((await readFreightContractCoverage(db, receiver, upperOnly)).loads, []);
      for (const bounds of [{ maxUncontractedHours: '1.5' }, { maxUncontractedHours: '87601' },
        { minUncontractedHours: '2', maxUncontractedHours: '1' }]) {
        await assert.rejects(readFreightContractCoverage(null, receiver, bounds), { code: 'INVALID_FREIGHT_COVERAGE_AGE' });
      }
      assert.deepEqual((await readFreightContractCoverage(db, receiver, { ...agedSelection, minUncontractedHours: '37' })).loads, []);
      assert.deepEqual((await readFreightContractCoverage(db, other, agedSelection)).loads, []);
      const registry = await listFreightContracts(db, receiver, load.id);
      const persisted = registry.contracts[0];
      assert.deepEqual(persisted.history.map(event => event.action), ['create', 'confirm', 'cancel']);
      assert.equal(persisted.estimateSnapshot.id, draft.id);
      const exported = await exportFreightContracts(db, receiver, load.id.toUpperCase());
      assert.deepEqual(exported, { schemaVersion: 1, loadId: load.id, ...registry });
      assert.equal(exported.contracts[0].totalMinor, '9007199254750471');
      await db.query(`WITH rejected AS (INSERT INTO erp_transport_freight_contract
        (id, company_id, branch_id, carrier_id, load_id, estimate_id, reference, currency, total_minor, estimate_snapshot, status, created_by, reason)
        SELECT gen_random_uuid(), company_id, branch_id, carrier_id, load_id, estimate_id, 'REJEITADA-' || seq,
          currency, total_minor, estimate_snapshot, 'REJECTED', created_by, reason
        FROM erp_transport_freight_contract CROSS JOIN generate_series(1, 101) AS seq WHERE id = $1 RETURNING id, created_at)
        INSERT INTO erp_transport_freight_contract_event (contract_id, action, status, actor_id, reason, occurred_at)
        SELECT rejected.id, event.action, event.status, event.actor, 'Evidência sintética', rejected.created_at
        FROM rejected CROSS JOIN (VALUES (1, 'create', 'PENDING', 'dispatcher'), (2, 'reject', 'REJECTED', 'receiver'))
          event(position, action, status, actor) ORDER BY rejected.id, event.position`, [contract.id]);
      const rejected = await listFreightContracts(db, receiver, load.id, { status: 'REJECTED' });
      assert.equal(rejected.contracts.length, 100);
      assert.equal(rejected.truncated, true);
      assert.ok(rejected.contracts.every(row => row.status === 'REJECTED'));
      const historyFilters = { status: 'REJECTED', reference: ' rejeitada- ', limit: '1' };
      const historyPage = await listFreightContracts(db, receiver, load.id, historyFilters);
      assert.equal(historyPage.total, '101');
      assert.equal(historyPage.nextCursor, historyPage.contracts[0].id);
      assert.equal(historyPage.activeContract, false);
      const nextHistoryFilters = { ...historyFilters, cursor: historyPage.nextCursor };
      const historyTail = await listFreightContracts(db, receiver, load.id, nextHistoryFilters);
      assert.equal(historyTail.total, historyPage.total);
      assert.notEqual(historyTail.contracts[0].id, historyPage.contracts[0].id);
      assert.deepEqual(await exportFreightContracts(db, receiver, load.id, nextHistoryFilters), {
        schemaVersion: 1, loadId: load.id, ...historyTail,
        filters: { ...nextHistoryFilters, reference: 'rejeitada-', limit: 1 },
      });
      await assert.rejects(listFreightContracts(db, receiver, load.id, { limit: '101' }), { code: 'INVALID_FREIGHT_CONTRACT_LIMIT' });
      await assert.rejects(listFreightContracts(db, receiver, load.id, { cursor: randomUUID() }), { code: 'INVALID_FREIGHT_CONTRACT_CURSOR' });
      assert.ok(!(await listFreightContracts(db, receiver, load.id)).contracts.some(row => row.id === contract.id));
      assert.deepEqual(await listFreightContracts(db, receiver, load.id, { status: 'CANCELLED' }), registry);
      assert.deepEqual(await exportFreightContracts(db, receiver, load.id, { status: 'CANCELLED' }),
        { schemaVersion: 1, loadId: load.id, filters: { status: 'CANCELLED' }, ...registry });
      await assert.rejects(listFreightContracts(db, receiver, load.id, { status: 'INVALID' }), { code: 'INVALID_FREIGHT_CONTRACT_STATUS' });
      await assert.rejects(exportFreightContracts(db, other, load.id, { status: 'CANCELLED' }), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
      await assert.rejects(exportFreightContracts(db, other, load.id), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
      await assert.rejects(exportFreightContracts(db, { ...receiver, role: 'controller' }, load.id), { code: 'FREIGHT_CONTRACT_ACCESS_DENIED' });
      const datedContractId = randomUUID();
      await db.query(`INSERT INTO erp_transport_freight_contract
        (id, company_id, branch_id, carrier_id, load_id, estimate_id, reference, currency, total_minor, estimate_snapshot, status, created_by, reason, created_at)
        SELECT $2, company_id, branch_id, carrier_id, load_id, estimate_id, 'CORTE-FRETE', currency, total_minor, estimate_snapshot,
          'CANCELLED', created_by, reason, '2099-01-01T23:00:00Z' FROM erp_transport_freight_contract WHERE id = $1`, [contract.id, datedContractId]);
      await db.query(`INSERT INTO erp_transport_freight_contract_event (contract_id, action, status, actor_id, reason, occurred_at) VALUES
        ($1, 'create', 'PENDING', 'dispatcher', 'Registro datado', '2099-01-01T23:00:00Z'),
        ($1, 'confirm', 'CONFIRMED', 'receiver', 'Confirmação datada', '2099-01-01T23:59:59.999999Z'),
        ($1, 'cancel', 'CANCELLED', 'receiver', 'Cancelamento posterior', '2099-01-02T00:00:00Z')`, [datedContractId]);
      const cutoff = { asOf: '2099-01-01', status: 'CONFIRMED', reference: 'CORTE-FRETE' };
      const asOfRegistry = await listFreightContracts(db, receiver, load.id, cutoff);
      assert.equal(asOfRegistry.activeContract, true);
      assert.equal(asOfRegistry.total, '1');
      assert.deepEqual(asOfRegistry.contracts.map(row => [row.id, row.status, row.history.map(event => event.action)]),
        [[datedContractId, 'CONFIRMED', ['create', 'confirm']]]);
      assert.deepEqual(await exportFreightContracts(db, receiver, load.id, cutoff), {
        schemaVersion: 1, loadId: load.id, filters: cutoff, ...asOfRegistry,
      });
      const historicalActions = await listFreightContracts(db, receiver, load.id, { ...cutoff, ...actionSelection });
      assert.deepEqual(historicalActions.contracts[0].contractActions, Object.fromEntries(['confirm', 'reject', 'cancel'].map(action =>
        [action, blocked('FREIGHT_CONTRACT_HISTORICAL_READ_ONLY')])));
      const afterCutoff = await listFreightContracts(db, receiver, load.id, { ...cutoff, asOf: '2099-01-02', status: 'CANCELLED' });
      assert.equal(afterCutoff.contracts[0].history.at(-1).action, 'cancel');
      assert.equal(afterCutoff.activeContract, false);
      const historicalCoverage = await readFreightContractCoverage(db, receiver, {
        asOf: cutoff.asOf, carrierId: load.carrierId, coverage: 'CONFIRMED',
      });
      assert.equal(historicalCoverage.filters.asOf, cutoff.asOf);
      assert.equal(historicalCoverage.loads.find(row => row.loadId === load.id).contractId, datedContractId);
      assert.deepEqual(historicalCoverage.contractTotals, [{
        status: 'CONFIRMED', currency: 'BRL', contractCount: '1', totalMinor: contract.totalMinor,
      }]);
      const coverageAfterCancel = await readFreightContractCoverage(db, receiver, {
        asOf: '2099-01-02', carrierId: load.carrierId, coverage: 'APPROVED_ESTIMATE',
      });
      assert.equal(coverageAfterCancel.loads.find(row => row.loadId === load.id).contractId, null);
      const cancelledLoadId = randomUUID();
      await db.query(`INSERT INTO erp_transport_load
        (id, company_id, branch_id, carrier_id, carrier_name, reference, status, created_by,
          decided_by, decided_at, decision_reason)
        SELECT $2, company_id, branch_id, carrier_id, carrier_name, 'CARGA-CANCELADA', 'CANCELLED',
          created_by, decided_by, '2099-01-02T00:00:00Z', 'Cancelamento datado' FROM erp_transport_load WHERE id = $1`,
      [load.id, cancelledLoadId]);
      await db.query(`INSERT INTO erp_transport_load_event (load_id, action, actor_id, reason, occurred_at) VALUES
        ($1, 'create', 'dispatcher', 'Criação datada', '2098-12-31T21:00:00Z'),
        ($1, 'release', 'dispatcher', 'Liberação datada', '2098-12-31T23:59:59.999999Z'),
        ($1, 'cancel', 'dispatcher', 'Cancelamento datado', '2099-01-02T00:00:00Z')`, [cancelledLoadId]);
      const historicalAge = { carrierId: load.carrierId, coverage: 'NO_ESTIMATE', minUncontractedHours: '24' };
      const beforeLoadCancel = await readFreightContractCoverage(db, receiver, { ...historicalAge, asOf: cutoff.asOf });
      assert.equal(beforeLoadCancel.loads.find(row => row.loadId === cancelledLoadId).uncontractedHours, '24');
      const atUpperBound = await readFreightContractCoverage(db, receiver, { ...historicalAge, maxUncontractedHours: '24', asOf: cutoff.asOf });
      assert.ok(atUpperBound.loads.some(row => row.loadId === cancelledLoadId));
      const belowActualAge = await readFreightContractCoverage(db, receiver,
        { carrierId: load.carrierId, coverage: 'NO_ESTIMATE', maxUncontractedHours: '23', asOf: cutoff.asOf });
      assert.ok(belowActualAge.loads.every(row => row.loadId !== cancelledLoadId));
      const afterLoadCancel = await readFreightContractCoverage(db, receiver, { ...historicalAge, asOf: '2099-01-02' });
      assert.ok(afterLoadCancel.loads.every(row => row.loadId !== cancelledLoadId));
      assert.deepEqual((await readFreightContractCoverage(db, other, { asOf: cutoff.asOf })).loads, []);
      await assert.rejects(listFreightContracts(db, receiver, load.id, { ...cutoff, asOf: '2098-12-31', cursor: datedContractId }),
        { code: 'INVALID_FREIGHT_CONTRACT_CURSOR' });
    });

    const next = await estimate(dispatcher, { ...estimateData, baseMinor: 100 });
    assert.equal(next.revision, 2);
    assert.equal(next.loadSnapshot.status, 'RELEASED');
    const comparisonFilters = { fromRevision: '1', toRevision: '2' };
    const comparison = await compareFreightEstimates(db, receiver, load.id.toUpperCase(), comparisonFilters);
    assert.equal(comparison.loadId, load.id);
    assert.equal(comparison.before.id, draft.id);
    assert.equal(comparison.before.loadSnapshot.status, 'DRAFT');
    assert.deepEqual(comparison.after, next);
    assert.equal(comparison.distanceChangeKm, 0);
    assert.deepEqual(comparison.variation, { baseMinor: '-9007199254740893', distanceMinor: '0',
      perKmMinor: '0', tollsMinor: '0', surchargeMinor: '0', totalMinor: '-9007199254740893' });
    await assert.rejects(compareFreightEstimates(db, other, load.id, comparisonFilters), { code: 'TRANSPORT_FREIGHT_NOT_FOUND' });
    await assert.rejects(compareFreightEstimates(null, receiver, load.id, { fromRevision: '2', toRevision: '1' }),
      { code: 'INVALID_TRANSPORT_FREIGHT_REVISION_RANGE' });
    const rollbackComparison = new Error('Descartar estimativa em outra moeda');
    await assert.rejects(transaction(db, async client => {
      await reviewFreightEstimate(client, receiver, load.id, next.id, { decision: 'reject', reason: 'Teste de moeda' });
      await createFreightEstimate(client, dispatcher, load.id, { ...estimateData, currency: 'USD' });
      const differentCurrencies = await compareFreightEstimates(client, receiver, load.id, { fromRevision: 1, toRevision: 3 });
      assert.equal(differentCurrencies.variation, null);
      assert.equal(differentCurrencies.after.currency, 'USD');
      throw rollbackComparison;
    }), error => error === rollbackComparison);
    const approvedPage = await listFreightEstimates(db, receiver, load.id, { status: 'APPROVED' });
    assert.deepEqual(approvedPage.estimates.map(row => row.id), [draft.id]);
    assert.deepEqual((await listFreightEstimates(db, receiver, load.id, { status: 'DRAFT' })).estimates.map(row => row.id), [next.id]);
    assert.deepEqual(await exportFreightEstimates(db, receiver, load.id, { status: 'APPROVED' }),
      { schemaVersion: 1, loadId: load.id, filters: { status: 'APPROVED' }, ...approvedPage });
    await assert.rejects(listFreightEstimates(db, receiver, load.id, { status: 'PENDING' }), { code: 'INVALID_TRANSPORT_FREIGHT_STATUS' });
    await assert.rejects(exportFreightEstimates(db, other, load.id, { status: 'APPROVED' }), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await transaction(db, client => actOnTransportLoad(client, dispatchShift, load.id, 'cancel', { reason: 'Carga retirada do planejamento' }));
    await assert.rejects(review(receiver, next.id), { code: 'TRANSPORT_FREIGHT_LOAD_CANCELLED' });
    assert.equal((await review(receiver, next.id, 'reject')).status, 'REJECTED');
    await assert.rejects(estimate(dispatcher), { code: 'TRANSPORT_FREIGHT_LOAD_CANCELLED' });
    const estimateRegistry = await listFreightEstimates(db, receiver, load.id);
    const { estimates } = estimateRegistry;
    assert.deepEqual(estimates.map(row => [row.revision, row.status]), [[2, 'REJECTED'], [1, 'APPROVED']]);
    assert.equal(estimates[1].loadSnapshot.status, 'DRAFT');
    await assert.rejects(listFreightEstimates(db, other, load.id), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    const estimateExport = await exportFreightEstimates(db, dispatcher, load.id.toUpperCase());
    assert.deepEqual(estimateExport, { schemaVersion: 1, loadId: load.id, ...estimateRegistry });
    assert.equal(estimateExport.estimates[1].totalMinor, '9007199254750471');
    assert.equal(estimateExport.estimates[1].reviewedBy, receiver.id);
    await assert.rejects(exportFreightEstimates(db, other, load.id), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await assert.rejects(exportFreightEstimates(db, { ...receiver, role: 'controller' }, load.id), { code: 'TRANSPORT_FREIGHT_ACCESS_DENIED' });
    await assert.rejects(db.query('UPDATE erp_transport_freight_estimate SET reason = $1 WHERE id = $2', ['alterada', draft.id]), { code: 'P0001' });
    await freightTest.test('reconstitui revisões e pareceres de estimativas no recorte UTC', async () => {
      const [previous, latest] = [randomUUID(), randomUUID()];
      await db.query(`INSERT INTO erp_transport_freight_estimate (id, company_id, branch_id, carrier_id, load_id, revision, currency,
        base_minor, distance_km, per_km_minor, tolls_minor, surcharge_minor, load_snapshot, created_by, created_at, reason)
        SELECT dated.id, company_id, branch_id, carrier_id, load_id, dated.revision, currency, base_minor + dated.revision,
          distance_km, per_km_minor, tolls_minor, surcharge_minor, load_snapshot, created_by, dated.registered, reason
        FROM erp_transport_freight_estimate CROSS JOIN (VALUES ($2::uuid, 3, '2099-01-01T20:00:00Z'::timestamptz),
          ($3::uuid, 4, '2099-01-01T23:59:59.999999Z'), ($4::uuid, 5, '2099-01-02T00:00:00Z')) dated(id, revision, registered)
        WHERE erp_transport_freight_estimate.id = $1`, [draft.id, previous, latest, randomUUID()]);
      await db.query(`INSERT INTO erp_transport_freight_review (estimate_id, status, reviewed_by, reviewed_at, reason) VALUES
        ($1, 'APPROVED', $3, '2099-01-01T23:59:59.999998Z', 'Parecer no corte'),
        ($2, 'REJECTED', $3, '2099-01-02T00:00:00Z', 'Parecer após corte')`, [previous, latest, receiver.id]);
      const selection = { status: 'DRAFT', asOf: '2099-01-01' };
      const historical = await listFreightEstimates(db, receiver, load.id, selection);
      assert.deepEqual(historical.estimates.map(row => [row.id, row.status, row.reviewedAt, row.reviewReason]), [[latest, 'DRAFT', null, null]]);
      assert.deepEqual(await exportFreightEstimates(db, receiver, load.id, selection), {
        schemaVersion: 1, loadId: load.id, filters: selection, ...historical,
      });
      const approvedWindow = { asOf: selection.asOf, status: 'APPROVED', reviewedFrom: '2099-01-01', reviewedTo: '2099-01-01' };
      const approvedInWindow = await listFreightEstimates(db, receiver, load.id, approvedWindow);
      assert.deepEqual(approvedInWindow.estimates.map(row => row.id), [previous]);
      assert.deepEqual(await exportFreightEstimates(db, receiver, load.id, approvedWindow), {
        schemaVersion: 1, loadId: load.id, filters: approvedWindow, ...approvedInWindow,
      });
      const laterReview = { status: 'REJECTED', reviewedFrom: '2099-01-02', reviewedTo: '2099-01-02' };
      assert.deepEqual((await listFreightEstimates(db, receiver, load.id, laterReview)).estimates.map(row => row.id), [latest]);
      assert.deepEqual((await listFreightEstimates(db, receiver, load.id, { ...laterReview, asOf: selection.asOf })).estimates, []);
      assert.deepEqual((await listFreightEstimates(db, receiver, load.id, { ...approvedWindow, status: 'DRAFT' })).estimates, []);
      await assert.rejects(listFreightEstimates(db, receiver, load.id, { reviewedFrom: '2099-01-02', reviewedTo: '2099-01-01' }),
        { code: 'INVALID_TRANSPORT_FREIGHT_REVIEW_RANGE' });
      const historicalComparison = await compareFreightEstimates(db, receiver, load.id, { fromRevision: 3, toRevision: 4, asOf: selection.asOf });
      assert.deepEqual([historicalComparison.before.status, historicalComparison.after.status, historicalComparison.variation.totalMinor],
        ['APPROVED', 'DRAFT', '1']);
      await assert.rejects(compareFreightEstimates(db, receiver, load.id, { fromRevision: 4, toRevision: 5, asOf: selection.asOf }),
        { code: 'TRANSPORT_FREIGHT_NOT_FOUND' });
      await assert.rejects(compareFreightEstimates(null, receiver, load.id, { fromRevision: 3, toRevision: 4, asOf: '2099-02-29' }),
        { code: 'INVALID_TRANSPORT_FREIGHT_CUTOFF' });
    });
    assert.equal((await getTransportRecord(db, dispatcher, a.id)).status, 'READY');
    assert.equal((await db.query('SELECT count(*)::text AS total FROM erp_ledger_entry')).rows[0].total, '0');
    assert.equal((await db.query('SELECT count(*)::text AS total FROM erp_stock_movement')).rows[0].total, '0');
  });

  await t.test('fila de cargas usa o menor prazo pendente na data local e isola filial', async () => {
    const { rows: [dates] } = await db.query(`SELECT to_char(today - 1, 'YYYY-MM-DD') AS yesterday,
      to_char(today, 'YYYY-MM-DD') AS today, to_char(today + 3, 'YYYY-MM-DD') AS next
      FROM (SELECT (statement_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date AS today) clock`);
    async function makeLoad(reference, promises, who = dispatcher) {
      const transports = await Promise.all(promises.map(async promise =>
        create(who, (await sale(who.branchId, true)).id, carrier, 'E-1', promise)));
      const { id } = await transaction(db, client => createTransportLoad(client, who, {
        reference, transportIds: transports.map(transport => transport.id), reason: 'Conferir prazo da carga',
      }));
      return { id, transports };
    }
    const [overdue, today, upcoming, without, cancelled, foreign] = await Promise.all([
      makeLoad('Prazo vencido', [dates.yesterday, dates.next]),
      makeLoad('Prazo de hoje', [dates.today, null]),
      makeLoad('Prazo futuro', [dates.next, null]),
      makeLoad('Sem prazo', [null, null]),
      makeLoad('Com prazo e cancelada', [dates.yesterday, null]),
      makeLoad('Prazo em outra filial', [dates.yesterday, null], other),
    ]);
    await transaction(db, client => actOnTransportLoad(client, dispatchShift, overdue.id, 'release', { reason: 'Liberar carga de teste' }));
    await transaction(db, client => actOnTransportLoad(client, dispatcher, cancelled.id, 'cancel', { reason: 'Retirar carga de teste' }));
    const report = await listTransportLoadDeadlines(db, receiver);
    assert.equal(report.timeZone, 'America/Sao_Paulo');
    assert.equal(report.asOf, dates.today);
    assert.equal(report.truncated, false);
    assert.deepEqual(report.loads.map(row => [row.id, row.loadStatus, row.deadlineStatus, row.dueOn, row.pendingWithoutPromise]), [
      [overdue.id, 'RELEASED', 'OVERDUE', dates.yesterday, 0],
      [today.id, 'DRAFT', 'DUE_TODAY', dates.today, 1],
      [upcoming.id, 'DRAFT', 'UPCOMING', dates.next, 1],
      [without.id, 'DRAFT', 'NO_DEADLINE', null, 2],
    ]);
    assert.deepEqual(await exportTransportLoadDeadlines(db, receiver), { schemaVersion: 1, ...report });
    const deadlineSelection = { carrierId: carrier.toUpperCase(), limit: '1' };
    const firstDeadlinePage = await listTransportLoadDeadlines(db, receiver, deadlineSelection);
    const secondDeadlinePage = await listTransportLoadDeadlines(db, receiver, { ...deadlineSelection, cursor: firstDeadlinePage.nextCursor });
    const thirdDeadlinePage = await listTransportLoadDeadlines(db, receiver, { ...deadlineSelection, cursor: secondDeadlinePage.nextCursor });
    const fourthDeadlinePage = await listTransportLoadDeadlines(db, receiver, { ...deadlineSelection, cursor: thirdDeadlinePage.nextCursor });
    assert.deepEqual([firstDeadlinePage, secondDeadlinePage, thirdDeadlinePage, fourthDeadlinePage].flatMap(page => page.loads), report.loads);
    assert.equal(firstDeadlinePage.carrierId, carrier);
    assert.equal(firstDeadlinePage.nextCursor, `${dates.yesterday}/${overdue.id}`);
    assert.equal(fourthDeadlinePage.nextCursor, null);
    assert.deepEqual(fourthDeadlinePage.summary, report.summary);
    assert.deepEqual(firstDeadlinePage.summary.find(row => row.deadlineStatus === 'NO_DEADLINE'),
      { deadlineStatus: 'NO_DEADLINE', loadCount: '1', pendingShipments: '2', pendingReady: '2', pendingDispatched: '0',
        pendingOverdue: '0', pendingWithoutPromise: '2' });
    const overdueSelection = { ...deadlineSelection, minimumOverdueShipments: '1', pendingStage: 'READY' };
    const overdueReport = await listTransportLoadDeadlines(db, receiver, overdueSelection);
    assert.equal(overdueReport.minimumOverdueShipments, 1);
    assert.deepEqual(overdueReport.loads.map(row => [row.id, row.pendingOverdue]), [[overdue.id, 1]]);
    assert.deepEqual(overdueReport.summary.map(row => [row.deadlineStatus, row.pendingOverdue]), [['OVERDUE', '1']]);
    assert.deepEqual(await exportTransportLoadDeadlines(db, receiver, overdueSelection), { schemaVersion: 1, ...overdueReport });
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { minimumOverdueShipments: 2 })).summary, []);
    assert.deepEqual((await listTransportLoadDeadlines(db, other, overdueSelection)).loads.map(row => row.id), [foreign.id]);
    await assert.rejects(listTransportLoadDeadlines(null, receiver, { minimumOverdueShipments: '31' }),
      { code: 'INVALID_TRANSPORT_LOAD_OVERDUE_MINIMUM' });
    assert.deepEqual(await exportTransportLoadDeadlines(db, receiver, { ...deadlineSelection, cursor: thirdDeadlinePage.nextCursor }),
      { schemaVersion: 1, ...fourthDeadlinePage });
    const coverageSelection = { ...deadlineSelection, pendingStage: 'READY', promiseCoverage: 'PARTIAL' };
    const partialPage = await listTransportLoadDeadlines(db, receiver, coverageSelection);
    const continuation = { ...coverageSelection, cursor: partialPage.nextCursor };
    const partialNext = await exportTransportLoadDeadlines(db, receiver, continuation);
    assert.equal(partialPage.promiseCoverage, 'PARTIAL');
    assert.deepEqual(partialPage.loads.map(row => row.id), [today.id]);
    assert.deepEqual(partialNext.loads.map(row => row.id), [upcoming.id]);
    assert.deepEqual(partialNext, { schemaVersion: 1, ...await listTransportLoadDeadlines(db, receiver, continuation) });
    assert.deepEqual(partialNext.summary, partialPage.summary);
    assert.deepEqual(partialPage.summary.map(row => [row.deadlineStatus, row.loadCount]), [['DUE_TODAY', '1'], ['UPCOMING', '1']]);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { promiseCoverage: 'PARTIAL', days: 1 })).loads.map(row => row.id), [today.id]);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { promiseCoverage: 'COMPLETE' })).loads.map(row => row.id), [overdue.id]);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { promiseCoverage: 'MISSING' })).loads.map(row => row.id), [without.id]);
    await assert.rejects(listTransportLoadDeadlines(null, receiver, { promiseCoverage: 'ALL' }),
      { code: 'INVALID_TRANSPORT_LOAD_PROMISE_COVERAGE' });
    const terminal = await listTransportLoadDeadlines(db, receiver, { ...deadlineSelection, cursor: `none/${without.id}` });
    assert.deepEqual(terminal.loads, []);
    assert.deepEqual(terminal.summary, report.summary);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { carrierId: randomUUID() })).summary, []);
    await assert.rejects(listTransportLoadDeadlines(null, receiver, { cursor: `2026-02-30/${today.id}` }),
      { code: 'INVALID_TRANSPORT_LOAD_DEADLINE_CURSOR' });
    await assert.rejects(listTransportLoadDeadlines(null, receiver, { limit: '101' }), { code: 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER' });
    await assert.rejects(listTransportLoadDeadlines(null, receiver, { pendingStage: 'DELIVERED' }),
      { code: 'INVALID_TRANSPORT_LOAD_PENDING_STAGE' });
    const exportFilters = { days: '1', status: 'NO_DEADLINE' };
    assert.deepEqual(await exportTransportLoadDeadlines(db, receiver, exportFilters),
      { schemaVersion: 1, ...await listTransportLoadDeadlines(db, receiver, exportFilters) });
    assert.deepEqual((await exportTransportLoadDeadlines(db, other)).loads.map(row => row.id), [foreign.id]);
    assert.deepEqual((await exportTransportLoadDeadlines(db, external)).loads, []);
    await assert.rejects(exportTransportLoadDeadlines(db, actor('warehouse')), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });
    await assert.rejects(exportTransportLoadDeadlines(db, receiver, { status: 'UNKNOWN' }),
      { code: 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER' });
    assert.deepEqual((await listTransportLoadDeadlines(db, other)).loads.map(row => row.id), [foreign.id]);
    assert.deepEqual((await listTransportLoadDeadlines(db, external)).loads, []);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { days: '1', status: 'UPCOMING' })).loads, []);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, { status: 'NO_DEADLINE' })).loads.map(row => row.id), [without.id]);
    await assert.rejects(listTransportLoadDeadlines(db, actor('warehouse')), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });
    await assert.rejects(listTransportLoadDeadlines(db, receiver, { days: '181' }), { code: 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER' });
    await assert.rejects(listTransportLoadDeadlines(db, receiver, { status: 'UNKNOWN' }), { code: 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER' });
    const evidence = id => getTransportLoadDeadlineEvidence(db, receiver, id);
    const initial = await evidence(overdue.id);
    assert.equal(initial.loadStatus, 'RELEASED');
    assert.equal(initial.asOf, dates.today);
    assert.equal(initial.timeZone, report.timeZone);
    assert.deepEqual(initial.shipments.map(row => [row.transportId, row.status, row.promisedDeliveryOn, row.deadlineStatus]),
      [[overdue.transports[0].id, 'READY', dates.yesterday, 'OVERDUE'], [overdue.transports[1].id, 'READY', dates.next, 'UPCOMING']]);
    assert.equal(Object.hasOwn(initial.shipments[0], 'promiseVarianceDays'), false);
    assert.equal(Object.hasOwn(initial.shipments[0], 'transitMinutes'), false);
    const initialTiming = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id, { timing: '1', limit: '1' });
    assert.equal(initialTiming.filters.timing, '1');
    assert.equal(initialTiming.nextAfterPosition, 1);
    assert.equal(initialTiming.shipments[0].promiseVarianceDays, 1);
    assert.equal(initialTiming.shipments[0].transitMinutes, null);
    const upcomingTiming = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { timing: '1', afterPosition: String(initialTiming.nextAfterPosition) });
    assert.deepEqual(upcomingTiming.shipments.map(row => [row.promiseVarianceDays, row.transitMinutes]), [[-3, null]]);
    const noPromiseTiming = await getTransportLoadDeadlineEvidence(db, receiver, today.id,
      { timing: '1', deadlineStatus: 'NO_DEADLINE' });
    assert.deepEqual(noPromiseTiming.shipments.map(row => [row.promiseVarianceDays, row.transitMinutes]), [[null, null]]);
    const firstShipmentPage = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id, { limit: '1' });
    const secondShipmentPage = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { limit: '1', afterPosition: String(firstShipmentPage.nextAfterPosition) });
    assert.deepEqual([...firstShipmentPage.shipments, ...secondShipmentPage.shipments], initial.shipments);
    assert.equal(firstShipmentPage.nextAfterPosition, 1);
    assert.equal(secondShipmentPage.nextAfterPosition, null);
    assert.equal(secondShipmentPage.filteredCount, 2);
    const overdueEvidence = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { deadlineStatus: 'OVERDUE', afterPosition: '1' });
    assert.deepEqual(overdueEvidence.shipments, []);
    assert.equal(overdueEvidence.filteredCount, 1);
    assert.deepEqual(overdueEvidence.summary, [
      { deadlineStatus: 'OVERDUE', shipmentCount: 1 }, { deadlineStatus: 'UPCOMING', shipmentCount: 1 },
    ]);
    const referenceSelection = { shipmentStatus: 'READY', shipmentId: ' E-1 ', limit: '1' };
    const referencePage = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id, referenceSelection);
    assert.deepEqual(referencePage.filters, { deadlineStatus: 'ALL', afterPosition: null, limit: 1, shipmentStatus: 'READY', shipmentId: 'E-1' });
    assert.equal(referencePage.filteredCount, 2);
    assert.equal(referencePage.nextAfterPosition, 1);
    assert.deepEqual(referencePage.summary, initial.summary);
    const referenceNextPage = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { ...referenceSelection, afterPosition: String(referencePage.nextAfterPosition) });
    assert.deepEqual(referenceNextPage.shipments, [initial.shipments[1]]);
    assert.equal(referenceNextPage.filteredCount, 2);
    for (const shipmentId of ['E-', 'e-1']) {
      assert.equal((await getTransportLoadDeadlineEvidence(db, receiver, overdue.id, { shipmentId })).filteredCount, 0);
    }
    await assert.rejects(getTransportLoadDeadlineEvidence(null, receiver, overdue.id, { shipmentStatus: 'CANCELLED' }),
      { code: 'INVALID_TRANSPORT_SHIPMENT_STATUS' });
    for (const shipmentId of [' ', 'x'.repeat(121), 'E-1\0', 1]) {
      await assert.rejects(getTransportLoadDeadlineEvidence(null, receiver, overdue.id, { shipmentId }),
        { code: 'INVALID_TRANSPORT_SHIPMENT_REFERENCE' });
    }
    for (const invalid of [{ deadlineStatus: 'MISSING' }, { afterPosition: '31' }, { limit: '0' }]) {
      await assert.rejects(getTransportLoadDeadlineEvidence(null, receiver, overdue.id, invalid),
        { code: 'INVALID_TRANSPORT_SHIPMENT_DEADLINE_FILTER' });
    }
    await assert.rejects(getTransportLoadDeadlineEvidence(null, receiver, overdue.id, { timing: 'yes' }),
      { code: 'INVALID_TRANSPORT_SHIPMENT_DEADLINE_TIMING' });
    assert.deepEqual((await evidence(today.id)).shipments.map(row => row.deadlineStatus), ['DUE_TODAY', 'NO_DEADLINE']);
    assert.deepEqual((await evidence(cancelled.id)).shipments, []);
    await assert.rejects(evidence(foreign.id), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await assert.rejects(evidence('invalid'), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await assert.rejects(getTransportLoadDeadlineEvidence(db, external, overdue.id), { code: 'TRANSPORT_LOAD_NOT_FOUND' });
    await assert.rejects(getTransportLoadDeadlineEvidence(db, actor('warehouse'), overdue.id), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });

    async function deliver(transport) {
      await transaction(db, client => actOnTransportRecord(client, dispatchShift, transport.id, 'dispatch', { reason: 'Despachar no teste' }));
      await transaction(db, client => actOnTransportRecord(client, receiver, transport.id, 'deliver', { reason: 'Confirmar entrega no teste' }));
    }
    await transaction(db, client => actOnTransportRecord(client, dispatchShift, overdue.transports[0].id, 'dispatch',
      { reason: 'Despachar o primeiro embarque e manter o segundo pendente' }));
    const dispatchedTiming = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { timing: '1', deadlineStatus: 'OVERDUE' });
    assert.ok(Number.isInteger(dispatchedTiming.shipments[0].transitMinutes));
    assert.ok(dispatchedTiming.shipments[0].transitMinutes >= 0);
    const dispatchedShipment = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { shipmentStatus: 'DISPATCHED', shipmentId: 'E-1', deadlineStatus: 'OVERDUE' });
    assert.deepEqual(dispatchedShipment.shipments.map(row => row.transportId), [overdue.transports[0].id]);
    assert.equal(dispatchedShipment.filteredCount, 1);
    assert.deepEqual(dispatchedShipment.summary, initial.summary);
    assert.equal((await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { shipmentStatus: 'DISPATCHED', deadlineStatus: 'UPCOMING' })).filteredCount, 0);
    const inTransitFilters = { pendingStage: 'DISPATCHED', status: 'OVERDUE', limit: 1 };
    const inTransit = await listTransportLoadDeadlines(db, receiver, inTransitFilters);
    assert.equal(inTransit.pendingStage, 'DISPATCHED');
    assert.deepEqual(inTransit.loads.map(row => [row.id, row.pendingReady, row.pendingDispatched]), [[overdue.id, 1, 1]]);
    assert.deepEqual(inTransit.summary, [{ deadlineStatus: 'OVERDUE', loadCount: '1', pendingShipments: '2', pendingReady: '1',
      pendingDispatched: '1', pendingOverdue: '1', pendingWithoutPromise: '0' }]);
    assert.deepEqual(await exportTransportLoadDeadlines(db, receiver, inTransitFilters), { schemaVersion: 1, ...inTransit });
    const ready = await listTransportLoadDeadlines(db, receiver, { pendingStage: 'READY', limit: 1 });
    assert.equal(ready.loads[0].id, overdue.id);
    assert.equal(ready.truncated, true);
    const nextReady = await listTransportLoadDeadlines(db, receiver, { pendingStage: 'READY', limit: 1, cursor: ready.nextCursor });
    assert.deepEqual(nextReady.summary, ready.summary);
    assert.equal(nextReady.loads[0].id, today.id);
    assert.deepEqual((await listTransportLoadDeadlines(db, other, inTransitFilters)).loads, []);
    await transaction(db, client => actOnTransportRecord(client, receiver, overdue.transports[0].id, 'deliver',
      { reason: 'Confirmar entrega no teste' }));
    const partiallyDelivered = (await listTransportLoadDeadlines(db, receiver)).loads.find(row => row.id === overdue.id);
    assert.equal(partiallyDelivered.pendingShipments, 1);
    assert.equal(partiallyDelivered.pendingOverdue, 0);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, overdueSelection)).loads, []);
    assert.deepEqual((await listTransportLoadDeadlines(db, receiver, inTransitFilters)).loads, []);
    assert.equal(partiallyDelivered.dueOn, dates.next);
    const afterFirst = (await evidence(overdue.id)).shipments;
    assert.equal(afterFirst[0].deadlineStatus, 'LATE_DELIVERED');
    const lateShipment = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id, { deadlineStatus: 'LATE_DELIVERED' });
    assert.deepEqual(lateShipment.shipments, [afterFirst[0]]);
    assert.equal(afterFirst[0].dispatchedOn, dates.today);
    assert.equal(afterFirst[0].deliveredOn, dates.today);
    assert.ok(afterFirst[0].dispatchedAt);
    assert.ok(afterFirst[0].deliveredAt);
    assert.equal(afterFirst[1].deadlineStatus, 'UPCOMING');
    await db.query("UPDATE erp_transport_record SET dispatched_at = delivered_at - interval '95 minutes 30 seconds' WHERE id = $1",
      [overdue.transports[0].id]);
    const deliveredTiming = await getTransportLoadDeadlineEvidence(db, receiver, overdue.id,
      { timing: '1', deadlineStatus: 'LATE_DELIVERED' });
    assert.deepEqual(deliveredTiming.shipments.map(row => [row.promiseVarianceDays, row.transitMinutes]), [[1, 95]]);
    await deliver(overdue.transports[1]);
    assert.equal((await listTransportLoadDeadlines(db, receiver)).loads.some(row => row.id === overdue.id), false);
    assert.deepEqual((await evidence(overdue.id)).shipments.map(row => row.deadlineStatus), ['LATE_DELIVERED', 'ON_TIME_DELIVERED']);
    await transaction(db, client => actOnTransportLoad(client, dispatchShift, today.id, 'release', { reason: 'Conferir entrega no prazo limite' }));
    await deliver(today.transports[0]);
    assert.equal((await evidence(today.id)).shipments[0].deadlineStatus, 'ON_TIME_DELIVERED');
  });

  await t.test('desempenho usa a data local de despacho e prazo registrado, com corte histórico e isolamento', async () => {
    async function seed(branch, promisedOn, deliveredAt) {
      const source = await sale(branch, true);
      await db.query(`INSERT INTO erp_transport_record (id, company_id, branch_id, sale_id, shipment_id,
        shipped_at, carrier_id, carrier_name, carrier_version, status, created_by, dispatched_by, dispatched_at,
        delivered_by, delivered_at, promised_delivery_on)
        VALUES ($1, 'co', $2, $3, 'E-1', '2026-01-06T02:00:00Z', $4, 'Cargas 100% Piloto', 1,
          $5, 'dispatcher', 'dispatcher', '2026-01-06T02:30:00Z', $6, $7, $8)`,
      [randomUUID(), branch, source.id, carrier, deliveredAt ? 'DELIVERED' : 'DISPATCHED',
        deliveredAt ? 'receiver' : null, deliveredAt, promisedOn]);
    }
    await seed('main', '2026-01-06', '2026-01-06T05:30:00Z');
    await seed('main', '2026-01-05', '2026-01-06T05:30:00Z');
    await seed('main', null, '2026-01-06T03:30:00Z');
    await seed('main', '2026-01-05', null);
    await seed('main', '2026-01-08', '2026-01-07T12:30:00Z');
    await seed('other', '2026-01-05', null);
    const range = { from: '2026-01-05', to: '2026-01-06' };
    const report = await getCarrierPerformance(db, receiver, range);
    assert.deepEqual(report, {
      ...range, timeZone: 'America/Sao_Paulo', truncated: false,
      carriers: [{ carrierId: carrier, carrierName: 'Cargas 100% Piloto', dispatched: '5', delivered: '3',
        inProgress: '2', withPromise: '4', withoutPromise: '1', onTimeDelivered: '1', lateDelivered: '1',
        pendingLate: '1', pendingWithinPromise: '1', totalTransitMicroseconds: '25200000000' }],
    });
    const exported = await exportCarrierPerformance(db, receiver, range);
    assert.deepEqual(JSON.parse(JSON.stringify(exported)), { schemaVersion: 1, ...report });
    const detail = await getCarrierPerformanceDispatches(db, receiver, carrier, range);
    assert.equal(detail.carrierId, carrier);
    assert.equal(detail.timeZone, report.timeZone);
    assert.equal(detail.nextCursor, null);
    assert.equal(detail.filteredCount, '5');
    assert.deepEqual(detail.statusCounts, { NO_PROMISE: '1', ON_TIME_DELIVERED: '1', LATE_DELIVERED: '1',
      PENDING_WITHIN_PROMISE: '1', PENDING_LATE: '1' });
    assert.deepEqual(detail.dispatches.map(row => row.status).sort(),
      ['LATE_DELIVERED', 'NO_PROMISE', 'ON_TIME_DELIVERED', 'PENDING_LATE', 'PENDING_WITHIN_PROMISE']);
    assert.deepEqual(detail.dispatches.filter(row => row.deliveredAt === null).map(row => row.status).sort(),
      ['PENDING_LATE', 'PENDING_WITHIN_PROMISE']);
    assert.deepEqual(Object.fromEntries(detail.dispatches.map(row => [row.status, row.daysFromPromise])), {
      NO_PROMISE: null, ON_TIME_DELIVERED: 0, LATE_DELIVERED: 1, PENDING_WITHIN_PROMISE: -2, PENDING_LATE: 1,
    });
    const pendingDispatch = detail.dispatches.find(row => row.status === 'PENDING_LATE');
    await db.query(`INSERT INTO erp_transport_event
      (transport_record_id, action, previous_status, next_status, occurrence_type, actor_id, reason, occurred_at)
      VALUES ($1, 'occurrence', 'DISPATCHED', 'DISPATCHED', 'DELAY', 'receiver', 'Relato interno', '2026-01-06T08:00:00Z'),
        ($1, 'occurrence', 'DISPATCHED', 'DISPATCHED', 'DAMAGE', 'receiver', 'Relato interno', '2026-01-07T02:59:59.999999Z'),
        ($1, 'occurrence', 'DISPATCHED', 'DISPATCHED', 'OTHER', 'receiver', 'Relato interno', '2026-01-07T03:00:00Z')`,
    [pendingDispatch.transportId]);
    const withEvents = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, occurrenceType: 'DELAY' });
    assert.equal(withEvents.occurrenceDetail, '1');
    assert.equal(withEvents.filteredCount, '1');
    assert.deepEqual(withEvents.statusCounts, detail.statusCounts);
    assert.equal(withEvents.dispatches[0].transportId, pendingDispatch.transportId);
    assert.equal(withEvents.dispatches[0].occurrenceCount, '2');
    assert.equal(withEvents.dispatches[0].latestOccurrence.type, 'DAMAGE');
    assert.equal(new Date(withEvents.dispatches[0].latestOccurrence.occurredAt).toISOString(), '2026-01-07T02:59:59.999Z');
    assert.doesNotMatch(JSON.stringify(withEvents), /Relato interno|actorId|reason/);
    const withoutEvents = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, occurrenceType: 'NONE' });
    assert.equal(withoutEvents.filteredCount, '4');
    assert.ok(withoutEvents.dispatches.every(row => row.occurrenceCount === '0' && row.latestOccurrence === null));
    assert.equal((await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, occurrenceType: 'OTHER' })).filteredCount, '0');
    const occurrenceDay = { ...range, occurrenceFrom: '2026-01-07', occurrenceTo: '2026-01-07' };
    const datedEvents = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...occurrenceDay, occurrenceType: 'DAMAGE' });
    assert.equal(datedEvents.occurrenceFrom, occurrenceDay.occurrenceFrom);
    assert.equal(datedEvents.occurrenceTo, occurrenceDay.occurrenceTo);
    assert.deepEqual(datedEvents.dispatches, withEvents.dispatches);
    assert.deepEqual(datedEvents.statusCounts, detail.statusCounts);
    assert.equal(datedEvents.filteredCount, '1');
    assert.deepEqual((await getCarrierPerformanceDispatches(db, receiver, carrier, occurrenceDay)).dispatches, datedEvents.dispatches);
    for (const occurrenceType of ['DELAY', 'OTHER']) {
      assert.equal((await getCarrierPerformanceDispatches(db, receiver, carrier, { ...occurrenceDay, occurrenceType })).filteredCount, '0');
    }
    const noEventsOnEarlierDay = await getCarrierPerformanceDispatches(db, receiver, carrier,
      { ...range, occurrenceType: 'NONE', occurrenceTo: '2026-01-05' });
    assert.equal(noEventsOnEarlierDay.filteredCount, '5');
    await assert.rejects(getCarrierPerformanceDispatches(null, receiver, carrier, { ...occurrenceDay, occurrenceTo: '2026-01-06' }),
      { code: 'INVALID_CARRIER_PERFORMANCE_OCCURRENCE_RANGE' });
    assert.equal((await getCarrierPerformanceDispatches(db, external, carrier, { ...range, occurrenceDetail: '1' })).filteredCount, '0');
    await assert.rejects(getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, occurrenceDetail: '0' }),
      { code: 'INVALID_CARRIER_PERFORMANCE_OCCURRENCE_FILTER' });
    const late = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, status: 'LATE_DELIVERED' });
    assert.deepEqual(late.dispatches, detail.dispatches.filter(row => row.status === 'LATE_DELIVERED'));
    assert.equal(late.filteredCount, '1');
    assert.deepEqual(late.statusCounts, detail.statusCounts);
    const delayRange = { ...range, minDaysFromPromise: '1', maxDaysFromPromise: '1' };
    const delayed = await getCarrierPerformanceDispatches(db, receiver, carrier, delayRange);
    assert.deepEqual(delayed.dispatches, detail.dispatches.filter(row => row.daysFromPromise === 1));
    assert.equal(delayed.filteredCount, '2');
    assert.equal(delayed.minDaysFromPromise, 1);
    assert.equal(delayed.maxDaysFromPromise, 1);
    assert.deepEqual(delayed.statusCounts, detail.statusCounts);
    const afterDelay = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...delayRange, cursor: delayed.dispatches[0].transportId });
    assert.deepEqual(afterDelay.dispatches, delayed.dispatches.slice(1));
    assert.equal(afterDelay.filteredCount, '2');
    const early = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, maxDaysFromPromise: '-1' });
    assert.deepEqual(early.dispatches, detail.dispatches.filter(row => row.status === 'PENDING_WITHIN_PROMISE'));
    assert.equal((await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range,
      minDaysFromPromise: '0', status: 'NO_PROMISE' })).filteredCount, '0');
    await assert.rejects(getCarrierPerformanceDispatches(db, receiver, carrier, { ...delayRange, maxDaysFromPromise: '-1' }),
      { code: 'INVALID_CARRIER_PERFORMANCE_DAYS_RANGE' });
    await assert.rejects(getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, minDaysFromPromise: '1\n' }),
      { code: 'INVALID_CARRIER_PERFORMANCE_DAYS_RANGE' });
    const afterFirst = await getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, cursor: detail.dispatches[0].transportId });
    assert.deepEqual(afterFirst.dispatches, detail.dispatches.slice(1));
    assert.equal(afterFirst.filteredCount, '5');
    assert.deepEqual(afterFirst.statusCounts, detail.statusCounts);
    const outsideScope = await getCarrierPerformanceDispatches(db, external, carrier, range);
    assert.deepEqual(outsideScope.dispatches, []);
    assert.equal(outsideScope.filteredCount, '0');
    assert.ok(Object.values(outsideScope.statusCounts).every(count => count === '0'));
    await assert.rejects(getCarrierPerformanceDispatches(db, actor('warehouse'), carrier, range), { code: 'TRANSPORT_ACCESS_DENIED' });
    await assert.rejects(getCarrierPerformanceDispatches(db, receiver, carrier, { ...range, cursor: 'x' }),
      { code: 'INVALID_CARRIER_PERFORMANCE_DISPATCH_FILTER' });
    const withoutDates = await exportCarrierPerformance(db, receiver, {});
    assert.deepEqual(withoutDates, await exportCarrierPerformance(db, receiver, { from: withoutDates.from, to: withoutDates.to }));
    assert.deepEqual((await exportCarrierPerformance(db, external, range)).carriers, []);
    assert.equal((await exportCarrierPerformance(db, other, range)).carriers[0].dispatched, '1');
    await assert.rejects(exportCarrierPerformance(db, actor('warehouse'), range), { code: 'TRANSPORT_ACCESS_DENIED' });
    await assert.rejects(exportCarrierPerformance(db, dispatcher, { from: '2026-02-30' }), { code: 'INVALID_TRANSPORT_PERFORMANCE_PERIOD' });
    assert.deepEqual((await getCarrierPerformance(db, external, range)).carriers, []);
    assert.equal((await getCarrierPerformance(db, other, range)).carriers[0].dispatched, '1');
    assert.deepEqual((await getCarrierPerformance(db, dispatcher, { from: '2026-01-06', to: '2026-01-06' })).carriers, []);
    await db.query(`INSERT INTO erp_accounting_policy (company_id, time_zone) VALUES ('co', 'America/Sao_Paulo');
      UPDATE erp_branch SET jurisdiction = 'PT-11' WHERE company_id = 'co' AND id = 'other'`);
    const portugal = await getCarrierPerformance(db, other, { from: '2026-01-06', to: '2026-01-06' });
    assert.equal(portugal.timeZone, 'Europe/Lisbon');
    assert.equal(portugal.carriers[0].dispatched, '1');
    const timing = await getCarrierPerformance(db, receiver, { ...range, deliveryTiming: '1' });
    assert.deepEqual(timing, { ...report, deliveryTiming: '1', carriers: [{ ...report.carriers[0],
      promiseTiming: { earlyDelivered: '0', onPromiseDayDelivered: '1', maximumLateDays: 1, totalLateDays: '1' } }] });
    assert.deepEqual(await exportCarrierPerformance(db, receiver, { ...range, deliveryTiming: '1' }), { schemaVersion: 1, ...timing });
    await seed('main', '2026-01-05', '2026-01-08T03:00:00Z');
    const laterTiming = await getCarrierPerformance(db, receiver, { ...range, to: '2026-01-08', deliveryTiming: '1' });
    assert.deepEqual(laterTiming.carriers[0].promiseTiming,
      { earlyDelivered: '1', onPromiseDayDelivered: '1', maximumLateDays: 3, totalLateDays: '4' });
    assert.deepEqual((await getCarrierPerformance(db, other, { ...range, deliveryTiming: '1' })).carriers[0].promiseTiming,
      { earlyDelivered: '0', onPromiseDayDelivered: '0', maximumLateDays: null, totalLateDays: '0' });
    await assert.rejects(getCarrierPerformance(db, dispatcher, { deliveryTiming: '0' }),
      { code: 'INVALID_CARRIER_PERFORMANCE_TIMING' });
    assert.equal((await listTransportLoadDeadlines(db, other)).timeZone, 'Europe/Lisbon');
    await assert.rejects(getCarrierPerformance(db, actor('warehouse'), range), { code: 'TRANSPORT_ACCESS_DENIED' });
    await assert.rejects(getCarrierPerformance(db, dispatcher, { from: '2024-01-01', to: '2026-01-06' }),
      { code: 'INVALID_TRANSPORT_PERFORMANCE_PERIOD' });
  });

  await t.test('filtra a situação antes do limite e preserva o escopo', async () => {
    await db.query(`INSERT INTO erp_transport_record (id, company_id, branch_id, sale_id, shipment_id,
      shipped_at, carrier_id, carrier_name, carrier_version, status, created_by, updated_at, promised_delivery_on)
      SELECT gen_random_uuid(), 'co', 'main', $1, 'PÁGINA-' || number, clock_timestamp(),
        $2, 'Cargas 100% Piloto', 1, 'READY', 'desk', clock_timestamp() + interval '1 hour',
        CASE WHEN number <= 3 THEN date '2026-12-20' + number END
      FROM generate_series(1, 100) AS number`, [first.id, carrier]);

    const all = await listTransportRecords(db, receiver);
    assert.equal(all.length, 100);
    assert.ok(all.every(row => row.status === 'READY'));
    const deliveries = await listTransportRecords(db, receiver, { status: 'DELIVERED' });
    assert.ok(deliveries.some(row => row.id === delivered.id));
    assert.ok(deliveries.every(row => row.status === 'DELIVERED' && row.branchId === 'main'));
    assert.deepEqual(await exportTransportRecordRegistry(db, receiver, { status: 'DELIVERED' }),
      { schemaVersion: 1, filters: { status: 'DELIVERED' }, records: deliveries, truncated: false });
    assert.deepEqual(await exportTransportRecordRegistry(db, receiver),
      { schemaVersion: 1, filters: { status: null }, records: all, truncated: true });
    const registryScope = { status: 'READY', carrierId: carrier.toUpperCase(), saleId: first.id, limit: '1' };
    const firstPage = await listTransportRecordPage(db, receiver, registryScope);
    assert.ok(BigInt(firstPage.total) >= 100n);
    assert.equal(firstPage.nextCursor, firstPage.records[0].id);
    const secondScope = { ...registryScope, cursor: firstPage.nextCursor };
    const secondPage = await listTransportRecordPage(db, receiver, secondScope);
    assert.equal(secondPage.total, firstPage.total);
    assert.equal(secondPage.records.length, 1);
    assert.notEqual(secondPage.records[0].id, firstPage.records[0].id);
    assert.equal(secondPage.records[0].carrierId, carrier);
    assert.equal(secondPage.records[0].saleId, first.id);
    assert.deepEqual(await exportTransportRecordRegistry(db, receiver, secondScope), {
      schemaVersion: 1, filters: { ...secondScope, carrierId: carrier, limit: 1 }, ...secondPage,
    });
    const promises = { ...registryScope, promisedFrom: '2026-12-21', promisedTo: '2026-12-22', promiseStatus: 'WITH_PROMISE' };
    const promiseFirstPage = await listTransportRecordPage(db, receiver, promises);
    const promiseSecondScope = { ...promises, cursor: promiseFirstPage.nextCursor };
    const promiseSecondPage = await listTransportRecordPage(db, receiver, promiseSecondScope);
    assert.equal(promiseFirstPage.total, '2');
    assert.equal(promiseSecondPage.total, '2');
    assert.equal(promiseSecondPage.nextCursor, null);
    assert.deepEqual([...promiseFirstPage.records, ...promiseSecondPage.records].map(row => row.promisedDeliveryOn).sort(),
      ['2026-12-21', '2026-12-22']);
    assert.deepEqual(await exportTransportRecordRegistry(db, receiver, promiseSecondScope), {
      schemaVersion: 1, filters: { ...promiseSecondScope, carrierId: carrier, limit: 1 }, ...promiseSecondPage,
    });
    const withoutPromise = await listTransportRecordPage(db, receiver, { ...registryScope, promiseStatus: 'NO_PROMISE' });
    assert.equal(BigInt(withoutPromise.total), BigInt(firstPage.total) - 3n);
    assert.equal(withoutPromise.records[0].promisedDeliveryOn, null);
    assert.equal((await listTransportRecordPage(db, other, promises)).total, '0');
    for (const invalid of [
      { promisedFrom: '2026-02-30' }, { promisedFrom: '2026-12-22', promisedTo: '2026-12-21' },
      { promisedTo: '2026-12-22', promiseStatus: 'NO_PROMISE' },
    ]) {
      await assert.rejects(listTransportRecordPage(null, receiver, invalid), { code: 'INVALID_TRANSPORT_PROMISE_RANGE' });
    }
    await assert.rejects(listTransportRecordPage(null, receiver, { promiseStatus: 'PENDING' }),
      { code: 'INVALID_TRANSPORT_PROMISE_STATUS' });
    await assert.rejects(listTransportRecordPage(db, other, secondScope), { code: 'INVALID_TRANSPORT_RECORD_CURSOR' });
    await assert.rejects(listTransportRecordPage(null, receiver, { limit: '101' }), { code: 'INVALID_TRANSPORT_RECORD_LIMIT' });
    for (const outside of [other, external]) {
      assert.deepEqual(await exportTransportRecordRegistry(db, outside, { status: 'DELIVERED' }),
        { schemaVersion: 1, filters: { status: 'DELIVERED' }, records: [], truncated: false });
    }
    await assert.rejects(exportTransportRecordRegistry(db, receiver, { status: 'PENDING' }), { code: 'INVALID_TRANSPORT_RECORD_STATUS' });
    await assert.rejects(exportTransportRecordRegistry(db, actor('warehouse')), { code: 'TRANSPORT_ACCESS_DENIED' });
    assert.deepEqual(await listTransportRecords(db, other, { status: 'DELIVERED' }), []);
    assert.deepEqual(await listTransportRecords(db, external, { status: 'DELIVERED' }), []);
    await assert.rejects(listTransportRecords(db, receiver, { status: 'PENDING' }), { code: 'INVALID_TRANSPORT_RECORD_STATUS' });
    await assert.rejects(listTransportRecords(db, actor('warehouse'), { status: 'READY' }), { code: 'TRANSPORT_ACCESS_DENIED' });
  });

  await t.test('filtra a situação das cargas antes do limite da filial', async () => {
    const cancelled = await listTransportLoads(db, receiver, { status: 'CANCELLED' });
    assert.ok(cancelled.loads.length > 0);
    assert.ok(cancelled.loads.every(load => load.status === 'CANCELLED'));
    await db.query(`INSERT INTO erp_transport_load (id, company_id, branch_id, carrier_id, carrier_name, reference, status,
        created_by, created_at)
      SELECT gen_random_uuid(), 'co', 'main', $1, 'Cargas 100% Piloto', 'RECORTE-' || number, 'DRAFT',
        $2, clock_timestamp() + interval '1 hour'
      FROM generate_series(1, 101) AS number`, [carrier, dispatcher.id]);

    const all = await listTransportLoads(db, receiver);
    assert.equal(all.loads.length, 100);
    assert.equal(all.truncated, true);
    assert.ok(all.loads.every(load => load.status === 'DRAFT'));
    const target = cancelled.loads.find(load => load.shipments.length > 1);
    const shipmentId = target.shipments[0].shipmentId;
    const terms = { status: 'CANCELLED', search: target.reference.toLowerCase(), shipmentId };
    const found = await listTransportLoads(db, receiver, { ...terms, search: ` ${terms.search} ` });
    assert.deepEqual(found, { loads: [target], truncated: false });
    assert.deepEqual(await exportTransportLoadRegistry(db, receiver, terms), { schemaVersion: 1, filters: terms, ...found });
    assert.deepEqual(await listTransportLoads(db, other, terms), { loads: [], truncated: false });
    assert.deepEqual(await listTransportLoads(db, receiver, { ...terms, shipmentId: `${shipmentId}-OUTRO` }), { loads: [], truncated: false });
    assert.deepEqual(await listTransportLoads(db, receiver, { search: '% piloto' }), all);
    await assert.rejects(listTransportLoads(db, receiver, { shipmentId: ' ' }), { code: 'INVALID_TRANSPORT_LOAD_INPUT' });
    assert.deepEqual(await listTransportLoads(db, receiver, { status: 'CANCELLED' }), cancelled);
    assert.deepEqual(await listTransportLoads(db, other, { status: 'CANCELLED' }), { loads: [], truncated: false });
    assert.deepEqual(await listTransportLoads(db, external, { status: 'CANCELLED' }), { loads: [], truncated: false });
    await assert.rejects(listTransportLoads(db, receiver, { status: 'READY' }), { code: 'INVALID_TRANSPORT_LOAD_STATUS' });
    await assert.rejects(listTransportLoads(db, actor('warehouse'), { status: 'DRAFT' }), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });
    assert.deepEqual(await exportTransportLoadRegistry(db, receiver), { schemaVersion: 1, filters: { status: null }, ...all });
    assert.deepEqual(await exportTransportLoadRegistry(db, receiver, { status: 'CANCELLED' }), {
      schemaVersion: 1, filters: { status: 'CANCELLED' }, ...cancelled,
    });
    assert.deepEqual(await exportTransportLoadRegistry(db, other, { status: 'CANCELLED' }), {
      schemaVersion: 1, filters: { status: 'CANCELLED' }, loads: [], truncated: false,
    });
    await assert.rejects(exportTransportLoadRegistry(db, receiver, { status: 'READY' }), { code: 'INVALID_TRANSPORT_LOAD_STATUS' });
    await assert.rejects(exportTransportLoadRegistry(db, actor('warehouse')), { code: 'TRANSPORT_LOAD_ACCESS_DENIED' });
  });

  await t.test('reconstitui o transporte e a paginação antes da meia-noite UTC', async () => {
    const [historical, ready, future] = Array.from({ length: 3 }, () => randomUUID());
    await db.query(`INSERT INTO erp_transport_record (id, company_id, branch_id, sale_id, shipment_id, shipped_at,
      carrier_id, carrier_name, carrier_version, status, created_by, created_at, updated_at, dispatched_by, dispatched_at,
      delivered_by, delivered_at, promised_delivery_on)
      VALUES ($1, 'co', 'main', $4, 'HIST-ENTREGA', '2000-01-01Z', $5, 'Cargas Piloto', 1, 'DELIVERED', 'desk',
        '2000-01-01T06:00:00Z', '2000-01-02T00:00:00Z', 'desk', '2000-01-01T12:00:00Z', 'receiver', '2000-01-02T00:00:00Z', '2000-01-04'),
      ($2, 'co', 'main', $4, 'HIST-PRONTO', '2000-01-01Z', $5, 'Cargas Piloto', 1, 'READY', 'desk',
        '2000-01-01T20:00:00Z', '2000-01-01T20:00:00Z', NULL, NULL, NULL, NULL, NULL),
      ($3, 'co', 'main', $4, 'HIST-DEPOIS', '2000-01-01Z', $5, 'Cargas Piloto', 1, 'READY', 'desk',
        '2000-01-02T00:00:00Z', '2000-01-02T00:00:00Z', NULL, NULL, NULL, NULL, NULL)`, [historical, ready, future, first.id, carrier]);
    await db.query(`INSERT INTO erp_transport_event (transport_record_id, action, actor_id, previous_status, next_status, reason, occurrence_type, occurred_at)
      VALUES ($1, 'create', 'desk', NULL, 'READY', NULL, NULL, '2000-01-01T06:00:00Z'),
        ($1, 'dispatch', 'desk', 'READY', 'DISPATCHED', 'Saída conferida', NULL, '2000-01-01T12:00:00Z'),
        ($1, 'occurrence', 'receiver', 'DISPATCHED', 'DISPATCHED', 'Tentativa no endereço', 'DELIVERY_ATTEMPT', '2000-01-01T23:59:59.999999Z'),
        ($1, 'occurrence', 'receiver', 'DISPATCHED', 'DISPATCHED', 'Avaria ao descarregar', 'DAMAGE', '2000-01-02T00:00:00Z'),
        ($1, 'deliver', 'receiver', 'DISPATCHED', 'DELIVERED', 'Entrega conferida', NULL, '2000-01-02T00:00:00Z')`, [historical]);
    const cutoff = { asOf: '2000-01-01', limit: '1', saleId: first.id };
    const page = await listTransportRecordPage(db, receiver, cutoff);
    assert.equal(page.asOf, cutoff.asOf);
    assert.equal(page.total, '2');
    assert.equal(page.records[0].id, historical);
    assert.equal(page.records[0].status, 'DISPATCHED');
    assert.equal(page.records[0].deliveredAt, null);
    assert.equal(page.records[0].deliveredBy, null);
    assert.equal(page.records[0].updatedAt.toISOString(), '2000-01-01T23:59:59.999Z');
    const next = { ...cutoff, cursor: page.nextCursor };
    const second = await listTransportRecordPage(db, receiver, next);
    assert.deepEqual(second.records.map(row => row.id), [ready]);
    assert.equal(second.total, '2');
    assert.deepEqual(await exportTransportRecordRegistry(db, receiver, next),
      { schemaVersion: 1, filters: { ...next, status: null, limit: 1 }, ...second });
    assert.equal((await listTransportRecordPage(db, receiver, { ...cutoff, status: 'DELIVERED' })).total, '0');
    const occurrenceSelection = { ...cutoff, occurrenceType: 'DELIVERY_ATTEMPT', occurrenceFrom: '2000-01-01', occurrenceTo: '2000-01-01' };
    const selectedOccurrences = await listTransportRecordPage(db, receiver, occurrenceSelection);
    assert.equal(selectedOccurrences.total, '1');
    assert.deepEqual(selectedOccurrences.records.map(row => row.id), [historical]);
    assert.deepEqual(await exportTransportRecordRegistry(db, receiver, occurrenceSelection), {
      schemaVersion: 1, filters: { ...occurrenceSelection, status: null, limit: 1 }, ...selectedOccurrences,
    });
    assert.equal((await listTransportRecordPage(db, receiver, { ...occurrenceSelection, occurrenceType: 'DAMAGE' })).total, '0');
    assert.equal((await listTransportRecordPage(db, receiver, { saleId: first.id, occurrenceType: 'DAMAGE', occurrenceFrom: '2000-01-01' })).total, '1');
    assert.equal((await listTransportRecordPage(db, other, occurrenceSelection)).total, '0');
    await assert.rejects(listTransportRecordPage(db, receiver, { ...occurrenceSelection, cursor: ready }),
      { code: 'INVALID_TRANSPORT_RECORD_CURSOR' });
    await assert.rejects(listTransportRecordPage(null, receiver, { occurrenceFrom: '2000-01-03', occurrenceTo: '2000-01-01' }),
      { code: 'INVALID_TRANSPORT_RECORD_OCCURRENCE_RANGE' });
    await assert.rejects(listTransportRecordPage(null, receiver, { occurrenceType: 'UNKNOWN' }),
      { code: 'INVALID_TRANSPORT_RECORD_OCCURRENCE_TYPE' });
    const details = await getTransportRecord(db, receiver, historical, cutoff);
    assert.deepEqual(details.history.map(event => event.action), ['create', 'dispatch', 'occurrence']);
    assert.equal(details.asOf, cutoff.asOf);
    assert.equal((await getTransportRecord(db, receiver, historical, { asOf: '2000-01-02' })).status, 'DELIVERED');
    await assert.rejects(getTransportRecord(db, receiver, future, cutoff), { code: 'TRANSPORT_RECORD_NOT_FOUND' });
    await assert.rejects(getTransportRecord(db, other, historical, cutoff), { code: 'TRANSPORT_RECORD_NOT_FOUND' });
    await assert.rejects(listTransportRecordPage(db, receiver, { ...cutoff, cursor: future }), { code: 'INVALID_TRANSPORT_RECORD_CURSOR' });
    await assert.rejects(listTransportRecordPage(null, receiver, { asOf: '2000-02-30' }), { code: 'INVALID_TRANSPORT_CUTOFF' });
  });
});
