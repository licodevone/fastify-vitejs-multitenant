import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { listStock, moveStock } from '../platform/stock.mjs';
import { transaction } from '../platform/store.mjs';
import { actOnStockTransfer, createStockTransfer, exportStockTransfer, exportStockTransfers, listStockTransfers } from './transfers.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('transferência baixa na origem e recebe no destino uma única vez sob concorrência', { skip: !url }, async t => {
  const schema = `erp_stock_transfer_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../master-data/005-master-data.sql',
    './073-stock-transfers.sql', './076-stock-transfer-receipts.sql', './239-stock-transfer-movement-check-index.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Fora');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','target','Filial','BR-MG'),
      ('co','other','Outro','BR-RJ'), ('outside','external','Outra empresa','BR-PR');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','A','A','UN'), ('co','B','B','UN');`);
  const main = { companyId: 'co', branchId: 'main', id: 'origin-user', role: 'warehouse' };
  const target = { ...main, branchId: 'target', id: 'target-user' };
  const outside = { ...main, companyId: 'outside', branchId: 'external' };
  const other = { ...main, branchId: 'other' };
  const controller = { ...main, role: 'controller' };
  const reason = 'Conferência no piloto';
  const create = (input = {}) => transaction(db, client => createStockTransfer(client, main, {
    destinationBranchId: 'target', reference: 'TRANS-01', reason, items: [{ sku: 'A', quantity: 2 }], ...input,
  }));
  const act = (actor, id, action, details) => transaction(db, client => actOnStockTransfer(client, actor, id, { action, reason, ...details }));
  const count = (actor, sku) => listStock(db, actor).then(rows => rows.find(row => row.sku === sku)?.onHand ?? 0);
  await transaction(db, client => moveStock(client, main, 'fixture', randomUUID(), new Map([['A', { onHand: 5, reserved: 1 }]])));

  await assert.rejects(create({ destinationBranchId: 'external' }), { code: 'STOCK_TRANSFER_DESTINATION_NOT_FOUND' });
  await assert.rejects(create({ items: [{ sku: 'A', quantity: 1 }, { sku: 'a', quantity: 1 }] }), { code: 'INVALID_STOCK_TRANSFER_ITEMS' });
  assert.deepEqual((await listStockTransfers(db, controller)).branches.map(row => row.id), ['target', 'other']);
  const order = await create();
  assert.equal(order.status, 'DRAFT');
  assert.equal(await count(main, 'A'), 5);
  assert.deepEqual((await listStockTransfers(db, target)).transfers, []);
  assert.deepEqual(await exportStockTransfer(db, controller, order.id.toUpperCase()), { schemaVersion: 1, transfer: order });
  const check = { movementCheck: '1' };
  const diagnose = async (actor, options = {}) => (await exportStockTransfer(db, actor, order.id, { workflowActions: '1', ...options })).workflowActions;
  const available = { allowed: true, blocker: null };
  assert.deepEqual(await diagnose(main), { dispatch: available, cancel: available,
    receive: { allowed: false, blocker: 'STOCK_TRANSFER_WRONG_BRANCH' } });
  assert.equal((await diagnose(controller)).dispatch.blocker, 'STOCK_TRANSFER_ACCESS_DENIED');
  assert.ok(Object.values(await diagnose(main, { asOf: order.createdAt.toISOString().slice(0, 10) }))
    .every(action => !action.allowed && action.blocker === 'STOCK_TRANSFER_HISTORICAL_READ_ONLY'));
  assert.deepEqual((await exportStockTransfer(db, controller, order.id, check)).movementCheck, { status: 'NO_MOVEMENTS', entries: [] });
  await assert.rejects(exportStockTransfer(db, target, order.id), { code: 'STOCK_TRANSFER_NOT_FOUND' });
  await assert.rejects(exportStockTransfer(db, target, order.id, check), { code: 'STOCK_TRANSFER_NOT_FOUND' });
  await assert.rejects(exportStockTransfer(db, main, order.id, { movementCheck: '0' }), { code: 'INVALID_STOCK_TRANSFER_MOVEMENT_CHECK' });
  await assert.rejects(exportStockTransfer(null, main, 'inválido'), { code: 'INVALID_STOCK_TRANSFER' });
  await assert.rejects(exportStockTransfer(null, main, `${order.id}\n`), { code: 'INVALID_STOCK_TRANSFER' });
  await assert.rejects(exportStockTransfer(null, { ...main, role: 'requester' }, order.id), { code: 'STOCK_TRANSFER_ACCESS_DENIED' });
  await assert.rejects(create({ reference: 'trans-01' }), { code: 'STOCK_TRANSFER_DUPLICATE_REFERENCE' });
  await assert.rejects(act(target, order.id, 'receive'), { code: 'STOCK_TRANSFER_NOT_FOUND' });
  await assert.rejects(act(outside, order.id, 'dispatch'), { code: 'STOCK_TRANSFER_NOT_FOUND' });
  await assert.rejects(act(controller, order.id, 'dispatch'), { code: 'STOCK_TRANSFER_ACCESS_DENIED' });

  const rollback = await create({ reference: 'SEM-SALDO', items: [{ sku: 'A', quantity: 1 }, { sku: 'B', quantity: 1 }] });
  await assert.rejects(act(main, rollback.id, 'dispatch'), { code: 'STOCK_CONFLICT' });
  assert.equal(await count(main, 'A'), 5);
  assert.equal((await act(main, rollback.id, 'cancel')).status, 'CANCELLED');

  const attempts = await Promise.allSettled([act(main, order.id, 'dispatch'), act(main, order.id, 'dispatch')]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'STOCK_TRANSFER_STATE');
  assert.equal(await count(main, 'A'), 3);
  assert.equal(await count(target, 'A'), 0);
  assert.equal((await listStockTransfers(db, target)).transfers[0].status, 'IN_TRANSIT');
  assert.deepEqual((await diagnose(target)).receive, available);
  assert.equal((await diagnose({ ...target, id: main.id })).receive.blocker, 'STOCK_TRANSFER_SEGREGATION');
  const sentCheck = await exportStockTransfer(db, target, order.id, check);
  assert.deepEqual(sentCheck.movementCheck.entries.map(row => [row.branchId, row.expectedDelta, row.recordedDelta, row.status]),
    [['main', '-2', '-2', 'MATCHED']]);
  assert.deepEqual((await listStockTransfers(db, other)).transfers, []);
  await assert.rejects(act(main, order.id, 'receive'), { code: 'STOCK_TRANSFER_WRONG_BRANCH' });
  await assert.rejects(act({ ...target, id: main.id }, order.id, 'receive'), { code: 'STOCK_TRANSFER_SEGREGATION' });
  const receipts = await Promise.allSettled([act(target, order.id, 'receive'), act(target, order.id, 'receive')]);
  assert.equal(receipts.filter(result => result.status === 'fulfilled').length, 1);
  const received = receipts.find(result => result.status === 'fulfilled').value;
  assert.equal(received.status, 'RECEIVED');
  assert.deepEqual(received.history.map(event => [event.action, event.actorId]), [['dispatch', main.id], ['receive', target.id]]);
  assert.equal(await count(target, 'A'), 2);
  const moves = await db.query(`SELECT branch_id, on_hand_delta, reserved_delta FROM erp_stock_movement
    WHERE source_type = 'transfer' AND source_id = $1 ORDER BY id`, [order.id]);
  assert.deepEqual(moves.rows, [{ branch_id: 'main', on_hand_delta: '-2', reserved_delta: '0' },
    { branch_id: 'target', on_hand_delta: '2', reserved_delta: '0' }]);
  const receivedCheck = await exportStockTransfer(db, target, order.id, check);
  assert.equal(receivedCheck.movementCheck.status, 'MATCHED');
  assert.deepEqual(receivedCheck.movementCheck.entries.map(row => [row.branchId, row.expectedDelta, row.recordedDelta, row.status]),
    [['main', '-2', '-2', 'MATCHED'], ['target', '2', '2', 'MATCHED']]);
  const { rows: [{ cutDay }] } = await db.query(`SELECT to_char(max(occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "cutDay"
    FROM erp_stock_movement WHERE source_id = $1`, [order.id]);
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta, occurred_at)
    VALUES ('co', 'target', 'A', 'transfer', $1, 1, 0, (($2::date + 1)::timestamp AT TIME ZONE 'UTC')),
      ('co', 'target', 'A', 'transfer', $1, -1, 0, (($2::date + 1)::timestamp AT TIME ZONE 'UTC'))`, [order.id, cutDay]);
  assert.deepEqual((await exportStockTransfer(db, target, order.id, { ...check, asOf: cutDay })).movementCheck, receivedCheck.movementCheck);
  const currentCheck = await exportStockTransfer(db, target, order.id, check);
  assert.equal(currentCheck.movementCheck.status, 'DIVERGENT');
  assert.deepEqual(currentCheck.movementCheck.entries[1], { ...receivedCheck.movementCheck.entries[1], status: 'DIVERGENT', wrongDirection: true });
  await assert.rejects(db.query('DELETE FROM erp_stock_transfer_event WHERE transfer_id = $1', [order.id]), { code: 'P7301' });

  await t.test('recebimentos parciais protegem referência, quantidades e saldo em trânsito', async () => {
    await transaction(db, client => moveStock(client, main, 'fixture', randomUUID(), new Map([
      ['A', { onHand: 10, reserved: 0 }], ['B', { onHand: 5, reserved: 0 }],
    ])));
    const items = [{ sku: 'A', quantity: 3 }, { sku: 'B', quantity: 2 }];
    const draft = await create({ reference: 'PARCIAL', items });
    assert.deepEqual(draft.remainingItems, []);
    const transit = await act(main, draft.id, 'dispatch');
    assert.deepEqual(transit.remainingItems, items);
    await assert.rejects(act(target, draft.id, 'receive', { items: [{ sku: 'A', quantity: 1 }] }), { code: 'INVALID_STOCK_TRANSFER' });
    const detail = { receiptReference: 'CHEG-01', items: [{ sku: 'a', quantity: 1 }] };
    const attempts = await Promise.allSettled([act(target, draft.id, 'receive', detail), act(target, draft.id, 'receive', detail)]);
    const first = attempts.find(result => result.status === 'fulfilled').value;
    assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'STOCK_TRANSFER_DUPLICATE_RECEIPT_REFERENCE');
    assert.equal(first.status, 'IN_TRANSIT');
    assert.deepEqual(first.receivedItems, [{ sku: 'A', quantity: 1 }]);
    assert.deepEqual(first.remainingItems, [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 2 }]);
    const transitFilters = { minTransitHours: '0', direction: 'INBOUND', limit: '1' };
    const pending = await listStockTransfers(db, target, transitFilters);
    assert.deepEqual(pending.transfers, [first]);
    assert.equal(pending.total, '1');
    assert.deepEqual(await exportStockTransfers(db, target, transitFilters), {
      schemaVersion: 1, filters: { status: null, direction: 'INBOUND', minTransitHours: 0, limit: 1 }, ...pending,
    });
    assert.deepEqual(await exportStockTransfer(db, target, draft.id), { schemaVersion: 1, transfer: first });
    assert.deepEqual(await exportStockTransfer(db, controller, draft.id), { schemaVersion: 1, transfer: first });
    await assert.rejects(exportStockTransfer(db, other, draft.id), { code: 'STOCK_TRANSFER_NOT_FOUND' });
    await assert.rejects(exportStockTransfer(db, outside, draft.id), { code: 'STOCK_TRANSFER_NOT_FOUND' });
    await assert.rejects(act(target, draft.id, 'receive', { ...detail, receiptReference: 'cheg-01' }), { code: 'STOCK_TRANSFER_DUPLICATE_RECEIPT_REFERENCE' });
    await assert.rejects(act(target, draft.id, 'receive', { receiptReference: 'EXCESSO', items: [{ sku: 'A', quantity: 1 }, { sku: 'B', quantity: 3 }] }),
      { code: 'STOCK_TRANSFER_RECEIPT_EXCEEDS_REMAINDER' });
    assert.equal(await count(target, 'A'), 3);
    assert.equal(await count(target, 'B'), 0);
    await assert.rejects(db.query('DELETE FROM erp_stock_transfer_receipt WHERE transfer_id = $1', [draft.id]), { code: 'P7301' });
    const final = await act(target, draft.id, 'receive');
    assert.equal(final.status, 'RECEIVED');
    assert.equal((await listStockTransfers(db, target, transitFilters)).total, '0');
    assert.deepEqual(final.remainingItems, []);
    assert.deepEqual(final.receivedItems, items);
    assert.deepEqual(final.history.filter(event => event.action === 'receive').map(({ receiptReference, items }) => [receiptReference, items]), [
      ['CHEG-01', [{ sku: 'A', quantity: 1 }]], [null, [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 2 }]],
    ]);
    assert.equal(await count(target, 'A'), 5);
    assert.equal(await count(target, 'B'), 2);
  });

  await t.test('o recebimento integral registrado antes da migração continua encerrado', async () => {
    const legacy = await create({ reference: 'LEGADO', items: [{ sku: 'A', quantity: 1 }] });
    await db.query(`INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id)
      VALUES ($1,'dispatch',$2,$3), ($1,'receive',$2,$4)`, [legacy.id, reason, main.id, target.id]);
    const record = (await listStockTransfers(db, target)).transfers.find(transfer => transfer.id === legacy.id);
    assert.equal(record.status, 'RECEIVED');
    assert.deepEqual(record.remainingItems, []);
    assert.deepEqual(record.receivedItems, [{ sku: 'A', quantity: 1 }]);
    assert.equal(record.history.find(event => event.action === 'receive').receiptReference, null);
    const receivedDay = record.history.find(event => event.action === 'receive').occurredAt.slice(0, 10);
    const received = await listStockTransfers(db, target, {
      reference: 'LEGADO', eventAction: 'receive', eventFrom: receivedDay, eventTo: receivedDay,
    });
    assert.ok(received.transfers.some(transfer => transfer.id === legacy.id));
  });

  await t.test('recompõe expedição e recebimentos parciais ao fim da data UTC', async () => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_stock_transfer (id, company_id, origin_branch_id, destination_branch_id, reference,
        reason, items, created_by, created_at)
      VALUES ($1, 'co', 'main', 'target', 'CORTE-HIST', $2, '[{"sku":"A","quantity":3}]', $3, '2000-12-18T00:00:00Z')`,
    [id, reason, main.id]);
    await db.query(`INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id, occurred_at)
      VALUES ($1, 'dispatch', $2, $3, '2000-12-19T21:59:59.999999Z')`, [id, reason, main.id]);
    await db.query(`INSERT INTO erp_stock_transfer_receipt (transfer_id, reference, reason, actor_id, occurred_at, items)
      VALUES ($1, 'RC-H1', $2, $3, '2000-12-20T00:00:00Z', '[{"sku":"A","quantity":1}]'),
        ($1, 'RC-H2', $2, $3, '2000-12-21T00:00:00Z', '[{"sku":"A","quantity":2}]')`, [id, reason, target.id]);

    const selection = { reference: 'CORTE-HIST', asOf: '2000-12-18' };
    assert.deepEqual((await listStockTransfers(db, target, selection)).transfers, []);
    await assert.rejects(listStockTransfers(db, target, { ...selection, cursor: id }), { code: 'INVALID_STOCK_TRANSFER_CURSOR' });
    await assert.rejects(exportStockTransfer(db, target, id, selection), { code: 'STOCK_TRANSFER_NOT_FOUND' });
    assert.equal((await exportStockTransfer(db, main, id, selection)).transfer.status, 'DRAFT');
    const missing = await exportStockTransfer(db, target, id, { asOf: '2000-12-19', movementCheck: '1' });
    assert.equal(missing.movementCheck.status, 'DIVERGENT');
    assert.equal(missing.movementCheck.entries[0].status, 'MISSING');

    const dispatched = await listStockTransfers(db, target, { ...selection, asOf: '2000-12-19', minTransitHours: '2' });
    assert.equal(dispatched.total, '1');
    assert.deepEqual(dispatched.transfers[0].remainingItems, [{ sku: 'A', quantity: 3 }]);
    assert.deepEqual(dispatched.transfers[0].history.map(row => row.action), ['dispatch']);
    assert.equal((await listStockTransfers(db, target, { ...selection, asOf: '2000-12-19', minTransitHours: '3' })).total, '0');

    const partialSelection = { ...selection, asOf: '2000-12-20', status: 'IN_TRANSIT' };
    const partial = await listStockTransfers(db, target, partialSelection);
    assert.deepEqual(partial.transfers[0].receivedItems, [{ sku: 'A', quantity: 1 }]);
    assert.deepEqual(partial.transfers[0].remainingItems, [{ sku: 'A', quantity: 2 }]);
    assert.deepEqual(partial.transfers[0].history.map(row => row.receiptReference ?? null), [null, 'RC-H1']);
    assert.deepEqual(await exportStockTransfers(db, target, partialSelection), { schemaVersion: 1, filters: partialSelection, ...partial });
    assert.deepEqual(await exportStockTransfer(db, target, id, partialSelection), {
      schemaVersion: 1, asOf: partialSelection.asOf, transfer: partial.transfers[0],
    });
    assert.equal((await exportStockTransfer(db, target, id)).transfer.status, 'RECEIVED');
    await assert.rejects(exportStockTransfer(null, main, id, { asOf: '2000-02-30' }), { code: 'INVALID_STOCK_TRANSFER_CUTOFF' });

    const receiveEvent = { ...partialSelection, eventAction: 'receive', eventFrom: '2000-12-20', eventTo: '2000-12-20' };
    assert.deepEqual(await listStockTransfers(db, target, receiveEvent), partial);
    assert.deepEqual(await exportStockTransfers(db, target, receiveEvent), { schemaVersion: 1, filters: receiveEvent, ...partial });
    const branchEvent = { ...receiveEvent, direction: 'INBOUND', counterpartyBranchId: ' main ' };
    assert.deepEqual(await listStockTransfers(db, target, branchEvent), partial);
    assert.deepEqual(await exportStockTransfers(db, target, branchEvent), {
      schemaVersion: 1, filters: { ...branchEvent, counterpartyBranchId: 'main' }, ...partial,
    });
    assert.equal((await listStockTransfers(db, target, { ...branchEvent, counterpartyBranchId: 'other' })).total, '0');
    assert.equal((await listStockTransfers(db, target, { ...branchEvent, counterpartyBranchId: 'external' })).total, '0');
    const { asOf, status, ...currentSelection } = receiveEvent;
    assert.equal((await listStockTransfers(db, target, currentSelection)).transfers[0].status, 'RECEIVED');
    assert.equal((await listStockTransfers(db, target, { ...receiveEvent, eventAction: 'dispatch' })).total, '0');
    assert.equal((await listStockTransfers(db, target, { ...receiveEvent, asOf: '2000-12-19', status: undefined })).total, '0');
    assert.equal((await listStockTransfers(db, target, { ...receiveEvent, eventAction: 'dispatch', eventFrom: '2000-12-19',
      eventTo: '2000-12-19' })).total, '1');
    assert.equal((await listStockTransfers(db, target, { ...receiveEvent, eventFrom: '2000-12-21', eventTo: '2000-12-21' })).total, '0');
    await assert.rejects(listStockTransfers(null, target, { eventAction: 'create' }), { code: 'INVALID_STOCK_TRANSFER_EVENT_ACTION' });
    await assert.rejects(listStockTransfers(null, target, { eventFrom: '2000-12-20', eventTo: '2000-12-19' }),
      { code: 'INVALID_STOCK_TRANSFER_EVENT_RANGE' });
  });

  await t.test('recebimentos concorrentes com referências distintas disputam o saldo por SKU', async () => {
    const draft = await create({ reference: 'CONCORRENCIA', items: [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 1 }] });
    await act(main, draft.id, 'dispatch');
    const results = await Promise.allSettled(['RC-1', 'RC-2'].map(receiptReference => act(target, draft.id, 'receive', {
      receiptReference, items: [{ sku: 'A', quantity: 2 }],
    })));
    const record = results.find(result => result.status === 'fulfilled').value;
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'STOCK_TRANSFER_RECEIPT_EXCEEDS_REMAINDER');
    assert.deepEqual(record.remainingItems, [{ sku: 'B', quantity: 1 }]);
    const final = await act(target, draft.id, 'receive', { receiptReference: 'RC-3' });
    assert.equal(final.status, 'RECEIVED');
    assert.equal(final.history.find(event => event.receiptReference === 'RC-3').items[0].sku, 'B');
    assert.equal(await count(target, 'A'), 7);
    assert.equal(await count(target, 'B'), 3);
  });

  await t.test('filtra a situação antes de limitar o recorte e preserva a visibilidade por filial', async () => {
    const mixed = await create({ reference: 'MIX-100%_X', items: [
      { sku: 'A', lotCode: 'LOT-A', quantity: 1 }, { sku: 'B', lotCode: 'LOT-B', quantity: 1 },
    ] });
    const newerDrafts = Array.from({ length: 101 }, () => randomUUID());
    await db.query(`INSERT INTO erp_stock_transfer (id, company_id, origin_branch_id, destination_branch_id,
      reference, reason, items, created_by, created_at)
      SELECT id, 'co', 'main', 'target', 'DRAFT-' || id::text, $2, '[{"sku":"A","quantity":1}]', $3,
        clock_timestamp() + interval '1 day' FROM unnest($1::uuid[]) AS drafts(id)`, [newerDrafts, reason, main.id]);

    const unfiltered = await listStockTransfers(db, controller);
    assert.equal(unfiltered.truncated, true);
    assert.equal(unfiltered.transfers.length, 100);
    assert.ok(unfiltered.transfers.every(transfer => transfer.status === 'DRAFT'));
    assert.ok(!unfiltered.transfers.some(transfer => transfer.id === mixed.id));
    const outboundFilters = { direction: 'OUTBOUND', status: 'DRAFT', limit: '100' };
    const outbound = await listStockTransfers(db, controller, outboundFilters);
    assert.equal(outbound.total, '102');
    assert.deepEqual(outbound.transfers, unfiltered.transfers);
    const nextOutbound = await listStockTransfers(db, controller, { ...outboundFilters, cursor: outbound.nextCursor });
    assert.equal(nextOutbound.total, '102');
    assert.equal(nextOutbound.nextCursor, null);
    assert.equal(nextOutbound.transfers.at(-1).id, mixed.id);
    assert.equal(new Set([...outbound.transfers, ...nextOutbound.transfers].map(row => row.id)).size, 102);
    const outboundTo = { ...outboundFilters, counterpartyBranchId: 'target' };
    assert.deepEqual(await listStockTransfers(db, controller, outboundTo), outbound);
    assert.deepEqual(await listStockTransfers(db, controller, { ...outboundTo, cursor: outbound.nextCursor }), nextOutbound);
    assert.equal((await listStockTransfers(db, controller, { ...outboundTo, counterpartyBranchId: 'main' })).total, '0');
    await assert.rejects(listStockTransfers(null, controller, { ...outboundTo, counterpartyBranchId: '  ' }), { code: 'INVALID_STOCK_TRANSFER' });
    assert.deepEqual(await exportStockTransfers(db, controller, { ...outboundFilters, cursor: outbound.nextCursor.toUpperCase() }), {
      schemaVersion: 1, filters: { status: 'DRAFT', direction: 'OUTBOUND', limit: 100, cursor: outbound.nextCursor }, ...nextOutbound,
    });
    await assert.rejects(listStockTransfers(db, target, { direction: 'INBOUND', cursor: outbound.nextCursor }),
      { code: 'INVALID_STOCK_TRANSFER_CURSOR' });
    await assert.rejects(listStockTransfers(db, outside, { cursor: outbound.nextCursor }), { code: 'INVALID_STOCK_TRANSFER_CURSOR' });
    assert.equal((await listStockTransfers(db, target, { direction: 'INBOUND', status: 'DRAFT', limit: '1' })).total, '0');
    const filters = { status: 'DRAFT', sku: ' b ', lotCode: 'lot-b', reference: ' 100%_x ' };
    const matching = await listStockTransfers(db, controller, filters);
    assert.deepEqual(matching.transfers, [mixed]);
    assert.equal(matching.truncated, false);
    assert.deepEqual(await exportStockTransfers(db, controller, filters), {
      schemaVersion: 1, filters: { status: 'DRAFT', sku: 'B', lotCode: 'LOT-B', reference: '100%_x' }, ...matching,
    });
    assert.deepEqual((await listStockTransfers(db, controller, { ...filters, sku: 'A' })).transfers, []);
    assert.deepEqual((await listStockTransfers(db, target, filters)).transfers, []);
    assert.deepEqual((await listStockTransfers(db, controller, { reference: 'CONCORRENCIA', sku: 'B' })).transfers[0].items,
      [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 1 }]);
    const cancelled = await listStockTransfers(db, controller, { status: 'CANCELLED' });
    assert.equal(cancelled.truncated, false);
    assert.deepEqual(cancelled.transfers.map(row => row.id), [rollback.id]);
    assert.deepEqual(cancelled.branches, unfiltered.branches);
    assert.deepEqual((await listStockTransfers(db, target, { status: 'CANCELLED' })).transfers, []);
    assert.deepEqual((await listStockTransfers(db, target, { status: 'DRAFT' })).transfers, []);
    assert.deepEqual((await listStockTransfers(db, outside, { status: 'RECEIVED' })).transfers, []);
    const received = await listStockTransfers(db, target, { status: 'RECEIVED' });
    assert.ok(received.transfers.some(row => row.id === order.id));
    assert.ok(received.transfers.every(row => row.status === 'RECEIVED'));
    const inbound = await listStockTransfers(db, target, { direction: 'INBOUND', status: 'RECEIVED', limit: '1' });
    assert.equal(inbound.total, String(received.transfers.length));
    assert.deepEqual(inbound.transfers, received.transfers.slice(0, 1));
    assert.deepEqual((await listStockTransfers(db, target, { direction: 'OUTBOUND', status: 'RECEIVED' })).transfers, []);
    assert.deepEqual(await exportStockTransfers(db, controller), { schemaVersion: 1, filters: { status: null }, ...unfiltered });
    assert.deepEqual(await exportStockTransfers(db, target, { status: 'RECEIVED' }), {
      schemaVersion: 1, filters: { status: 'RECEIVED' }, ...received,
    });
    assert.deepEqual((await exportStockTransfers(db, target, { status: 'DRAFT' })).transfers, []);
    assert.deepEqual((await exportStockTransfers(db, outside, { status: 'RECEIVED' })).transfers, []);
    await assert.rejects(listStockTransfers(db, controller, { status: 'UNKNOWN' }), { code: 'INVALID_STOCK_TRANSFER_STATUS' });
    await assert.rejects(listStockTransfers(null, controller, { direction: 'UNKNOWN' }), { code: 'INVALID_STOCK_TRANSFER_DIRECTION' });
    await assert.rejects(listStockTransfers(null, controller, { limit: '101' }), { code: 'INVALID_STOCK_TRANSFER_LIMIT' });
    await assert.rejects(listStockTransfers(db, { ...main, role: 'requester' }, { status: 'DRAFT' }), { code: 'STOCK_TRANSFER_ACCESS_DENIED' });
    await assert.rejects(exportStockTransfers(db, controller, { status: 'UNKNOWN' }), { code: 'INVALID_STOCK_TRANSFER_STATUS' });
    await assert.rejects(exportStockTransfers(db, { ...main, role: 'requester' }), { code: 'STOCK_TRANSFER_ACCESS_DENIED' });
  });

  await t.test('filtra pela idade da expedição antes de paginar', async () => {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_stock_transfer
      (id, company_id, origin_branch_id, destination_branch_id, reference, reason, items, created_by, created_at)
      VALUES ($1, 'co', 'main', 'target', 'EXPEDIÇÃO-ANTIGA', $2, '[{"sku":"A","quantity":1}]', $3,
        statement_timestamp() - interval '16 hours')`, [id, reason, main.id]);
    await db.query(`INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id, occurred_at)
      VALUES ($1, 'dispatch', $2, $3, statement_timestamp() - interval '13 hours 30 minutes')`, [id, reason, main.id]);
    const filters = { minTransitHours: '13', status: 'IN_TRANSIT', direction: 'OUTBOUND', limit: '1' };
    const report = await listStockTransfers(db, controller, filters);
    assert.deepEqual(report.transfers.map(row => row.id), [id]);
    assert.equal(report.total, '1');
    assert.equal((await listStockTransfers(db, controller, { ...filters, minTransitHours: '14' })).total, '0');
    assert.equal((await listStockTransfers(db, outside, { minTransitHours: '13', limit: '1' })).total, '0');
    for (const minTransitHours of ['-1', '2.5', '87601', '0\n']) {
      await assert.rejects(listStockTransfers(null, controller, { minTransitHours }), { code: 'INVALID_STOCK_TRANSFER_TRANSIT_HOURS' });
    }
  });
});
