import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createPurchaseStore, migrate, transaction } from '../platform/store.mjs';
import { listStock, moveStock } from '../platform/stock.mjs';
import { exportPurchaseQuarantineSamplingReport, listPurchaseQuarantineSamplingReport } from './purchase-quarantine-sampling-report.mjs';
import { exportSupplierCorrectiveActionSummary, listSupplierCorrectiveActionSummary } from './supplier-corrective-action-summary.mjs';
import { createSupplierCorrectiveAction, exportSupplierCorrectiveActions, getSupplierCorrectiveActionDossier, listSupplierCorrectiveActions, reviewSupplierCorrectiveAction,
  treatSupplierCorrectiveAction } from './supplier-corrective-actions.mjs';
import { createPurchaseQuarantine, createPurchaseQuarantineSample, exportPurchaseQuarantineRegistry, exportPurchaseQuarantineSampleDossier,
  listPurchaseQuarantineCandidates, listPurchaseQuarantineSamples,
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
  assert.deepEqual((await listSupplierCorrectiveActions(pool, manager, { assigneeId: operator.id })).eligibleSamples, [eligibleAction]);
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
  const byAssignee = await listSupplierCorrectiveActions(pool, manager, { assigneeId: operator.id, deadline: 'OVERDUE' });
  const queueFilters = { deadline: 'OVERDUE', assigneeId: operator.id, sku: corrective.sku.toLowerCase(), sampleId: firstSample.id.toUpperCase(),
    status: 'ASSIGNED', purchaseId: id.toUpperCase() };
  const scopedQueue = await listSupplierCorrectiveActions(pool, manager, queueFilters);
  assert.deepEqual(scopedQueue.actions.map(row => row.id), [corrective.id]);
  assert.deepEqual(await exportSupplierCorrectiveActions(pool, manager, queueFilters), {
    schemaVersion: 1, filters: { ...queueFilters, sku: corrective.sku, sampleId: firstSample.id, purchaseId: id },
    actions: scopedQueue.actions, businessDate: scopedQueue.businessDate, truncated: false,
  });
  assert.deepEqual((await exportSupplierCorrectiveActions(pool, outsider, queueFilters)).actions, []);
  assert.deepEqual((await exportSupplierCorrectiveActions(pool, actor('quality_operator'), queueFilters)).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, operator, { ...queueFilters, sku: 'INEXISTENTE' })).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, operator, { ...queueFilters, status: 'PENDING_REVIEW' })).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, operator, { ...queueFilters, purchaseId: randomUUID() })).actions, []);
  await assert.rejects(listSupplierCorrectiveActions(null, manager, { sampleId: `${firstSample.id}\n` }), { code: 'SUPPLIER_CORRECTIVE_INVALID_ID' });
  await assert.rejects(exportSupplierCorrectiveActions(null, manager, { status: 'ALL' }), { code: 'SUPPLIER_CORRECTIVE_INVALID_STATUS' });
  await assert.rejects(exportSupplierCorrectiveActions(null, manager, { purchaseId: 'COMPRA' }), { code: 'SUPPLIER_CORRECTIVE_INVALID_ID' });
  assert.deepEqual(byAssignee.actions.map(action => action.id), [corrective.id]);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, manager, { assigneeId: 'horizonte-mg-quality_operator' })).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, outsider, { assigneeId: operator.id })).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, actor('quality_operator'), { assigneeId: operator.id })).actions, []);
  assert.deepEqual((await listSupplierCorrectiveActions(pool, operator, { assigneeId: operator.id })).actions.map(action => action.id), [corrective.id]);
  await assert.rejects(listSupplierCorrectiveActions(pool, manager, { assigneeId: ' ' }), { code: 'SUPPLIER_CORRECTIVE_INVALID_ASSIGNEE' });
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
  assert.deepEqual((await listSupplierCorrectiveActions(pool, operator, { ...queueFilters, status: 'PENDING_REVIEW' })).actions.map(row => row.id),
    [corrective.id]);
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
  assert.deepEqual((await listPurchaseQuarantines(pool, manager, id, { status: 'HELD' })).holds.map(row => row.id), [hold.id]);
  assert.deepEqual(await listPurchaseQuarantines(pool, manager, id, { status: 'RELEASED' }), { holds: [], truncated: false });
  assert.deepEqual(await listPurchaseQuarantines(pool, outsider, undefined, { status: 'HELD' }), { holds: [], truncated: false });
  await assert.rejects(listPurchaseQuarantines(pool, outsider, id, { status: 'HELD' }), { code: 'PURCHASE_NOT_FOUND' });
  await assert.rejects(listPurchaseQuarantines(null, manager, undefined, { status: 'UNKNOWN' }), { code: 'PURCHASE_QUARANTINE_INVALID_STATUS' });
  const { samples } = await listPurchaseQuarantineSamples(pool, manager, id, hold.id);
  assert.deepEqual(samples.map(row => [row.revision, row.defectiveCount, row.status]), [[2, '0', 'APPROVED'], [1, '2', 'REJECTED']]);
  const sampleDossier = await exportPurchaseQuarantineSampleDossier(pool, manager, id, hold.id, newSample.id);
  assert.deepEqual(sampleDossier.sample, samples[0]);
  assert.deepEqual(sampleDossier.previous, samples[1]);
  assert.equal(sampleDossier.hold.receiptId, 'REC-01');
  assert.deepEqual(sampleDossier.comparison, { sampleSizeDelta: '0', maxDefectiveDelta: '0', defectiveCountDelta: '-2' });
  const originalDossier = await exportPurchaseQuarantineSampleDossier(pool, inspector, id, hold.id, firstSample.id);
  assert.equal(originalDossier.previous, null);
  assert.equal(originalDossier.comparison, null);
  await assert.rejects(exportPurchaseQuarantineSampleDossier(pool, outsider, id, hold.id, newSample.id), { code: 'PURCHASE_QUARANTINE_NOT_FOUND' });
  await assert.rejects(exportPurchaseQuarantineSampleDossier(pool, manager, id, hold.id, randomUUID()), { code: 'PURCHASE_QUARANTINE_SAMPLE_NOT_FOUND' });
  const currentSamplingReport = await listPurchaseQuarantineSamplingReport(pool, manager, { sku: 'CAIXA', limit: '1' });
  assert.deepEqual(currentSamplingReport, {
    rows: [{ supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA',
      reviewedHolds: '1', sampleSize: '4', defectiveCount: '0', withinLimitHolds: '1', outsideLimitHolds: '0',
      approvedHolds: '1', rejectedHolds: '0', reinspectionCount: '1', outsideLimitAttempts: '1' }], truncated: false,
  });
  assert.deepEqual(await exportPurchaseQuarantineSamplingReport(pool, manager, { sku: ' CAIXA ', limit: '1' }), {
    schemaVersion: 1, filters: { sku: 'CAIXA', limit: 1 }, ...currentSamplingReport,
  });
  assert.deepEqual(await exportPurchaseQuarantineSamplingReport(pool, outsider), {
    schemaVersion: 1, filters: { sku: null, limit: 100 }, rows: [], truncated: false,
  });
  await assert.rejects(exportPurchaseQuarantineSamplingReport(null, actor('requester')), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  await assert.rejects(exportPurchaseQuarantineSamplingReport(null, manager, { limit: '101' }), { code: 'PURCHASE_QUARANTINE_INVALID_SAMPLING_FILTER' });
  assert.deepEqual(await listPurchaseQuarantineSamplingReport(pool, outsider), { rows: [], truncated: false });
  assert.deepEqual(await listPurchaseQuarantineSamplingReport(pool, manager, { sku: 'OUTRO' }), { rows: [], truncated: false });
  await assert.rejects(listPurchaseQuarantineSamplingReport(null, actor('requester')), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  await assert.rejects(listPurchaseQuarantineSamplingReport(null, manager, { limit: '101' }), { code: 'PURCHASE_QUARANTINE_INVALID_SAMPLING_FILTER' });
  await assert.rejects(pool.query('DELETE FROM erp_purchase_quarantine_sample_review WHERE sample_id = $1', [firstSample.id]));
  const released = await Promise.allSettled([release(manager), release(manager)]);
  assert.equal(released.find(result => result.status === 'fulfilled').value.status, 'RELEASED');
  assert.equal(released.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_ALREADY_RELEASED');
  assert.equal((await listPurchaseQuarantines(pool, manager, id)).holds[0].releasedBy, manager.id);
  assert.deepEqual((await listPurchaseQuarantines(pool, manager, id, { status: 'RELEASED' })).holds.map(row => row.id), [hold.id]);
  assert.deepEqual(await listPurchaseQuarantines(pool, manager, id, { status: 'HELD' }), { holds: [], truncated: false });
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

  const { id: nextPurchase } = await run('requester', 'create', { supplier: 'Fornecedor sintético', items: [
    { sku: 'CAIXA', quantity: 4, unitPriceMinor: 500 }, { sku: 'ETIQUETA', quantity: 4, unitPriceMinor: 150 },
  ] });
  await run('requester', 'submit', {}, nextPurchase);
  await run('approver', 'approve', {}, nextPurchase);
  await run('warehouse', 'receive', { receiptId: 'REC-02', items: [{ sku: 'CAIXA', quantity: 4 }, { sku: 'ETIQUETA', quantity: 4 }] }, nextPurchase);
  async function rejectSample(sku, latestHold, reference) {
    const targetHold = latestHold ?? await transaction(pool, db => createPurchaseQuarantine(db, inspector, nextPurchase,
      { ...input, receiptId: 'REC-02', sku, quantity: 4 }));
    const rejected = await transaction(pool, db => createPurchaseQuarantineSample(db, inspector, nextPurchase, targetHold.id,
      { ...evidence, evidenceReference: reference }));
    await transaction(pool, db => reviewPurchaseQuarantineSample(db, manager, nextPurchase, targetHold.id, rejected.id,
      { decision: 'reject', reason: 'Conferência independente da nova evidência' }));
    return { targetHold, id: rejected.id };
  }
  const undated = await rejectSample('CAIXA', null, 'AMOSTRA-03');
  await assign(manager, { ...proposedAction, sampleId: undated.id, dueOn: null });
  await rejectSample('CAIXA', undated.targetHold, 'AMOSTRA-04');
  const overdue = await rejectSample('ETIQUETA', null, 'AMOSTRA-05');
  await assign(manager, { ...proposedAction, sampleId: overdue.id });

  const summary = await listSupplierCorrectiveActionSummary(pool, inspector);
  assert.equal(summary.businessDate, overdueActions.businessDate);
  assert.equal(summary.truncated, false);
  assert.deepEqual(summary.rows, [
    { supplierId: null, supplierName: 'Fornecedor sintético', sku: 'ETIQUETA', rejectedHolds: '1', repeatRejections: '0',
      rejectedSamples: '1', samplesWithoutAction: '0', openActions: '1', overdueActions: '1', dueTodayActions: '0',
      noDeadlineActions: '0', closedActions: '0', nextDueOn: proposedAction.dueOn },
    { supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA', rejectedHolds: '2', repeatRejections: '1',
      rejectedSamples: '3', samplesWithoutAction: '1', openActions: '1', overdueActions: '0', dueTodayActions: '0',
      noDeadlineActions: '1', closedActions: '1', nextDueOn: null },
  ]);
  assert.deepEqual(await listSupplierCorrectiveActionSummary(pool, actor('controller'), { limit: '1' }), {
    businessDate: summary.businessDate, rows: [summary.rows[0]], truncated: true,
  });
  assert.deepEqual((await listSupplierCorrectiveActionSummary(pool, manager, { sku: ' CAIXA ' })).rows, [summary.rows[1]]);
  assert.deepEqual((await listSupplierCorrectiveActionSummary(pool, outsider)).rows, []);
  await assert.rejects(listSupplierCorrectiveActionSummary(pool, operator), { code: 'SUPPLIER_CORRECTIVE_ACCESS_DENIED' });
  await assert.rejects(listSupplierCorrectiveActionSummary(pool, manager, { limit: '101' }),
    { code: 'SUPPLIER_CORRECTIVE_INVALID_SUMMARY_FILTER' });

  const limitedCsv = await exportSupplierCorrectiveActionSummary(pool, inspector, { limit: '1' });
  assert.equal(limitedCsv.truncated, true);
  assert.ok(limitedCsv.csv.startsWith('\uFEFFbusinessDate,truncated,supplierId,supplierName,sku,'));
  assert.deepEqual(limitedCsv.csv.split('\r\n').slice(1), [
    `"${summary.businessDate}","true","","Fornecedor sintético","ETIQUETA","1","0","1","0","1","1","0","0","0","${proposedAction.dueOn}"`,
    '',
  ]);
  const filteredCsv = await exportSupplierCorrectiveActionSummary(pool, manager, { sku: ' CAIXA ' });
  assert.match(filteredCsv.csv, /"Fornecedor sintético","CAIXA","2","1","3"/);
  assert.doesNotMatch(filteredCsv.csv, /ETIQUETA/);
  assert.equal((await exportSupplierCorrectiveActionSummary(pool, outsider)).csv.split('\r\n').length, 2);
  await assert.rejects(exportSupplierCorrectiveActionSummary(pool, operator), { code: 'SUPPLIER_CORRECTIVE_ACCESS_DENIED' });

  await pool.query(`INSERT INTO erp_purchase_quarantine
    (id,purchase_id,company_id,branch_id,receipt_id,sku,quantity,evidence_reference,reason,created_by,created_at)
    SELECT i, $1, 'horizonte', 'horizonte-sp', 'REC-01', 'CAIXA', 1, 'PAG-01', 'Amostra para paginação', $2,
      clock_timestamp() + interval '1 minute' FROM unnest($3::uuid[]) AS i`,
    [id, inspector.id, Array.from({ length: 101 }, () => randomUUID())]);
  const unfiltered = await listPurchaseQuarantines(pool, manager, id);
  assert.equal(unfiltered.truncated, true);
  assert.ok(!unfiltered.holds.some(row => row.id === hold.id));
  const releasedPage = await listPurchaseQuarantines(pool, manager, id, { status: 'RELEASED' });
  assert.ok(releasedPage.holds.some(row => row.id === hold.id));
  assert.equal(releasedPage.truncated, false);
  const releasedRegistry = await exportPurchaseQuarantineRegistry(pool, manager, id.toUpperCase(), { status: 'RELEASED' });
  const minimized = releasedPage.holds.map(({ id, purchaseId, sku, quantity, status, createdAt, releasedAt }) =>
    ({ id, purchaseId, sku, quantity, status, createdAt, releasedAt }));
  assert.deepEqual(releasedRegistry, { schemaVersion: 1, filters: { purchaseId: id, status: 'RELEASED' },
    holds: minimized, truncated: false });
  const selection = { sku: ' ETIQUETA ', receiptId: ' REC-02 ', status: 'HELD' };
  const selectedPage = await listPurchaseQuarantines(pool, manager, undefined, selection);
  assert.equal(selectedPage.truncated, false);
  assert.equal(selectedPage.holds.length, 1);
  const [selected] = selectedPage.holds;
  assert.equal(selected.purchaseId, nextPurchase);
  assert.equal(selected.receiptId, 'REC-02');
  assert.deepEqual(await exportPurchaseQuarantineRegistry(pool, manager, undefined, selection), {
    schemaVersion: 1, filters: { purchaseId: null, status: 'HELD', sku: 'ETIQUETA', receiptId: 'REC-02' }, truncated: false,
    holds: [{ id: selected.id, purchaseId: nextPurchase, sku: 'ETIQUETA', quantity: 4, status: 'HELD', createdAt: selected.createdAt, releasedAt: null }],
  });
  assert.deepEqual(await listPurchaseQuarantines(pool, manager, undefined, { ...selection, receiptId: 'REC-0' }), { holds: [], truncated: false });
  assert.deepEqual(await listPurchaseQuarantines(pool, outsider, undefined, selection), { holds: [], truncated: false });
  await assert.rejects(listPurchaseQuarantines(null, manager, undefined, { sku: ' ' }), { code: 'PURCHASE_QUARANTINE_INVALID_INPUT' });
  const activeRegistry = await exportPurchaseQuarantineRegistry(pool, manager, id, { status: 'HELD' });
  assert.equal(activeRegistry.truncated, true);
  assert.equal(activeRegistry.holds.length, 100);
  assert.ok(activeRegistry.holds.every(row => row.status === 'HELD' && row.quantity === 1 && row.releasedAt === null));
  assert.deepEqual(await exportPurchaseQuarantineRegistry(pool, outsider), {
    schemaVersion: 1, filters: { purchaseId: null, status: null }, holds: [], truncated: false,
  });
  await assert.rejects(exportPurchaseQuarantineRegistry(pool, outsider, id), { code: 'PURCHASE_NOT_FOUND' });
  await assert.rejects(exportPurchaseQuarantineRegistry(pool, operator), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  await assert.rejects(exportPurchaseQuarantineRegistry(pool, manager, id, { status: 'UNKNOWN' }), { code: 'PURCHASE_QUARANTINE_INVALID_STATUS' });
  await t.test('reconstitui a última amostra revisada e as reinspeções até o fim da data em UTC', async () => {
    const [historicalHold, rejectedSample, approvedSample] = Array.from({ length: 3 }, () => randomUUID());
    await pool.query(`INSERT INTO erp_purchase_quarantine
      (id, purchase_id, company_id, branch_id, receipt_id, sku, quantity, evidence_reference, reason, created_by, created_at)
      VALUES ($1, $2, 'horizonte', 'horizonte-sp', 'REC-01', 'CAIXA', 4, 'HIST-01', 'Retenção de teste', $3, '2000-01-01T00:00:00Z')`,
    [historicalHold, id, inspector.id]);
    await pool.query(`INSERT INTO erp_purchase_quarantine_sample
      (id, hold_id, revision, sample_size, max_defective, defective_count, method, evidence_reference, created_by, created_at)
      VALUES ($1, $3, 1, 3, 0, 1, 'Inspeção de teste', 'HIST-01', $4, '2000-01-01T20:00:00Z'),
             ($2, $3, 2, 4, 0, 0, 'Reinspeção de teste', 'HIST-02', $4, '2000-01-01T23:59:59.999999Z')`,
    [rejectedSample, approvedSample, historicalHold, inspector.id]);
    await pool.query(`INSERT INTO erp_purchase_quarantine_sample_review
      (sample_id, created_by, decision, reason, reviewed_by, reviewed_at)
      VALUES ($1, $3, 'REJECTED', 'Parecer inicial', $4, '2000-01-01T23:59:59.999998Z'),
             ($2, $3, 'APPROVED', 'Parecer de reinspeção', $4, '2000-01-02T00:00:00Z')`,
    [rejectedSample, approvedSample, inspector.id, manager.id]);
    const filters = { sku: 'CAIXA', asOf: '2000-01-01' };
    const historic = await listPurchaseQuarantineSamplingReport(pool, manager, filters);
    assert.deepEqual(historic, { asOf: filters.asOf, truncated: false, rows: [{
      supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA', reviewedHolds: '1', sampleSize: '3', defectiveCount: '1',
      withinLimitHolds: '0', outsideLimitHolds: '1', approvedHolds: '0', rejectedHolds: '1', reinspectionCount: '0', outsideLimitAttempts: '1',
    }] });
    assert.deepEqual(await exportPurchaseQuarantineSamplingReport(pool, manager, filters), {
      schemaVersion: 1, filters: { ...filters, limit: 100 }, ...historic,
    });
    const nextDay = await listPurchaseQuarantineSamplingReport(pool, manager, { ...filters, asOf: '2000-01-02' });
    assert.deepEqual(nextDay.rows, [{ ...historic.rows[0], sampleSize: '4', defectiveCount: '0', withinLimitHolds: '1',
      outsideLimitHolds: '0', approvedHolds: '1', rejectedHolds: '0', reinspectionCount: '1' }]);
    assert.deepEqual((await listPurchaseQuarantineSamplingReport(pool, outsider, filters)).rows, []);
    await assert.rejects(listPurchaseQuarantineSamplingReport(null, manager, { ...filters, asOf: '2000-02-30' }),
      { code: 'PURCHASE_QUARANTINE_INVALID_SAMPLING_CUTOFF' });
    await pool.query(`INSERT INTO erp_purchase_quarantine_release (hold_id, created_by, released_by, released_at, release_reason)
      VALUES ($1, $2, $3, '2000-01-02T00:00:01Z', 'Liberação de teste')`, [historicalHold, inspector.id, manager.id]);
    const sampleCutoff = { asOf: filters.asOf };
    const historicalSamples = await listPurchaseQuarantineSamples(pool, manager, id, historicalHold, sampleCutoff);
    assert.deepEqual(historicalSamples.samples.map(row => [row.id, row.status, row.reviewReason]), [
      [approvedSample, 'PENDING', null], [rejectedSample, 'REJECTED', 'Parecer inicial'],
    ]);
    assert.equal(historicalSamples.asOf, filters.asOf);
    const historicalDossier = await exportPurchaseQuarantineSampleDossier(pool, manager, id, historicalHold, approvedSample, sampleCutoff);
    assert.deepEqual(historicalDossier.sample, historicalSamples.samples[0]);
    assert.deepEqual(historicalDossier.previous, historicalSamples.samples[1]);
    assert.deepEqual(historicalDossier.comparison, { sampleSizeDelta: '1', maxDefectiveDelta: '0', defectiveCountDelta: '-1' });
    assert.equal(historicalDossier.hold.status, 'HELD');
    assert.equal(historicalDossier.hold.releasedAt, null);
    assert.equal(historicalDossier.asOf, filters.asOf);
    const released = await exportPurchaseQuarantineSampleDossier(pool, manager, id, historicalHold, approvedSample, { asOf: '2000-01-02' });
    assert.equal(released.sample.status, 'APPROVED');
    assert.equal(released.hold.status, 'RELEASED');
    await assert.rejects(listPurchaseQuarantineSamples(pool, manager, id, historicalHold, { asOf: '1999-12-31' }),
      { code: 'PURCHASE_QUARANTINE_NOT_FOUND' });
    await assert.rejects(listPurchaseQuarantineSamples(pool, outsider, id, historicalHold, sampleCutoff),
      { code: 'PURCHASE_QUARANTINE_NOT_FOUND' });
    await assert.rejects(exportPurchaseQuarantineSampleDossier(pool, manager, id, historicalHold, approvedSample, { asOf: '2000-02-30' }),
      { code: 'PURCHASE_QUARANTINE_INVALID_SAMPLE_CUTOFF' });
  });
});

test('resumo CSV preserva delimitadores e neutraliza fórmulas em identificadores e texto', async () => {
  const db = { query: async () => ({ rows: [{
    businessDate: '2026-12-20', supplierId: '+1', supplierName: '  =linha,"amostra"\r\nseguinte', sku: '\t@item',
  }] }) };
  const { csv } = await exportSupplierCorrectiveActionSummary(db, {
    id: 'controlador', role: 'controller', companyId: 'empresa', branchId: 'filial',
  });
  assert.ok(csv.includes(`"'+1","'  =linha,""amostra""\r\nseguinte","'\t@item"`));
});
