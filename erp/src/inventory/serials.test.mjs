import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createStockSerialIssue, createStockSerialReturn, exportStockSerialDossier, exportStockSerialIssues, exportStockSerialReturns, exportStockSerials, listStockSerialIssues, listStockSerialReturns, listStockSerials,
  registerStockSerial, retireStockSerial, reviewStockSerialIssue, reviewStockSerialReturn } from './serials.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('série exige conferência, evita duplicatas e preserva encerramento independente por filial', { skip: !url }, async t => {
  const schema = `erp_serial_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema} -c timezone=America/Sao_Paulo` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../master-data/005-master-data.sql',
    './087-stock-serial-registry.sql', './089-stock-serial-issues.sql', './091-stock-serial-returns.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','target','Filial','BR-MG'),
      ('outside','main','Outra matriz','BR-RJ');
    INSERT INTO erp_product (company_id, sku, name, unit, active) VALUES
      ('co','A','Produto A','UN',true), ('co','B','Produto B','UN',false), ('outside','A','Produto A','UN',true);
    INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand) VALUES ('co','main','A',7);`);

  const controller = { companyId: 'co', branchId: 'main', id: 'controller', role: 'controller' };
  const warehouse = { ...controller, id: 'warehouse', role: 'warehouse' };
  const target = { ...warehouse, branchId: 'target' };
  const outside = { ...warehouse, companyId: 'outside' };
  const evidence = { evidenceReference: 'INSPECAO-01', reason: 'Identificação conferida na etiqueta física' };
  const register = (actor, values = {}) => transaction(db, client => registerStockSerial(client, actor, { ...evidence, sku: 'a', serial: ' sn-001 ', ...values }));
  const retirement = { evidenceReference: 'AUDITORIA-02', reason: 'Etiqueta desativada conforme conferência' };
  const retire = (actor, id) => transaction(db, client => retireStockSerial(client, actor, id, retirement));
  await assert.rejects(register(controller), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
  await assert.rejects(register(warehouse, { sku: 'B' }), { code: 'STOCK_SERIAL_PRODUCT_NOT_FOUND' });
  await assert.rejects(register(warehouse, { evidenceReference: ' ' }), { code: 'INVALID_STOCK_SERIAL_INPUT' });

  const competing = await Promise.allSettled([register(warehouse), register(warehouse, { serial: 'SN-001' })]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(competing.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_DUPLICATE');
  const record = competing.find(result => result.status === 'fulfilled').value;
  assert.equal(record.serial, 'SN-001');
  assert.equal(record.status, 'REGISTERED');
  await assert.rejects(register(target), { code: 'STOCK_SERIAL_DUPLICATE' });
  assert.equal((await register(outside)).serial, record.serial);
  assert.deepEqual(await listStockSerials(db, target), { serials: [], truncated: false });
  assert.equal((await listStockSerials(db, controller, { sku: ' a ', serial: 'sn-001' })).serials[0].id, record.id);
  await assert.rejects(retire(warehouse, record.id), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
  await assert.rejects(retire({ ...controller, branchId: target.branchId }, record.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
  await assert.rejects(retire({ ...controller, id: warehouse.id }, record.id), { code: 'STOCK_SERIAL_SEGREGATION_REQUIRED' });
  const reviews = await Promise.allSettled([retire(controller, record.id), retire(controller, record.id)]);
  assert.equal(reviews.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_ALREADY_RETIRED');
  const closed = (await listStockSerials(db, warehouse)).serials[0];
  assert.equal(closed.status, 'RETIRED');
  assert.equal(closed.physicalStatus, 'NO_MOVEMENT');
  assert.equal(closed.retirementReference, retirement.evidenceReference);
  assert.equal(closed.evidenceReference, evidence.evidenceReference);
  await assert.rejects(register(warehouse), { code: 'STOCK_SERIAL_DUPLICATE' });
  await assert.rejects(db.query('DELETE FROM erp_stock_serial_retirement'), { code: 'P8701' });
  await assert.rejects(db.query('UPDATE erp_stock_serial SET reason = $1', ['Alterada']), { code: 'P8701' });
  assert.equal((await db.query('SELECT on_hand::text AS quantity FROM erp_stock_position')).rows[0].quantity, '7');
  assert.equal((await db.query('SELECT * FROM erp_stock_movement')).rowCount, 0);

  await t.test('saída precisa de conferência e aprova uma única baixa física com saldo disponível', async issueTest => {
    const active = await register(warehouse, { serial: 'SN-002' });
    const request = actor => transaction(db, client => createStockSerialIssue(client, actor, active.id, evidence));
    const review = (actor, id, decision = 'approve') => transaction(db, client => reviewStockSerialIssue(client, actor, active.id, id,
      { decision, reason: 'Conferência independente da saída física' }));
    const physicalStatus = async () => (await listStockSerials(db, controller, { serial: active.serial })).serials[0].physicalStatus;
    assert.equal(await physicalStatus(), 'NO_MOVEMENT');
    await assert.rejects(request(controller), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
    await assert.rejects(request(target), { code: 'STOCK_SERIAL_NOT_FOUND' });
    const first = await request(warehouse);
    assert.equal(await physicalStatus(), 'ISSUE_PENDING');
    await assert.rejects(retire(controller, active.id), { code: 'STOCK_SERIAL_ISSUE_PENDING' });
    assert.equal((await review(controller, first.id, 'reject')).status, 'REJECTED');
    assert.equal(await physicalStatus(), 'NO_MOVEMENT');
    const requests = await Promise.allSettled([request(warehouse), request(warehouse)]);
    const issue = requests.find(result => result.status === 'fulfilled').value;
    assert.equal(requests.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_ISSUE_PENDING');
    assert.equal(issue.status, 'PENDING');
    assert.equal(issue.requestedBy, warehouse.id);
    await assert.rejects(review({ ...controller, id: warehouse.id }, issue.id), { code: 'STOCK_SERIAL_SEGREGATION_REQUIRED' });
    await assert.rejects(listStockSerialIssues(db, target, active.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
    await db.query('UPDATE erp_stock_position SET reserved = on_hand');
    await assert.rejects(review(controller, issue.id), { code: 'STOCK_CONFLICT' });
    assert.equal((await listStockSerialIssues(db, warehouse, active.id)).issues[0].status, 'PENDING');
    assert.equal((await listStockSerials(db, warehouse, { serial: 'SN-002' })).serials[0].status, 'REGISTERED');
    assert.equal((await db.query('SELECT * FROM erp_stock_movement')).rowCount, 0);
    await db.query('UPDATE erp_stock_position SET reserved = on_hand - 1');
    const confirmations = await Promise.allSettled([review(controller, issue.id), review(controller, issue.id)]);
    assert.equal(confirmations.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(confirmations.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_ISSUE_ALREADY_REVIEWED');
    const serial = (await listStockSerials(db, controller, { serial: 'SN-002' })).serials[0];
    assert.equal(serial.status, 'RETIRED');
    assert.equal(serial.physicalStatus, 'ISSUED');
    assert.equal(serial.retirementReference, evidence.evidenceReference);
    const issueRegistry = await listStockSerialIssues(db, controller, active.id);
    assert.deepEqual(await exportStockSerialIssues(db, warehouse, active.id.toUpperCase()), {
      schemaVersion: 1, serialId: active.id, ...issueRegistry,
    });
    assert.deepEqual(issueRegistry.issues.map(row => row.status).sort(), ['APPROVED', 'REJECTED']);
    const exportedIssue = issueRegistry.issues.find(row => row.id === issue.id);
    assert.equal(exportedIssue.evidenceReference, evidence.evidenceReference);
    assert.equal(exportedIssue.requestedBy, warehouse.id);
    assert.equal(exportedIssue.reviewReason, 'Conferência independente da saída física');
    await assert.rejects(exportStockSerialIssues(db, target, active.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
    await assert.rejects(exportStockSerialIssues(db, outside, active.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
    await assert.rejects(exportStockSerialIssues(db, { ...warehouse, role: 'requester' }, active.id), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
    assert.deepEqual((await db.query(`SELECT source_type AS "sourceType", source_id AS id, on_hand_delta::text AS delta
      FROM erp_stock_movement`)).rows, [{ sourceType: 'stock_serial_issue', id: issue.id, delta: '-1' }]);
    assert.equal((await db.query('SELECT on_hand::text AS quantity FROM erp_stock_position')).rows[0].quantity, '6');
    await assert.rejects(request(warehouse), { code: 'STOCK_SERIAL_ALREADY_RETIRED' });
    await assert.rejects(db.query('DELETE FROM erp_stock_serial_issue_review'), { code: 'P8701' });
    await assert.rejects(db.query('DELETE FROM erp_stock_serial_issue'), { code: 'P8701' });

    await issueTest.test('retorno confere a saída original e repõe uma única unidade sem reabrir a série', async () => {
      const returnRequest = (actor, issueId = issue.id) => transaction(db, client => createStockSerialReturn(client, actor, active.id,
        { ...evidence, issueId }));
      const returnReview = (actor, id, decision = 'approve') => transaction(db, client => reviewStockSerialReturn(client, actor, active.id, id,
        { decision, reason: 'Conferência independente do retorno físico' }));
      await assert.rejects(returnRequest(controller), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
      await assert.rejects(returnRequest(target), { code: 'STOCK_SERIAL_NOT_FOUND' });
      await assert.rejects(returnRequest(warehouse, first.id), { code: 'STOCK_SERIAL_RETURN_ISSUE_NOT_APPROVED' });
      await assert.rejects(transaction(db, client => createStockSerialReturn(client, warehouse, record.id, { ...evidence, issueId: issue.id })),
        { code: 'STOCK_SERIAL_ISSUE_NOT_FOUND' });
      const firstReturn = await returnRequest(warehouse);
      assert.equal(await physicalStatus(), 'RETURN_PENDING');
      assert.equal((await returnReview(controller, firstReturn.id, 'reject')).status, 'REJECTED');
      assert.equal(await physicalStatus(), 'ISSUED');
      const results = await Promise.allSettled([returnRequest(warehouse), returnRequest(warehouse)]);
      const physicalReturn = results.find(result => result.status === 'fulfilled').value;
      assert.equal(results.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_RETURN_EXISTS');
      assert.equal(physicalReturn.issueId, issue.id);
      assert.equal(physicalReturn.status, 'PENDING');
      assert.equal((await db.query('SELECT on_hand::text AS quantity FROM erp_stock_position')).rows[0].quantity, '6');
      await assert.rejects(returnReview({ ...controller, id: warehouse.id }, physicalReturn.id), { code: 'STOCK_SERIAL_SEGREGATION_REQUIRED' });
      const decisions = await Promise.allSettled([returnReview(controller, physicalReturn.id), returnReview(controller, physicalReturn.id)]);
      assert.equal(decisions.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
      assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_RETURN_ALREADY_REVIEWED');
      assert.equal((await db.query('SELECT on_hand::text AS quantity FROM erp_stock_position')).rows[0].quantity, '7');
      assert.deepEqual((await db.query(`SELECT source_id AS id, on_hand_delta::text AS delta
        FROM erp_stock_movement WHERE source_type = 'stock_serial_return'`)).rows, [{ id: physicalReturn.id, delta: '1' }]);
      const returnRegistry = await listStockSerialReturns(db, controller, active.id);
      assert.equal(returnRegistry.returns.length, 2);
      const exportedReturns = await exportStockSerialReturns(db, warehouse, active.id.toUpperCase());
      assert.deepEqual(exportedReturns, { schemaVersion: 1, serialId: active.id, ...returnRegistry });
      const approvedReturn = exportedReturns.returns.find(row => row.id === physicalReturn.id);
      assert.equal(approvedReturn.status, 'APPROVED');
      assert.equal(approvedReturn.issueId, issue.id);
      assert.equal(approvedReturn.reviewedBy, controller.id);
      const dossier = await exportStockSerialDossier(db, warehouse, active.id.toUpperCase());
      assert.deepEqual(dossier.serial, { ...serial, physicalStatus: 'RETURNED' });
      assert.deepEqual(dossier.issueHistory, issueRegistry);
      assert.deepEqual(dossier.returnHistory, returnRegistry);
      assert.equal(dossier.movementHistory.truncated, false);
      assert.deepEqual(dossier.movementHistory.movements.map(({ sourceType, sourceId, onHandDelta, reservedDelta }) =>
        [sourceType, sourceId, onHandDelta, reservedDelta]), [
        ['stock_serial_return', physicalReturn.id, '1', '0'], ['stock_serial_issue', issue.id, '-1', '0'],
      ]);
      assert.deepEqual((await exportStockSerialDossier(db, warehouse, closed.id)).movementHistory, { movements: [], truncated: false });
      await assert.rejects(exportStockSerialDossier(db, target, active.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
      await assert.rejects(exportStockSerialDossier(db, { ...warehouse, role: 'requester' }, active.id), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
      await assert.rejects(exportStockSerialReturns(db, target, active.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
      await assert.rejects(exportStockSerialReturns(db, outside, active.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
      await assert.rejects(exportStockSerialReturns(db, { ...warehouse, role: 'requester' }, active.id), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
      assert.equal((await listStockSerials(db, controller, { serial: 'SN-002' })).serials[0].status, 'RETIRED');
      await assert.rejects(returnRequest(warehouse), { code: 'STOCK_SERIAL_RETURN_EXISTS' });
      await assert.rejects(db.query('DELETE FROM erp_stock_serial_return_review'), { code: 'P8701' });
      await assert.rejects(db.query('DELETE FROM erp_stock_serial_return'), { code: 'P8701' });
    });
  });

  await t.test('exportação preserva o recorte, a evidência e o limite do cadastro', async () => {
    await db.query(`INSERT INTO erp_stock_serial (id, company_id, branch_id, sku, serial, evidence_reference, reason, created_by)
      SELECT gen_random_uuid(), 'co', 'main', 'A', 'SERIE-' || n, 'PROVA', 'Série de teste', 'warehouse'
      FROM generate_series(1, 101) AS n`);
    const registry = await listStockSerials(db, controller);
    assert.equal(registry.serials.length, 100);
    assert.equal(registry.truncated, true);
    assert.deepEqual(await exportStockSerials(db, controller), { schemaVersion: 1, filters: { sku: null, serial: null }, ...registry });
    const returned = await listStockSerials(db, controller, { status: 'RETIRED', physicalStatus: 'RETURNED' });
    assert.deepEqual(returned.serials.map(row => row.serial), ['SN-002']);
    assert.equal(returned.truncated, false);
    assert.deepEqual(await exportStockSerials(db, warehouse, { status: 'RETIRED', physicalStatus: 'RETURNED' }), {
      schemaVersion: 1, filters: { sku: null, serial: null, status: 'RETIRED', physicalStatus: 'RETURNED' }, ...returned,
    });
    assert.deepEqual((await listStockSerials(db, target, { physicalStatus: 'RETURNED' })).serials, []);
    await assert.rejects(listStockSerials(db, warehouse, { physicalStatus: 'UNKNOWN' }), { code: 'INVALID_STOCK_SERIAL_PHYSICAL_STATUS' });
    const retired = await listStockSerials(db, controller, { status: 'RETIRED' });
    assert.ok(retired.serials.some(row => row.id === closed.id));
    assert.ok(retired.serials.every(row => row.status === 'RETIRED'));
    assert.equal(retired.truncated, false);
    const registered = await listStockSerials(db, controller, { status: 'REGISTERED' });
    assert.equal(registered.serials.length, 100);
    assert.ok(registered.serials.every(row => row.status === 'REGISTERED'));
    assert.equal(registered.truncated, true);
    const pageSelection = { status: 'REGISTERED', physicalStatus: 'NO_MOVEMENT', limit: '2' };
    const firstPage = await listStockSerials(db, controller, pageSelection);
    assert.equal(firstPage.total, '101');
    assert.deepEqual(firstPage.serials, registered.serials.slice(0, 2));
    const secondSelection = { ...pageSelection, cursor: firstPage.nextCursor };
    const secondPage = await listStockSerials(db, controller, secondSelection);
    assert.equal(secondPage.total, '101');
    assert.deepEqual(secondPage.serials, registered.serials.slice(2, 4));
    assert.deepEqual(await exportStockSerials(db, controller, secondSelection), {
      schemaVersion: 1, filters: { sku: null, serial: null, ...secondSelection, limit: 2 }, ...secondPage,
    });
    await assert.rejects(listStockSerials(db, target, secondSelection), { code: 'INVALID_STOCK_SERIAL_CURSOR' });
    const filter = { sku: ' a ', serial: ' sn-001 ' };
    const exported = await exportStockSerials(db, warehouse, filter);
    assert.deepEqual(exported, { schemaVersion: 1, filters: { sku: 'A', serial: 'SN-001' }, serials: [closed], truncated: false });
    assert.deepEqual((await exportStockSerials(db, target, filter)).serials, []);
    assert.notEqual((await exportStockSerials(db, outside, filter)).serials[0].id, record.id);
    assert.deepEqual(await exportStockSerials(db, warehouse, { ...filter, status: 'RETIRED' }), {
      ...exported, filters: { ...exported.filters, status: 'RETIRED' },
    });
    assert.deepEqual(await listStockSerials(db, warehouse, { ...filter, status: 'REGISTERED' }), { serials: [], truncated: false });
    assert.deepEqual(await listStockSerials(db, target, { ...filter, status: 'RETIRED' }), { serials: [], truncated: false });
    await assert.rejects(exportStockSerials(db, { ...controller, role: 'requester' }), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
    await assert.rejects(exportStockSerials(db, controller, { serial: ' ' }), { code: 'INVALID_STOCK_SERIAL_INPUT' });
    await assert.rejects(exportStockSerials(db, controller, { status: 'PENDING' }), { code: 'INVALID_STOCK_SERIAL_STATUS' });
  });

  await t.test('reconstrói o cadastro e a situação física ao fim da data UTC', async () => {
    const serialId = randomUUID();
    const laterId = randomUUID();
    const failedIssueId = randomUUID();
    const issueId = randomUUID();
    const returnId = randomUUID();
    await db.query(`INSERT INTO erp_stock_serial
      (id, company_id, branch_id, sku, serial, evidence_reference, reason, created_by, created_at)
      VALUES ($1, 'co', 'main', 'A', 'HISTORICO', 'PROVA', 'Contagem', 'warehouse', '2000-04-01 00:00:00+00'),
        ($2, 'co', 'main', 'A', 'HISTORICO-POSTERIOR', 'PROVA', 'Contagem', 'warehouse', '2000-04-08 00:00:00+00')`,
    [serialId, laterId]);
    await db.query(`INSERT INTO erp_stock_serial_issue
      (id, company_id, branch_id, serial_id, evidence_reference, reason, requested_by, requested_at)
      VALUES ($1, 'co', 'main', $3, 'PROVA', 'Saída', 'warehouse', '2000-04-02 00:00:00+00'),
        ($2, 'co', 'main', $3, 'PROVA', 'Saída', 'warehouse', '2000-04-04 00:00:00+00')`,
    [failedIssueId, issueId, serialId]);
    await db.query(`INSERT INTO erp_stock_serial_issue_review
      (issue_id, company_id, branch_id, serial_id, requested_by, status, reason, reviewed_by, reviewed_at)
      VALUES ($1, 'co', 'main', $3, 'warehouse', 'REJECTED', 'Revisão', 'controller', '2000-04-03 00:00:00+00'),
        ($2, 'co', 'main', $3, 'warehouse', 'APPROVED', 'Revisão', 'controller', '2000-04-05 00:00:00+00')`,
    [failedIssueId, issueId, serialId]);
    await db.query(`INSERT INTO erp_stock_serial_retirement
      (company_id, branch_id, serial_id, created_by, evidence_reference, reason, retired_by, retired_at)
      VALUES ('co', 'main', $1, 'warehouse', 'PROVA', 'Saída', 'controller', '2000-04-05 00:00:00+00')`, [serialId]);
    await db.query(`INSERT INTO erp_stock_serial_return
      (id, issue_id, company_id, branch_id, serial_id, evidence_reference, reason, requested_by, requested_at)
      VALUES ($1, $2, 'co', 'main', $3, 'PROVA', 'Retorno', 'warehouse', '2000-04-06 00:00:00+00')`, [returnId, issueId, serialId]);
    await db.query(`INSERT INTO erp_stock_serial_return_review
      (return_id, issue_id, requested_by, status, reason, reviewed_by, reviewed_at)
      VALUES ($1, $2, 'warehouse', 'APPROVED', 'Revisão', 'controller', '2000-04-07 00:00:00+00')`, [returnId, issueId]);
    await db.query(`INSERT INTO erp_stock_movement
      (company_id, branch_id, sku, source_type, source_id, occurred_at, on_hand_delta, reserved_delta)
      VALUES ('co', 'main', 'A', 'stock_serial_issue', $1, '2000-04-05 00:00:00+00', -1, 0),
        ('co', 'main', 'A', 'stock_serial_return', $2, '2000-04-07 00:00:00+00', 1, 0)`, [issueId, returnId]);

    const state = async (recordedThrough, extra) => (await listStockSerials(db, warehouse,
      { serial: 'HISTORICO', recordedThrough, ...extra })).serials.map(row => [row.status, row.physicalStatus, row.retiredBy]);
    assert.deepEqual(await state('2000-03-31'), []);
    assert.deepEqual(await state('2000-04-01'), [['REGISTERED', 'NO_MOVEMENT', null]]);
    assert.deepEqual(await state('2000-04-02'), [['REGISTERED', 'ISSUE_PENDING', null]]);
    assert.deepEqual(await state('2000-04-03'), [['REGISTERED', 'NO_MOVEMENT', null]]);
    assert.deepEqual(await state('2000-04-04'), [['REGISTERED', 'ISSUE_PENDING', null]]);
    assert.deepEqual(await state('2000-04-05'), [['RETIRED', 'ISSUED', 'controller']]);
    assert.deepEqual(await state('2000-04-06'), [['RETIRED', 'RETURN_PENDING', 'controller']]);
    assert.deepEqual(await state('2000-04-07'), [['RETIRED', 'RETURNED', 'controller']]);
    const selection = { recordedThrough: '2000-04-04', status: 'REGISTERED', physicalStatus: 'ISSUE_PENDING', limit: 1 };
    const page = await listStockSerials(db, warehouse, selection);
    assert.equal(page.total, '1');
    assert.equal(page.serials[0].id, serialId);
    assert.deepEqual(await exportStockSerials(db, controller, selection), {
      schemaVersion: 1, filters: { sku: null, serial: null, ...selection }, ...page,
    });
    const beforeIssue = await exportStockSerialDossier(db, controller, serialId, selection);
    assert.equal(beforeIssue.recordedThrough, selection.recordedThrough);
    assert.deepEqual(beforeIssue.serial, page.serials[0]);
    assert.deepEqual(beforeIssue.issueHistory.issues.map(row => [row.id, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
      [[issueId, 'PENDING', null, null, null], [failedIssueId, 'REJECTED', 'controller', new Date('2000-04-03T00:00:00Z'), 'Revisão']]);
    assert.deepEqual(beforeIssue.returnHistory.returns, []);
    assert.deepEqual(beforeIssue.movementHistory.movements, []);
    const beforeReturn = await exportStockSerialDossier(db, controller, serialId, { recordedThrough: '2000-04-06' });
    assert.equal(beforeReturn.serial.physicalStatus, 'RETURN_PENDING');
    assert.deepEqual(beforeReturn.returnHistory.returns.map(row => [row.id, row.status, row.reviewedAt]), [[returnId, 'PENDING', null]]);
    assert.deepEqual(beforeReturn.movementHistory.movements.map(row => row.sourceId), [issueId]);
    const afterReturn = await exportStockSerialDossier(db, controller, serialId, { recordedThrough: '2000-04-07' });
    assert.deepEqual(afterReturn.movementHistory.movements.map(row => row.sourceId), [returnId, issueId]);
    await assert.rejects(exportStockSerialDossier(db, controller, laterId, selection), { code: 'STOCK_SERIAL_NOT_FOUND' });
    await assert.rejects(exportStockSerialDossier(db, target, serialId, selection), { code: 'STOCK_SERIAL_NOT_FOUND' });
    await assert.rejects(exportStockSerialDossier(db, controller, serialId, { recordedThrough: '2001-02-29' }),
      { code: 'INVALID_STOCK_SERIAL_RECORDED_THROUGH' });
    assert.equal((await listStockSerials(db, target, selection)).total, '0');
    assert.equal((await listStockSerials(db, outside, selection)).total, '0');
    await assert.rejects(listStockSerials(db, warehouse, { ...selection, cursor: laterId }), { code: 'INVALID_STOCK_SERIAL_CURSOR' });
    await assert.rejects(listStockSerials(db, warehouse, { recordedThrough: '2001-02-29' }), { code: 'INVALID_STOCK_SERIAL_RECORDED_THROUGH' });
  });
});
