import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createPurchaseStore, migrate, transaction } from '../platform/store.mjs';
import { listStock, moveStock } from '../platform/stock.mjs';
import { listPurchaseQuarantineSamplingReport } from './purchase-quarantine-sampling-report.mjs';
import { createSupplierCorrectiveAction, getSupplierCorrectiveActionDossier, listSupplierCorrectiveActions, reviewSupplierCorrectiveAction,
  treatSupplierCorrectiveAction } from './supplier-corrective-actions.mjs';
import { createPurchaseQuarantine, createPurchaseQuarantineSample, listPurchaseQuarantineCandidates, listPurchaseQuarantineSamples,
  listPurchaseQuarantineSuppliers, listPurchaseQuarantines, releasePurchaseQuarantine, reviewPurchaseQuarantineSample } from './purchase-quarantine.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('retém somente saldo livre de recebimento, protege estorno e libera com revisão independente', { skip: !url }, async t => {
  const schema = `erp_quarantine_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const actor = role => ({ companyId: 'horizonte', branchId: 'horizonte-sp', id: `${role}-inspection-test`, role });
  const inspector = actor('quality_inspector');
  const manager = actor('quality_manager');
  const warehouse = actor('warehouse');
  const outsider = { ...inspector, branchId: 'horizonte-mg' };
  const purchases = createPurchaseStore(pool);
  const run = (role, action, payload, id) => purchases.mutate({ actor: actor(role), id, action, payload, key: randomUUID() });
  const { id } = await run('requester', 'create', { supplier: 'Fornecedor sintético', items: [{ sku: 'CAIXA', quantity: 10, unitPriceMinor: 500 }] });
  await run('requester', 'submit', {}, id);
  await run('approver', 'approve', {}, id);
  await run('warehouse', 'receive', { receiptId: 'REC-01', items: [{ sku: 'CAIXA', quantity: 10 }] }, id);
  await transaction(pool, db => moveStock(db, warehouse, 'test', randomUUID(), new Map([['CAIXA', { onHand: 10, reserved: 0 }]])));

  const { receipts } = await listPurchaseQuarantineCandidates(pool, inspector);
  assert.deepEqual(receipts.map(({ purchaseId, receiptId, items }) => ({ purchaseId, receiptId, items })), [
    { purchaseId: id, receiptId: 'REC-01', items: [{ sku: 'CAIXA', quantity: 10 }] },
  ]);
  assert.deepEqual(await listPurchaseQuarantineCandidates(pool, outsider), { receipts: [], truncated: false });
  const input = { receiptId: 'REC-01', sku: 'CAIXA', quantity: 7, evidenceReference: 'INSPECAO-01', reason: 'Inspeção física' };
  const create = (actor, payload = input) => transaction(pool, db => createPurchaseQuarantine(db, actor, id, payload));
  await assert.rejects(create(warehouse), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  await assert.rejects(create(outsider), { code: 'PURCHASE_NOT_FOUND' });
  await assert.rejects(create(inspector, { ...input, receiptId: 'NAO-EXISTE' }), { code: 'PURCHASE_QUARANTINE_RECEIPT_REQUIRED' });
  const concurrent = await Promise.allSettled([create(inspector), create(inspector)]);
  const hold = concurrent.find(result => result.status === 'fulfilled').value;
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_RECEIPT_LIMIT');
  assert.deepEqual(await listPurchaseQuarantineSuppliers(pool, inspector), {
    branchId: inspector.branchId, suppliers: [{ supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA',
      heldQuantity: '7', releasedQuantity: '0', oldestOpenAt: hold.createdAt, oldestOpenDays: 0 }], truncated: false,
  });
  assert.deepEqual(await listPurchaseQuarantineSuppliers(pool, outsider), {
    branchId: outsider.branchId, suppliers: [], truncated: false,
  });
  await assert.rejects(listPurchaseQuarantineSuppliers(pool, actor('requester')), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  assert.deepEqual(await listStock(pool, warehouse, { includeLotStock: true }), [{ sku: 'CAIXA', onHand: 20, reserved: 0, lotTracked: 7 }]);
  await assert.rejects(transaction(pool, db => moveStock(db, warehouse, 'test', randomUUID(), new Map([['CAIXA', { onHand: 0, reserved: 14 }]]))),
    { code: 'TRACKED_LOT_STOCK_CONFLICT' });
  const reverse = () => run('controller', 'reverse', { type: 'receipt', id: 'REC-01', reason: 'Tentativa de estorno' }, id);
  await assert.rejects(reverse(), { code: 'PURCHASE_RECEIPT_QUARANTINED' });
  const release = actor => transaction(pool, db => releasePurchaseQuarantine(db, actor, id, hold.id, { reason: 'Inspeção concluída' }));
  await assert.rejects(release({ ...manager, id: inspector.id }), { code: 'PURCHASE_QUARANTINE_SEGREGATION' });
  const evidence = { sampleSize: 4, maxDefective: 1, defectiveCount: 2, method: 'Conferência visual em pontos alternados', evidenceReference: 'AMOSTRA-01' };
  const sample = (payload = evidence) => transaction(pool, db => createPurchaseQuarantineSample(db, inspector, id, hold.id, payload));
  const review = (idSample, decision, actor = manager) => transaction(pool, db => reviewPurchaseQuarantineSample(
    db, actor, id, hold.id, idSample, { decision, reason: 'Conferência independente da evidência' }));
  await assert.rejects(sample({ ...evidence, sampleSize: 8 }), { code: 'PURCHASE_QUARANTINE_SAMPLE_EXCEEDS_HOLD' });
  await assert.rejects(listPurchaseQuarantineSamples(pool, outsider, id, hold.id), { code: 'PURCHASE_QUARANTINE_NOT_FOUND' });
  const concurrentSamples = await Promise.allSettled([sample(), sample()]);
  const firstSample = concurrentSamples.find(result => result.status === 'fulfilled').value;
  assert.deepEqual(await listPurchaseQuarantineSamplingReport(pool, inspector), { rows: [], truncated: false });
  assert.equal(concurrentSamples.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_SAMPLE_CONFLICT');
  await assert.rejects(release(manager), { code: 'PURCHASE_QUARANTINE_SAMPLE_REQUIRED' });
  await assert.rejects(review(firstSample.id, 'reject', { ...manager, id: inspector.id }), { code: 'PURCHASE_QUARANTINE_SAMPLE_SEGREGATION' });
  await assert.rejects(review(firstSample.id, 'approve'), { code: 'PURCHASE_QUARANTINE_SAMPLE_OUTSIDE_LIMIT' });
  await review(firstSample.id, 'reject');
  await assert.rejects(release(manager), { code: 'PURCHASE_QUARANTINE_SAMPLE_REQUIRED' });
  await assert.rejects(pool.query(`INSERT INTO erp_supplier_corrective_action
    (id,sample_id,company_id,branch_id,supplier_name,assignee_id,reason,created_by)
    VALUES ($1,$2,'horizonte','horizonte-mg','Fornecedor sintético','operador','Origem divergente','gestor')`,
  [randomUUID(), firstSample.id]), { code: '55000' });
  const operator = { ...actor('quality_operator'), id: 'horizonte-sp-quality_operator' };
  const proposedAction = { sampleId: firstSample.id, assigneeId: operator.id,
    reason: 'Investigar defeitos observados no recebimento', dueOn: '2000-01-02' };
  const assign = (assignee = manager, payload = proposedAction) => transaction(pool, db => createSupplierCorrectiveAction(db, assignee, payload));
  const eligibleAction = (await listSupplierCorrectiveActions(pool, manager)).eligibleSamples.find(row => row.sampleId === firstSample.id);
  assert.equal(eligibleAction.outsideLimit, true);
  await assert.rejects(assign(manager, { ...proposedAction, dueOn: '2026-02-30' }), { code: 'SUPPLIER_CORRECTIVE_INVALID_DUE_ON' });
  await assert.rejects(assign(manager, { ...proposedAction, assigneeId: 'horizonte-mg-quality_operator' }), { code: 'SUPPLIER_CORRECTIVE_INVALID_ASSIGNEE' });
  const assignments = await Promise.allSettled([assign(), assign()]);
  const corrective = assignments.find(result => result.status === 'fulfilled').value;
  assert.equal(corrective.status, 'ASSIGNED');
  assert.equal(corrective.dueOn, proposedAction.dueOn);
  assert.equal(corrective.deadline, 'OVERDUE');
  const overdueActions = await listSupplierCorrectiveActions(pool, manager, { deadline: 'OVERDUE' });
  assert.equal(overdueActions.actions[0].id, corrective.id);
  assert.ok(overdueActions.actions[0].daysUntilDue < 0);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, manager, { deadline: 'NO_DEADLINE' })).actions, []);
  await assert.rejects(listSupplierCorrectiveActions(pool, manager, { deadline: 'OPEN' }), { code: 'SUPPLIER_CORRECTIVE_INVALID_DEADLINE' });
  assert.equal(assignments.find(result => result.status === 'rejected').reason.code, 'SUPPLIER_CORRECTIVE_CONFLICT');
  assert.deepEqual((await listSupplierCorrectiveActions(pool, outsider)).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, actor('quality_operator'))).actions, []);
  assert.equal((await listSupplierCorrectiveActions(pool, operator)).actions[0].id, corrective.id);
  assert.equal((await listSupplierCorrectiveActions(pool, manager)).eligibleSamples.length, 0);
  const treat = (reference, user = operator) => transaction(pool, db => treatSupplierCorrectiveAction(db, user, corrective.id, {
    description: 'Tratativa documentada no recebimento', evidenceReference: reference,
  }));
  const decide = (decision, reviewer = manager) => transaction(pool, db => reviewSupplierCorrectiveAction(db, reviewer, corrective.id, {
    decision, reason: 'Parecer sobre a tratativa',
  }));
  await assert.rejects(treat('ACAO-01', actor('quality_operator')), { code: 'SUPPLIER_CORRECTIVE_ASSIGNMENT_REQUIRED' });
  assert.equal((await treat('ACAO-01')).status, 'PENDING_REVIEW');
  await assert.rejects(decide('approve', { ...manager, id: operator.id }), { code: 'SUPPLIER_CORRECTIVE_SEGREGATION' });
  assert.equal((await decide('rework')).status, 'REWORK');
  assert.equal((await listSupplierCorrectiveActions(pool, operator, { deadline: 'OVERDUE' })).actions[0].status, 'REWORK');
  assert.equal((await treat('ACAO-02')).status, 'PENDING_REVIEW');
  const decisions = await Promise.allSettled([decide('approve'), decide('approve')]);
  const closedAction = decisions.find(result => result.status === 'fulfilled').value;
  assert.equal(closedAction.status, 'CLOSED');
  assert.equal(closedAction.deadline, 'CLOSED');
  assert.equal(closedAction.daysUntilDue, null);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, manager, { deadline: 'OVERDUE' })).actions, []);
  assert.equal((await listSupplierCorrectiveActions(pool, manager, { deadline: 'CLOSED' })).actions[0].dueOn, proposedAction.dueOn);
  assert.deepEqual(closedAction.treatments.map(row => [row.revision, row.decision]), [[2, 'APPROVED'], [1, 'REWORK']]);
  assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'SUPPLIER_CORRECTIVE_BAD_STATE');
  const dossier = user => transaction(pool, db => getSupplierCorrectiveActionDossier(db, user, corrective.id), { consistentSnapshot: true });
  await assert.rejects(dossier(outsider), { code: 'SUPPLIER_CORRECTIVE_NOT_FOUND' });
  await assert.rejects(dossier(actor('quality_operator')), { code: 'SUPPLIER_CORRECTIVE_NOT_FOUND' });
  await assert.rejects(dossier(warehouse), { code: 'SUPPLIER_CORRECTIVE_ACCESS_DENIED' });
  const heldDossier = await dossier(operator);
  assert.equal(heldDossier.schemaVersion, 1);
  assert.equal(heldDossier.action.dueOn, proposedAction.dueOn);
  assert.deepEqual(heldDossier.action.treatments.map(row => [row.evidenceReference, row.decision]),
    [['ACAO-02', 'APPROVED'], ['ACAO-01', 'REWORK']]);
  assert.deepEqual([heldDossier.sample.id, heldDossier.sample.status, heldDossier.sample.sampleSize, heldDossier.sample.defectiveCount],
    [firstSample.id, 'REJECTED', '4', '2']);
  assert.equal(heldDossier.sample.reviewedBy, manager.id);
  assert.deepEqual([heldDossier.retention.status, heldDossier.retention.receiptId, heldDossier.retention.quantity], ['HELD', 'REC-01', '7']);
  await assert.rejects(pool.query('DELETE FROM erp_supplier_corrective_action WHERE id = $1', [corrective.id]));
  await assert.rejects(release(manager), { code: 'PURCHASE_QUARANTINE_SAMPLE_REQUIRED' });
  await assert.rejects(sample({ ...evidence, defectiveCount: 0 }), { code: 'PURCHASE_QUARANTINE_SAMPLE_REWORK_REQUIRED' });
  const newSample = await sample({ ...evidence, defectiveCount: 0, evidenceReference: 'AMOSTRA-02' });
  const pendingReviewReport = await listPurchaseQuarantineSamplingReport(pool, inspector);
  assert.deepEqual(pendingReviewReport.rows, [{ supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA',
    reviewedHolds: '1', sampleSize: '4', defectiveCount: '2', withinLimitHolds: '0', outsideLimitHolds: '1',
    approvedHolds: '0', rejectedHolds: '1', reinspectionCount: '0', outsideLimitAttempts: '1' }]);
  const concurrentReviews = await Promise.allSettled([review(newSample.id, 'approve'), review(newSample.id, 'approve')]);
  assert.equal(concurrentReviews.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(concurrentReviews.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_SAMPLE_ALREADY_REVIEWED');
  assert.equal((await listPurchaseQuarantines(pool, manager, id)).holds[0].status, 'HELD');
  const { samples } = await listPurchaseQuarantineSamples(pool, manager, id, hold.id);
  assert.deepEqual(samples.map(row => [row.revision, row.defectiveCount, row.status]), [[2, '0', 'APPROVED'], [1, '2', 'REJECTED']]);
  assert.deepEqual(await listPurchaseQuarantineSamplingReport(pool, manager, { sku: 'CAIXA', limit: '1' }), {
    rows: [{ supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA',
      reviewedHolds: '1', sampleSize: '4', defectiveCount: '0', withinLimitHolds: '1', outsideLimitHolds: '0',
      approvedHolds: '1', rejectedHolds: '0', reinspectionCount: '1', outsideLimitAttempts: '1' }], truncated: false,
  });
  assert.deepEqual(await listPurchaseQuarantineSamplingReport(pool, outsider), { rows: [], truncated: false });
  assert.deepEqual(await listPurchaseQuarantineSamplingReport(pool, manager, { sku: 'OUTRO' }), { rows: [], truncated: false });
  await assert.rejects(listPurchaseQuarantineSamplingReport(null, actor('requester')), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  await assert.rejects(listPurchaseQuarantineSamplingReport(null, manager, { limit: '101' }), { code: 'PURCHASE_QUARANTINE_INVALID_SAMPLING_FILTER' });
  await assert.rejects(pool.query('DELETE FROM erp_purchase_quarantine_sample_review WHERE sample_id = $1', [firstSample.id]));
  const released = await Promise.allSettled([release(manager), release(manager)]);
  assert.equal(released.find(result => result.status === 'fulfilled').value.status, 'RELEASED');
  assert.equal(released.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_ALREADY_RELEASED');
  assert.equal((await listPurchaseQuarantines(pool, manager, id)).holds[0].releasedBy, manager.id);
  const releasedDossier = await dossier(manager);
  assert.equal(releasedDossier.retention.status, 'RELEASED');
  assert.equal(releasedDossier.retention.releasedBy, manager.id);
  assert.deepEqual(releasedDossier.sample, heldDossier.sample);
  await assert.rejects(sample({ ...evidence, evidenceReference: 'AMOSTRA-03' }), { code: 'PURCHASE_QUARANTINE_ALREADY_RELEASED' });
  await assert.rejects(pool.query('DELETE FROM erp_purchase_quarantine_release WHERE hold_id = $1', [hold.id]));
  assert.equal((await reverse()).receipts[0].status, 'REVERSED');
  assert.deepEqual((await listPurchaseQuarantineSuppliers(pool, manager)).suppliers, [{
    supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA', heldQuantity: '0', releasedQuantity: '7',
    oldestOpenAt: null, oldestOpenDays: null,
  }]);
  assert.deepEqual(await listStock(pool, warehouse, { includeLotStock: true }), [{ sku: 'CAIXA', onHand: 10, reserved: 0 }]);
});
