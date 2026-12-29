import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { actOnBillOfMaterials, createBillOfMaterials } from '../manufacturing/index.mjs';
import { transaction } from '../platform/store.mjs';
import { listStock, moveStock } from '../platform/stock.mjs';
import { actOnProductionOrder, createProductionOrder } from '../production/index.mjs';
import { assignCorrectiveTreatment, compareInspectionSpecification, exportQualityInspections, getInspection, listInspectableOrders, listInspectionPage, listInspections,
  previewInspection, readInspectionSpecificationUsage, recordInspection, resolveCorrectiveTreatment, verifyCorrectiveTreatment } from './index.mjs';
import { actOnQualitySpecification, createQualitySpecification, exportQualitySpecifications, listQualitySpecifications,
  readQualitySpecificationDossier } from './specifications.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const summaryOfInspection = row => [{ result: row.result, treatmentStatus: row.treatment?.status ?? null, inspectionCount: '1',
  inspectedQuantity: String(row.inspectedQuantity), defectiveQuantity: String(row.defectiveQuantity), oldestInspectedAt: row.inspectedAt.toISOString() }];
test('inspeção de ordem concluída, tratamento auditável e isolamento por filial', { skip: !url }, async t => {
  const schema = `erp_quality_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../accounting/004-accounting.sql', '../master-data/005-master-data.sql', '../manufacturing/010-bills-of-materials.sql',
    '../production/011-production-orders.sql', './012-quality.sql', '../production/039-production-reports.sql',
    './043-quality-specifications.sql', '../production/044-production-loss.sql', '../production/048-production-loss-reversal.sql',
    '../manufacturing/050-manufacturing-routings.sql', '../production/061-production-output-lots.sql',
    '../production/062-production-lot-stock.sql', '../production/065-sales-production-lots.sql', '../production/068-sales-lot-returns.sql',
    '../inventory/073-stock-transfers.sql', '../inventory/076-stock-transfer-receipts.sql', '../inventory/082-transferred-lot-custody.sql',
    '../production/138-production-output-reversals.sql', './140-quality-treatment-event-cutoff.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');
    INSERT INTO erp_product (company_id, sku, name, unit) SELECT 'co', s, s, 'UN' FROM unnest(ARRAY['AA','BB']) AS s;`);
  const actor = (role, id = role) => ({ companyId: 'co', branchId: 'main', role, id });
  const planner = actor('manufacturing_planner');
  const manufacturer = actor('manufacturing_manager');
  const producer = actor('production_operator');
  const inspector = actor('quality_inspector');
  const manager = actor('quality_manager');
  const owner = actor('quality_operator', 'owner');
  const alternate = actor('quality_operator', 'alternate');
  const other = { ...inspector, branchId: 'other' };
  const external = { ...inspector, companyId: 'external' };
  const reason = 'Ensaio controlado de qualidade';
  const bill = await transaction(db, client => createBillOfMaterials(client, planner, { sku: 'AA', components: [{ sku: 'BB', quantity: 1 }] }));
  await transaction(db, client => actOnBillOfMaterials(client, manufacturer, bill.id, 'activate', { reason }));
  await transaction(db, client => moveStock(client, planner, 'fixture', randomUUID(), new Map([['BB', { onHand: 30, reserved: 0 }]])));
  const open = amount => transaction(db, client => createProductionOrder(client, planner, { sku: 'AA', quantity: amount }));
  async function complete(order) {
    await transaction(db, client => actOnProductionOrder(client, manufacturer, order.id, 'release', { reason }));
    await transaction(db, client => actOnProductionOrder(client, producer, order.id, 'complete', { reason }));
  }
  const first = await open(10);
  const second = await open(5);
  const record = (actor, id, values = {}) => transaction(db, client =>
    recordInspection(client, actor, { productionOrderId: id, inspectedQuantity: 5, defectiveQuantity: 1, ...values }));
  const simulate = (actor, id, values = {}) => transaction(db, client =>
    previewInspection(client, actor, { productionOrderId: id, inspectedQuantity: 5, defectiveQuantity: 1, ...values }));
  await assert.rejects(record(inspector, first.id), { code: 'QUALITY_ORDER_NOT_COMPLETED' });
  await complete(first);
  await complete(second);
  assert.equal((await listInspectableOrders(db, inspector)).length, 2);
  assert.deepEqual(await listInspectableOrders(db, other), []);
  assert.deepEqual(await listInspectableOrders(db, external), []);
  await assert.rejects(listInspectableOrders(db, manufacturer), { code: 'QUALITY_ACCESS_DENIED' });
  await assert.rejects(record(other, first.id), { code: 'QUALITY_ORDER_NOT_FOUND' });
  await assert.rejects(record(inspector, first.id, { inspectedQuantity: 11 }), { code: 'INVALID_INSPECTION_QUANTITY' });
  await assert.rejects(record(inspector, first.id, { defectiveQuantity: 6 }), { code: 'INVALID_INSPECTION_QUANTITY' });
  await assert.rejects(record({ ...inspector, id: producer.id }, first.id), { code: 'QUALITY_INDEPENDENCE_REQUIRED' });

  const stockBefore = await listStock(db, planner);
  await assert.rejects(simulate(other, first.id), { code: 'QUALITY_ORDER_NOT_FOUND' });
  await assert.rejects(simulate(manager, first.id), { code: 'QUALITY_ACCESS_DENIED' });
  const simulatedFailure = await simulate(inspector, first.id);
  assert.deepEqual(simulatedFailure, { schemaVersion: 1, productionOrderId: first.id, sku: 'AA', producedQuantity: 10,
    inspectedQuantity: 5, defectiveQuantity: 1, specification: null, minSampleQuantity: 1, maxDefectiveQuantity: 0,
    result: 'FAIL', opensCorrectiveTreatment: true });
  assert.deepEqual(await listInspections(db, inspector), []);
  await db.query("ALTER TABLE erp_quality_inspection ALTER COLUMN inspected_at SET DEFAULT (statement_timestamp() - interval '36 hours')");
  const raced = await Promise.allSettled([record(inspector, first.id), record(inspector, first.id)]);
  await db.query('ALTER TABLE erp_quality_inspection ALTER COLUMN inspected_at SET DEFAULT clock_timestamp()');
  const tested = raced.find(result => result.status === 'fulfilled').value;
  assert.equal(raced.find(result => result.status === 'rejected').reason.code, 'QUALITY_DUPLICATE_INSPECTION');
  assert.equal(tested.result, 'FAIL');
  assert.equal(tested.producedQuantity, 10);
  assert.equal(tested.treatment.status, 'OPEN');
  assert.equal(tested.treatment.pendingDays, 1);
  assert.equal(tested.treatment.assignedDays, null);
  assert.deepEqual(await listInspections(db, inspector, { assignedDays: '0' }), []);
  await assert.rejects(listInspections(null, inspector, { assignedDays: '-1' }), { code: 'INVALID_QUALITY_ASSIGNED_DAYS' });
  const firstDay = tested.inspectedAt.toISOString().slice(0, 10);
  const usageAtFailure = await readInspectionSpecificationUsage(db, inspector, { inspectedFrom: firstDay, inspectedTo: firstDay });
  assert.deepEqual(usageAtFailure.summary, { inspectionCount: '1', failedInspectionCount: '1', inspectedQuantity: '5',
    defectiveQuantity: '1', pendingTreatmentCount: '1', groupCount: '1' });
  assert.deepEqual((await listInspections(db, inspector, { pendingDays: '0' })).map(row => row.id), [tested.id]);
  await assert.rejects(listInspections(null, inspector, { pendingDays: '-1' }), { code: 'INVALID_QUALITY_PENDING_DAYS' });
  const pendingSelection = { pendingDays: '1', limit: '1' };
  const pendingPage = await listInspectionPage(db, inspector, pendingSelection);
  assert.deepEqual(pendingPage.inspections.map(row => [row.id, row.treatment.pendingDays]), [[tested.id, 1]]);
  assert.deepEqual(pendingPage.summary, summaryOfInspection(pendingPage.inspections[0]));
  assert.deepEqual(await exportQualityInspections(db, inspector, pendingSelection), {
    schemaVersion: 1, filters: { productionOrderId: null, result: null, pendingDays: 1, limit: 1 }, ...pendingPage,
  });
  assert.deepEqual(await listInspections(db, inspector, { pendingDays: '2' }), []);
  assert.deepEqual(await listInspections(db, other, pendingSelection), []);
  const latePending = { targetResolutionHours: '24', resolutionTargetStatus: 'PENDING_OVERDUE', limit: '1' };
  const latePendingPage = await listInspectionPage(db, inspector, latePending);
  assert.deepEqual(latePendingPage.inspections.map(row => [row.id, row.treatment.resolutionTargetStatus]),
    [[tested.id, 'PENDING_OVERDUE']]);
  assert.deepEqual(latePendingPage.resolutionTargetSummary, {
    pendingOnTimeCount: '0', pendingOverdueCount: '1', resolvedOnTimeCount: '0', resolvedLateCount: '0',
  });
  const onTimePending = await listInspectionPage(db, inspector, { targetResolutionHours: '48' });
  assert.equal(onTimePending.inspections[0].treatment.resolutionTargetStatus, 'PENDING_ON_TIME');
  assert.deepEqual(await exportQualityInspections(db, inspector, latePending), {
    schemaVersion: 1, filters: { ...latePending, productionOrderId: null, result: null, limit: 1, targetResolutionHours: 24 },
    ...latePendingPage,
  });
  assert.deepEqual((await listInspectionPage(db, other, latePending)).inspections, []);
  await assert.rejects(simulate(inspector, first.id), { code: 'QUALITY_DUPLICATE_INSPECTION' });
  assert.deepEqual((await listInspections(db, inspector, { treatmentStatus: 'OPEN', sku: ' AA ' })).map(row => row.id), [tested.id]);
  assert.deepEqual(await listInspections(db, inspector, { treatmentStatus: 'OPEN', sku: 'A' }), []);
  assert.deepEqual(await listInspectableOrders(db, inspector), [{ id: second.id, sku: 'AA', producedQuantity: 5, specification: null }]);
  await assert.rejects(getInspection(db, other, tested.id), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
  assert.deepEqual(await listInspections(db, external), []);
  assert.deepEqual((await listInspections(db, inspector, { productionOrderId: first.id })).map(row => row.id), [tested.id]);

  const assign = (actor, candidate) => transaction(db, client =>
    assignCorrectiveTreatment(client, actor, { inspectionId: tested.id, ownerId: candidate.id, actionPlan: 'Rever o procedimento' }));
  const resolve = actor => transaction(db, client =>
    resolveCorrectiveTreatment(client, actor, { inspectionId: tested.id, resolution: 'Registo interno da ação corretiva' }));
  const diagnose = async actor => (await verifyCorrectiveTreatment(db, actor, tested.id, { treatmentActions: '1' })).treatmentActions;
  const allowed = { allowed: true, blocker: null };
  const blocked = blocker => ({ allowed: false, blocker });
  assert.deepEqual(await diagnose(manager), { assign: allowed, resolve: blocked('QUALITY_TREATMENT_NOT_ASSIGNED') });
  assert.deepEqual(await diagnose(inspector), { assign: blocked('QUALITY_ACCESS_DENIED'), resolve: blocked('QUALITY_ACCESS_DENIED') });
  await assert.rejects(diagnose(other), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
  await assert.rejects(verifyCorrectiveTreatment(db, manager, tested.id, { treatmentActions: '0' }), { code: 'INVALID_QUALITY_TREATMENT_ACTIONS' });
  await assert.rejects(resolve(owner), { code: 'QUALITY_TREATMENT_NOT_ASSIGNED' });
  const unassigned = await listInspectionPage(db, inspector, { assignmentScope: 'UNASSIGNED' });
  assert.deepEqual(unassigned.inspections.map(row => [row.id, row.treatment.assignmentCount]), [[tested.id, '0']]);
  assert.deepEqual(unassigned.assignmentSummary, { unassignedCount: '1', assignedOnceCount: '0', reassignedCount: '0' });
  await assert.rejects(assign(inspector, owner), { code: 'QUALITY_ACCESS_DENIED' });
  await assert.rejects(assign({ ...manager, branchId: other.branchId }, owner), { code: 'QUALITY_TREATMENT_NOT_FOUND' });
  const assigned = await assign(manager, owner);
  assert.equal(assigned.treatment.status, 'ASSIGNED');
  assert.deepEqual(await diagnose(manager), { assign: allowed, resolve: blocked('QUALITY_TREATMENT_OWNER_REQUIRED') });
  assert.deepEqual(await diagnose(owner), { assign: blocked('QUALITY_ACCESS_DENIED'), resolve: allowed });
  assert.equal(assigned.treatment.pendingDays, 1);
  assert.equal(assigned.treatment.assignedDays, 0);
  const assignedOnce = await listInspectionPage(db, inspector, { assignmentScope: 'ASSIGNED_ONCE' });
  assert.deepEqual(assignedOnce.inspections.map(row => [row.id, row.treatment.assignmentCount]), [[tested.id, '1']]);
  assert.deepEqual(await listInspections(db, inspector, { assignedDays: '1' }), []);
  assert.deepEqual((await listInspections(db, inspector, { treatmentStatus: 'ASSIGNED', result: 'FAIL' })).map(row => row.id), [tested.id]);
  assert.deepEqual((await listInspections(db, inspector, { treatmentOwnerId: owner.id, treatmentStatus: 'ASSIGNED' })).map(row => row.id), [tested.id]);
  assert.deepEqual(await listInspections(db, other, { treatmentOwnerId: owner.id }), []);
  assert.deepEqual(await listInspections(db, inspector, { treatmentStatus: 'OPEN' }), []);
  await assert.rejects(resolve(manager), { code: 'QUALITY_TREATMENT_OWNER_REQUIRED' });
  await db.query(`UPDATE erp_quality_treatment SET assigned_at = statement_timestamp() - interval '30 hours' WHERE inspection_id = $1`, [tested.id]);
  const agedAssignment = { assignedDays: '1', treatmentOwnerId: owner.id, limit: '1' };
  const agedPage = await listInspectionPage(db, inspector, agedAssignment);
  assert.deepEqual(agedPage.inspections.map(row => [row.id, row.treatment.assignedDays]), [[tested.id, 1]]);
  assert.deepEqual(agedPage.summary, summaryOfInspection(agedPage.inspections[0]));
  assert.deepEqual(await exportQualityInspections(db, inspector, agedAssignment), {
    schemaVersion: 1, filters: { productionOrderId: null, result: null, assignedDays: 1, treatmentOwnerId: owner.id, limit: 1 }, ...agedPage,
  });
  assert.deepEqual(await listInspections(db, other, agedAssignment), []);
  const oldAssignmentDay = agedPage.inspections[0].treatment.assignedAt.toISOString().slice(0, 10);
  const assignedWindow = { assignedFrom: oldAssignmentDay, assignedTo: oldAssignmentDay, limit: '1' };
  const assignedPage = await listInspectionPage(db, inspector, assignedWindow);
  assert.deepEqual(assignedPage.inspections.map(row => row.id), [tested.id]);
  assert.deepEqual(assignedPage.summary, agedPage.summary);
  assert.deepEqual(await exportQualityInspections(db, inspector, assignedWindow), {
    schemaVersion: 1, filters: { ...assignedWindow, productionOrderId: null, result: null, limit: 1 }, ...assignedPage,
  });
  assert.deepEqual(await listInspections(db, other, assignedWindow), []);
  const reassigned = await assign(manager, alternate);
  assert.equal(reassigned.treatment.assignedDays, 0);
  assert.equal(reassigned.treatment.pendingDays, 1);
  assert.deepEqual(await listInspections(db, inspector, assignedWindow), []);
  assert.deepEqual(await listInspections(db, inspector, { assignedDays: '1', treatmentOwnerId: alternate.id }), []);
  assert.deepEqual(await listInspections(db, inspector, { treatmentOwnerId: owner.id }), []);
  await assert.rejects(resolve(owner), { code: 'QUALITY_TREATMENT_OWNER_REQUIRED' });
  const resolved = await resolve(alternate);
  assert.equal(resolved.treatment.status, 'RESOLVED');
  assert.deepEqual(await diagnose(manager), { assign: blocked('QUALITY_TREATMENT_RESOLVED'), resolve: blocked('QUALITY_TREATMENT_NOT_ASSIGNED') });
  assert.equal(resolved.treatment.pendingDays, null);
  assert.equal(resolved.treatment.assignedDays, null);
  assert.deepEqual(await listInspections(db, inspector, { pendingDays: '0' }), []);
  assert.deepEqual(await listInspections(db, inspector, { assignedDays: '0' }), []);
  assert.equal(resolved.treatment.resolvedBy, alternate.id);
  assert.equal(resolved.result, 'FAIL');
  const lastAssignmentDay = resolved.treatment.assignedAt.toISOString().slice(0, 10);
  assert.deepEqual((await listInspections(db, inspector, { assignedFrom: lastAssignmentDay, assignedTo: lastAssignmentDay,
    treatmentStatus: 'RESOLVED' })).map(row => row.id), [tested.id]);
  await assert.rejects(listInspections(null, inspector, { assignedFrom: lastAssignmentDay, assignedTo: oldAssignmentDay }),
    { code: 'INVALID_QUALITY_ASSIGNMENT_WINDOW' });
  assert.deepEqual(resolved.treatmentHistory.map(event => event.action), ['OPEN', 'ASSIGN', 'ASSIGN', 'RESOLVE']);
  const { rows: [transitionClock] } = await db.query(`SELECT
    (SELECT occurred_at FROM erp_quality_treatment_event WHERE inspection_id = i.id AND action = 'OPEN') = i.inspected_at AS opened,
    (SELECT occurred_at FROM erp_quality_treatment_event WHERE inspection_id = i.id AND action = 'ASSIGN' ORDER BY id DESC LIMIT 1)
      = t.assigned_at AS assigned,
    (SELECT occurred_at FROM erp_quality_treatment_event WHERE inspection_id = i.id AND action = 'RESOLVE') = t.resolved_at AS resolved
    FROM erp_quality_inspection i JOIN erp_quality_treatment t ON t.inspection_id = i.id WHERE i.id = $1`, [tested.id]);
  assert.deepEqual(transitionClock, { opened: true, assigned: true, resolved: true });
  const reassignmentSelection = { assignmentScope: 'REASSIGNED', treatmentStatus: 'RESOLVED', limit: '1' };
  const reassignmentPage = await listInspectionPage(db, inspector, reassignmentSelection);
  assert.deepEqual(reassignmentPage.inspections.map(row => [row.id, row.treatment.assignmentCount]), [[tested.id, '2']]);
  assert.deepEqual(reassignmentPage.assignmentSummary, { unassignedCount: '0', assignedOnceCount: '0', reassignedCount: '1' });
  assert.deepEqual(await exportQualityInspections(db, inspector, reassignmentSelection), {
    schemaVersion: 1, filters: { ...reassignmentSelection, productionOrderId: null, result: null, limit: 1 }, ...reassignmentPage,
  });
  const wrongScope = await listInspectionPage(db, inspector, { ...reassignmentSelection, assignmentScope: 'UNASSIGNED' });
  assert.deepEqual(wrongScope.inspections, []);
  assert.deepEqual(wrongScope.assignmentSummary, reassignmentPage.assignmentSummary);
  const otherScope = await listInspectionPage(db, other, reassignmentSelection);
  assert.deepEqual(otherScope.assignmentSummary, { unassignedCount: '0', assignedOnceCount: '0', reassignedCount: '0' });
  await assert.rejects(listInspectionPage(null, inspector, { assignmentScope: 'UNKNOWN' }), { code: 'INVALID_QUALITY_ASSIGNMENT_SCOPE' });
  const resolvedDay = resolved.treatment.resolvedAt.toISOString().slice(0, 10);
  const nextDay = new Date(Date.parse(resolvedDay) + 86_400_000).toISOString().slice(0, 10);
  const resolvedSelection = { resolvedFrom: resolvedDay, resolvedTo: resolvedDay, limit: '1' };
  const resolvedPage = await listInspectionPage(db, inspector, resolvedSelection);
  assert.deepEqual(resolvedPage.inspections.map(row => row.id), [tested.id]);
  assert.equal(resolvedPage.summary[0].inspectionCount, '1');
  assert.equal(resolvedPage.summary[0].treatmentStatus, 'RESOLVED');
  assert.deepEqual(await exportQualityInspections(db, inspector, resolvedSelection), {
    schemaVersion: 1, filters: { ...resolvedSelection, productionOrderId: null, result: null, limit: 1 }, ...resolvedPage,
  });
  const timedResolution = { ...resolvedSelection, minResolutionHours: '36' };
  const timedPage = await listInspectionPage(db, inspector, timedResolution);
  assert.deepEqual(timedPage.inspections.map(row => [row.id, row.treatment.resolutionHours]), [[tested.id, '36']]);
  assert.deepEqual(timedPage.summary, [{ ...resolvedPage.summary[0], maxResolutionHours: '36' }]);
  assert.deepEqual(await exportQualityInspections(db, inspector, timedResolution), {
    schemaVersion: 1, filters: { ...timedResolution, productionOrderId: null, result: null, limit: 1, minResolutionHours: 36 }, ...timedPage,
  });
  assert.deepEqual((await listInspectionPage(db, other, timedResolution)).inspections, []);
  assert.deepEqual((await listInspectionPage(db, inspector, { ...timedResolution, minResolutionHours: '37' })).inspections, []);
  const maximumOnly = { ...resolvedSelection, maxResolutionHours: '36' };
  assert.deepEqual(await listInspectionPage(db, inspector, maximumOnly), timedPage);
  assert.deepEqual(await exportQualityInspections(db, inspector, { ...timedResolution, maxResolutionHours: '36' }), {
    schemaVersion: 1, filters: { ...timedResolution, productionOrderId: null, result: null, limit: 1,
      minResolutionHours: 36, maxResolutionHours: 36 }, ...timedPage,
  });
  assert.deepEqual((await listInspectionPage(db, inspector, { ...resolvedSelection, maxResolutionHours: '35' })).inspections, []);
  await assert.rejects(listInspectionPage(null, inspector, { minResolutionHours: '36', maxResolutionHours: '35' }),
    { code: 'INVALID_QUALITY_RESOLUTION_HOURS' });
  for (const maxResolutionHours of ['-1', '87601', '36\n']) {
    await assert.rejects(listInspectionPage(null, inspector, { maxResolutionHours }), { code: 'INVALID_QUALITY_RESOLUTION_HOURS' });
  }
  await assert.rejects(listInspectionPage(null, inspector, { minResolutionHours: '1.5' }), { code: 'INVALID_QUALITY_RESOLUTION_HOURS' });
  const lateResolution = await listInspectionPage(db, inspector, { ...timedResolution, targetResolutionHours: '36' });
  assert.equal(lateResolution.inspections[0].treatment.resolutionTargetStatus, 'RESOLVED_LATE');
  assert.deepEqual(lateResolution.resolutionTargetSummary, {
    pendingOnTimeCount: '0', pendingOverdueCount: '0', resolvedOnTimeCount: '0', resolvedLateCount: '1',
  });
  const onTimeResolution = await listInspectionPage(db, inspector, { ...timedResolution, targetResolutionHours: '48' });
  assert.equal(onTimeResolution.inspections[0].treatment.resolutionTargetStatus, 'RESOLVED_ON_TIME');
  await assert.rejects(listInspectionPage(null, inspector, { resolutionTargetStatus: 'RESOLVED_LATE' }),
    { code: 'INVALID_QUALITY_RESOLUTION_TARGET_STATUS' });
  await assert.rejects(listInspectionPage(null, inspector, { targetResolutionHours: '1.5' }),
    { code: 'INVALID_QUALITY_RESOLUTION_TARGET' });
  assert.deepEqual(await listInspections(db, inspector, { resolvedFrom: nextDay }), []);
  assert.deepEqual(await listInspections(db, other, { resolvedTo: resolvedDay }), []);
  await assert.rejects(listInspections(null, inspector, { resolvedFrom: nextDay, resolvedTo: resolvedDay }),
    { code: 'INVALID_QUALITY_RESOLUTION_WINDOW' });
  await t.test('verifica as transições e confronta os responsáveis e registros com o tratamento atual', async () => {
    const evidence = await verifyCorrectiveTreatment(db, inspector, tested.id);
    assert.equal(evidence.status, 'RESOLVED');
    assert.equal(evidence.assignmentCount, 2);
    const elapsed = Date.parse(resolved.treatmentHistory.at(-1).occurredAt) - Date.parse(resolved.treatmentHistory[0].occurredAt);
    assert.equal(evidence.minutesToResolve, Math.floor(elapsed / 60000));
    assert.deepEqual(evidence.issues, []);
    assert.deepEqual(evidence.events, resolved.treatmentHistory);
    await assert.rejects(verifyCorrectiveTreatment(db, manufacturer, tested.id), { code: 'QUALITY_ACCESS_DENIED' });
    await assert.rejects(verifyCorrectiveTreatment(db, other, tested.id), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
    await assert.rejects(verifyCorrectiveTreatment(db, external, tested.id), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
    await transaction(db, async client => {
      await client.query('SAVEPOINT treatment_evidence_fixture');
      await client.query("DELETE FROM erp_quality_treatment_event WHERE inspection_id = $1 AND action = 'OPEN'", [tested.id]);
      await client.query("UPDATE erp_quality_treatment SET resolution = 'Evidência divergente' WHERE inspection_id = $1", [tested.id]);
      const inconsistent = await verifyCorrectiveTreatment(client, manager, tested.id);
      assert.deepEqual(inconsistent.issues, ['UNEXPECTED_TRANSITION', 'RESOLUTION_SNAPSHOT_MISMATCH']);
      assert.equal(inconsistent.minutesToResolve, null);
      await client.query('ROLLBACK TO SAVEPOINT treatment_evidence_fixture');
    });
  });
  await assert.rejects(assign(manager, owner), { code: 'QUALITY_TREATMENT_RESOLVED' });

  const passed = await record(inspector, second.id, { defectiveQuantity: 0 });
  assert.equal(passed.result, 'PASS');
  assert.equal(passed.treatment, null);
  assert.deepEqual(passed.treatmentHistory, []);
  assert.deepEqual(await listStock(db, planner), stockBefore);

  await t.test('reconstrói a fila no fim da data UTC e mantém paginação e exportação no corte', async () => {
    await transaction(db, async client => {
      await client.query('SAVEPOINT historical_quality_fixture');
      await client.query('ALTER TABLE erp_quality_inspection DISABLE TRIGGER erp_quality_inspection_append_only');
      await client.query(`UPDATE erp_quality_inspection SET inspected_at =
        CASE WHEN id = $1 THEN '2024-04-01 12:00Z'::timestamptz ELSE '2024-04-03 12:00Z'::timestamptz END
        WHERE id IN ($1, $2)`, [tested.id, passed.id]);
      await client.query('ALTER TABLE erp_quality_inspection ENABLE TRIGGER erp_quality_inspection_append_only');
      await client.query(`WITH ordered AS (
        SELECT id, row_number() OVER (ORDER BY id) AS position FROM erp_quality_treatment_event WHERE inspection_id = $1
      )
      UPDATE erp_quality_treatment_event e SET occurred_at = CASE position
        WHEN 1 THEN '2024-04-01 12:00Z'::timestamptz
        WHEN 2 THEN '2024-04-02 23:59:59.999999Z'::timestamptz
        WHEN 3 THEN '2024-04-03 00:00Z'::timestamptz
        ELSE '2024-04-04 00:00Z'::timestamptz END
      FROM ordered WHERE e.id = ordered.id`, [tested.id]);
      const opening = await listInspectionPage(client, inspector, { asOf: '2024-04-01', targetResolutionHours: '12' });
      assert.deepEqual(opening.inspections.map(row => [row.id, row.treatment.status, row.treatment.pendingDays,
        row.treatment.ownerId, row.treatment.resolution, row.treatment.resolutionTargetStatus]),
      [[tested.id, 'OPEN', 0, null, null, 'PENDING_ON_TIME']]);
      const usageDates = { inspectedFrom: '2024-04-01', inspectedTo: '2024-04-04' };
      const earlyUsage = await readInspectionSpecificationUsage(client, inspector, { ...usageDates, asOf: '2024-04-02' });
      assert.equal(earlyUsage.filters.asOf, '2024-04-02');
      assert.equal(earlyUsage.summary.inspectionCount, '1');
      assert.equal(earlyUsage.summary.pendingTreatmentCount, '1');
      assert.equal(earlyUsage.groups[0].pendingTreatmentCount, '1');
      const resolvedUsage = await readInspectionSpecificationUsage(client, inspector, { ...usageDates, asOf: '2024-04-04' });
      assert.equal(resolvedUsage.summary.inspectionCount, '2');
      assert.equal(resolvedUsage.summary.pendingTreatmentCount, '0');
      assert.deepEqual((await readInspectionSpecificationUsage(client, other, { ...usageDates, asOf: '2024-04-02' })).groups, []);
      const firstAssignment = await listInspectionPage(client, inspector, { asOf: '2024-04-02', treatmentOwnerId: owner.id,
        assignedFrom: '2024-04-02', assignedTo: '2024-04-02', assignmentScope: 'ASSIGNED_ONCE', targetResolutionHours: '12' });
      assert.deepEqual(firstAssignment.inspections.map(row => [row.id, row.treatment.status, row.treatment.ownerId,
        row.treatment.assignedDays, row.treatment.assignmentCount, row.treatment.resolutionTargetStatus]),
      [[tested.id, 'ASSIGNED', owner.id, 0, '1', 'PENDING_OVERDUE']]);
      const historicalSelection = { asOf: '2024-04-02' };
      const dossier = await getInspection(client, inspector, tested.id, historicalSelection);
      assert.equal(dossier.asOf, historicalSelection.asOf);
      assert.equal(dossier.treatment.status, 'ASSIGNED');
      assert.equal(dossier.treatment.ownerId, owner.id);
      assert.equal(dossier.treatment.pendingDays, 1);
      assert.equal(dossier.treatment.assignedDays, 0);
      assert.equal(dossier.treatment.resolution, null);
      assert.deepEqual(dossier.treatmentHistory.map(row => row.action), ['OPEN', 'ASSIGN']);
      const evidence = await verifyCorrectiveTreatment(client, inspector, tested.id, historicalSelection);
      assert.equal(evidence.asOf, historicalSelection.asOf);
      assert.equal(evidence.status, 'ASSIGNED');
      assert.equal(evidence.assignmentCount, 1);
      assert.equal(evidence.minutesToResolve, null);
      assert.deepEqual(evidence.events, dossier.treatmentHistory);
      assert.deepEqual(evidence.issues, []);
      const historicalActions = await verifyCorrectiveTreatment(client, owner, tested.id, { ...historicalSelection, treatmentActions: '1' });
      assert.deepEqual(historicalActions.treatmentActions, {
        assign: blocked('QUALITY_TREATMENT_HISTORICAL_READ_ONLY'), resolve: blocked('QUALITY_TREATMENT_HISTORICAL_READ_ONLY'),
      });
      await assert.rejects(getInspection(client, inspector, passed.id, historicalSelection), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
      await assert.rejects(getInspection(client, other, tested.id, historicalSelection), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
      const selection = { asOf: '2024-04-03', assignmentScope: 'ALL', limit: '1' };
      const firstPage = await listInspectionPage(client, inspector, selection);
      const next = await listInspectionPage(client, inspector, { ...selection, cursor: firstPage.nextCursor });
      assert.deepEqual(firstPage.inspections.map(row => row.id), [passed.id]);
      assert.deepEqual(next.inspections.map(row => [row.id, row.treatment.ownerId, row.treatment.assignmentCount]),
        [[tested.id, alternate.id, '2']]);
      assert.deepEqual(next.summary, firstPage.summary);
      assert.deepEqual(await exportQualityInspections(client, inspector, selection), {
        schemaVersion: 1, filters: { productionOrderId: null, result: null, ...selection, limit: 1 }, ...firstPage,
      });
      assert.deepEqual(await listInspections(client, inspector, { asOf: '2024-04-03', treatmentStatus: 'RESOLVED' }), []);
      const resolvedAtCutoff = await listInspections(client, inspector, { asOf: '2024-04-04', treatmentStatus: 'RESOLVED',
        resolvedFrom: '2024-04-04', minResolutionHours: '60', maxResolutionHours: '60' });
      assert.deepEqual(resolvedAtCutoff.map(row => [row.id, row.treatment.resolvedBy, row.treatment.resolutionHours]),
        [[tested.id, alternate.id, '60']]);
      assert.deepEqual(await listInspections(client, inspector, { asOf: '2024-04-03', maxResolutionHours: '60' }), []);
      assert.deepEqual(await listInspections(client, other, selection), []);
      await client.query('ROLLBACK TO SAVEPOINT historical_quality_fixture');
    });
    await assert.rejects(listInspectionPage(null, inspector, { asOf: '2024-02-30' }), { code: 'INVALID_QUALITY_INSPECTION_CUTOFF' });
    await assert.rejects(getInspection(null, inspector, tested.id, { asOf: '2024-02-30' }), { code: 'INVALID_QUALITY_INSPECTION_CUTOFF' });
  });

  await t.test('filtra inspeções por resultado e ordem dentro da filial', async () => {
    assert.deepEqual((await listInspections(db, inspector)).map(row => row.id), [passed.id, tested.id]);
    const firstPage = await listInspectionPage(db, inspector, { assignmentScope: 'ALL', limit: '1' });
    assert.deepEqual(firstPage.inspections.map(row => [row.id, row.treatment]), [[passed.id, null]]);
    const secondPage = await listInspectionPage(db, inspector, { assignmentScope: 'ALL', limit: '1', cursor: firstPage.nextCursor });
    assert.deepEqual(secondPage.inspections.map(row => [row.id, row.treatment.assignmentCount]), [[tested.id, '2']]);
    assert.deepEqual(firstPage.assignmentSummary, { unassignedCount: '0', assignedOnceCount: '0', reassignedCount: '1' });
    assert.deepEqual(secondPage.assignmentSummary, firstPage.assignmentSummary);
    assert.deepEqual((await listInspections(db, inspector, { result: 'PASS' })).map(row => row.id), [passed.id]);
    assert.deepEqual((await listInspections(db, inspector, { result: 'FAIL' })).map(row => row.id), [tested.id]);
    assert.deepEqual(await listInspections(db, inspector, { productionOrderId: first.id, result: 'PASS' }), []);
    assert.deepEqual(await listInspections(db, other, { result: 'FAIL' }), []);
    assert.deepEqual(await listInspections(db, external, { result: 'FAIL' }), []);
    await assert.rejects(listInspections(db, inspector, { result: '' }), { code: 'INVALID_QUALITY_INSPECTION_RESULT' });
    await assert.rejects(listInspections(db, inspector, { result: 'fail' }), { code: 'INVALID_QUALITY_INSPECTION_RESULT' });
    await assert.rejects(listInspections(db, planner, { result: 'FAIL' }), { code: 'QUALITY_ACCESS_DENIED' });
  });

  await t.test('exporta as inspeções do recorte com os filtros e permissões da lista', async () => {
    const selection = { productionOrderId: first.id, result: 'FAIL' };
    const list = await listInspections(db, owner, selection);
    assert.equal(list.length, 1);
    assert.equal(list[0].treatment.status, 'RESOLVED');
    assert.deepEqual(await exportQualityInspections(db, owner, selection), {
      schemaVersion: 1, filters: selection, inspections: list, truncated: false, summary: summaryOfInspection(list[0]),
    });
    const treatmentFilters = { ...selection, treatmentStatus: 'RESOLVED', sku: 'AA', treatmentOwnerId: alternate.id };
    assert.deepEqual(await exportQualityInspections(db, owner, treatmentFilters), {
      schemaVersion: 1, filters: treatmentFilters, inspections: list, truncated: false, summary: summaryOfInspection(list[0]),
    });
    assert.deepEqual(await listInspections(db, other, treatmentFilters), []);
    assert.deepEqual(await listInspections(db, owner, { ...treatmentFilters, result: 'PASS' }), []);
    await assert.rejects(listInspections(null, owner, { treatmentStatus: 'PENDING' }), { code: 'INVALID_QUALITY_TREATMENT_STATUS' });
    await assert.rejects(listInspections(null, owner, { treatmentOwnerId: ['responsavel'] }), { code: 'INVALID_QUALITY_TREATMENT_OWNER_FILTER' });
    await assert.rejects(listInspections(null, owner, { sku: '\0' }), { code: 'INVALID_QUALITY_INSPECTION_SKU' });
    const emptyExport = { schemaVersion: 1, filters: { productionOrderId: null, result: null }, inspections: [], truncated: false, summary: [] };
    assert.deepEqual(await exportQualityInspections(db, other), emptyExport);
    assert.deepEqual(await exportQualityInspections(db, external), emptyExport);
    await assert.rejects(exportQualityInspections(db, planner, selection), { code: 'QUALITY_ACCESS_DENIED' });
    await assert.rejects(exportQualityInspections(db, owner, { result: 'invalid' }), { code: 'INVALID_QUALITY_INSPECTION_RESULT' });
    await assert.rejects(exportQualityInspections(db, owner, { productionOrderId: 'invalid' }), { code: 'INVALID_QUALITY_IDENTIFIER' });
  });

  await t.test('preserva critérios da inspeção após revisão e usa um único critério vigente por SKU e filial', async () => {
    const create = (actor, data = {}) => transaction(db, client => createQualitySpecification(client, actor,
      { sku: 'AA', minSampleQuantity: 3, maxDefectiveQuantity: 1, reason, ...data }));
    const decide = (actor, id, action = 'activate') => transaction(db, client => actOnQualitySpecification(client, actor, id, action, { reason }));
    await assert.rejects(create(owner), { code: 'QUALITY_SPECIFICATION_ACCESS_DENIED' });
    await assert.rejects(create(inspector, { maxDefectiveQuantity: 3 }), { code: 'INVALID_QUALITY_SPECIFICATION_CRITERIA' });
    const specification = await create(inspector);
    assert.equal(specification.revision, 1);
    assert.deepEqual((await listQualitySpecifications(db, other)).specifications, []);
    assert.deepEqual((await listQualitySpecifications(db, owner, { sku: 'AA' })).specifications.map(row => row.id), [specification.id]);
    await assert.rejects(decide({ ...manager, id: inspector.id }, specification.id), { code: 'QUALITY_SPECIFICATION_INDEPENDENCE_REQUIRED' });
    await assert.rejects(decide({ ...manager, branchId: other.branchId }, specification.id), { code: 'QUALITY_SPECIFICATION_NOT_FOUND' });
    const approvals = await Promise.allSettled([decide(manager, specification.id), decide(manager, specification.id)]);
    assert.equal(approvals.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(approvals.find(result => result.status === 'rejected').reason.code, 'QUALITY_SPECIFICATION_STATE_CONFLICT');
    const third = await open(5);
    await complete(third);
    const { specification: preview } = (await listInspectableOrders(db, inspector)).find(order => order.id === third.id);
    assert.equal(preview.revision, 1);
    await assert.rejects(record(inspector, third.id, { inspectedQuantity: 2 }), { code: 'QUALITY_SAMPLE_BELOW_MINIMUM' });
    await assert.rejects(simulate(inspector, third.id, { inspectedQuantity: 2 }), { code: 'QUALITY_SAMPLE_BELOW_MINIMUM' });
    const simulatedPass = await simulate(inspector, third.id, { specificationId: specification.id, inspectedQuantity: 3 });
    const observed = await record(inspector, third.id, { inspectedQuantity: 3 });
    assert.deepEqual(observed.specification, preview);
    assert.deepEqual(simulatedPass.specification, observed.specification);
    assert.equal(simulatedPass.result, observed.result);
    assert.equal(simulatedPass.opensCorrectiveTreatment, false);
    assert.equal(observed.result, 'PASS');
    assert.equal(observed.treatment, null);
    const matching = await compareInspectionSpecification(db, owner, observed.id);
    assert.equal(matching.comparison, 'UNCHANGED');
    assert.equal(matching.current.simulatedResult, 'PASS');
    const activated = await compareInspectionSpecification(db, owner, tested.id);
    assert.equal(activated.comparison, 'ACTIVATED');
    assert.equal(activated.recorded.result, 'FAIL');
    assert.equal(activated.current.simulatedResult, 'PASS');

    const strict = await create(inspector, { minSampleQuantity: 4, maxDefectiveQuantity: 0 });
    assert.equal((await decide(manager, strict.id)).revision, 2);
    const usageFilters = { sku: ' AA ', inspectedFrom: firstDay, inspectedTo: observed.inspectedAt.toISOString().slice(0, 10) };
    const usage = await readInspectionSpecificationUsage(db, manager, usageFilters);
    assert.equal(usage.filters.sku, 'AA');
    assert.deepEqual(usage.summary, { inspectionCount: '3', failedInspectionCount: '1', inspectedQuantity: '13',
      defectiveQuantity: '2', pendingTreatmentCount: '0', groupCount: '2' });
    assert.deepEqual(usage.groups.map(row => [row.sku, row.specificationId, row.revision, row.minSampleQuantity, row.maxDefectiveQuantity]),
      [['AA', null, null, '1', '0'], ['AA', specification.id, 1, '3', '1']]);
    const failures = await readInspectionSpecificationUsage(db, manager, { ...usageFilters, result: 'FAIL', specification: ' default ' });
    assert.deepEqual(failures.filters, { ...usage.filters, result: 'FAIL', specification: 'DEFAULT' });
    assert.equal(failures.summary.inspectionCount, '1');
    assert.equal(failures.groups[0].specificationId, null);
    const selectedRevision = await readInspectionSpecificationUsage(db, manager, {
      ...usageFilters, result: 'PASS', specification: specification.id.toUpperCase(),
    });
    assert.equal(selectedRevision.filters.specification, specification.id);
    assert.deepEqual(selectedRevision.groups, [usage.groups[1]]);
    await assert.rejects(readInspectionSpecificationUsage(null, manager, { ...usageFilters, specification: 'latest' }),
      { code: 'INVALID_QUALITY_INSPECTION_SPECIFICATION' });
    await assert.rejects(readInspectionSpecificationUsage(null, manager, { ...usageFilters, result: 'OTHER' }),
      { code: 'INVALID_QUALITY_INSPECTION_RESULT' });
    const beyond = await readInspectionSpecificationUsage(db, manager, { ...usageFilters, offset: '100' });
    assert.deepEqual(beyond.groups, []);
    assert.deepEqual(beyond.summary, usage.summary);
    assert.equal(beyond.nextOffset, null);
    assert.deepEqual((await readInspectionSpecificationUsage(db, other, usageFilters)).groups, []);
    assert.deepEqual((await readInspectionSpecificationUsage(db, external, usageFilters)).groups, []);
    await assert.rejects(readInspectionSpecificationUsage(null, planner, usageFilters), { code: 'QUALITY_ACCESS_DENIED' });
    await assert.rejects(readInspectionSpecificationUsage(null, manager, { ...usageFilters, inspectedFrom: '2000-01-01' }),
      { code: 'INVALID_QUALITY_INSPECTION_DATES' });
    assert.deepEqual(await compareInspectionSpecification(db, manager, observed.id), {
      schemaVersion: 1, inspectionId: observed.id, sku: 'AA', inspectedQuantity: 3, defectiveQuantity: 1, comparison: 'REVISED',
      recorded: { specificationId: specification.id, revision: 1, minSampleQuantity: 3, maxDefectiveQuantity: 1, result: 'PASS' },
      current: { specificationId: strict.id, revision: 2, minSampleQuantity: 4, maxDefectiveQuantity: 0, simulatedResult: 'INSUFFICIENT_SAMPLE' },
    });
    await assert.rejects(compareInspectionSpecification(db, other, observed.id), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
    await assert.rejects(compareInspectionSpecification(db, external, observed.id), { code: 'QUALITY_INSPECTION_NOT_FOUND' });
    await assert.rejects(compareInspectionSpecification(null, planner, observed.id), { code: 'QUALITY_ACCESS_DENIED' });
    const specs = (await listQualitySpecifications(db, manager)).specifications;
    assert.equal(specs.find(row => row.id === specification.id).status, 'RETIRED');
    assert.deepEqual(specs.find(row => row.id === specification.id).retiredAt, specs.find(row => row.id === strict.id).activatedAt);
    const exportedSpecs = await exportQualitySpecifications(db, owner, { sku: 'AA' });
    assert.deepEqual(exportedSpecs, { schemaVersion: 1, filters: { sku: 'AA' },
      ...await listQualitySpecifications(db, owner, { sku: 'AA' }) });
    assert.deepEqual(exportedSpecs.specifications.map(({ revision, status }) => [revision, status]), [[2, 'ACTIVE'], [1, 'RETIRED']]);
    assert.deepEqual(await exportQualitySpecifications(db, other), {
      schemaVersion: 1, filters: { sku: null }, specifications: [], truncated: false,
    });
    await assert.rejects(exportQualitySpecifications(db, planner), { code: 'QUALITY_SPECIFICATION_ACCESS_DENIED' });
    await assert.rejects(exportQualitySpecifications(db, owner, { sku: 'aa' }), { code: 'INVALID_QUALITY_SPECIFICATION_SKU' });
    const fourth = await open(5);
    await complete(fourth);
    await assert.rejects(record(inspector, fourth.id, { specificationId: specification.id }), { code: 'QUALITY_SPECIFICATION_NOT_ACTIVE' });
    await assert.rejects(simulate(inspector, fourth.id, { specificationId: specification.id }), { code: 'QUALITY_SPECIFICATION_NOT_ACTIVE' });
    const failed = await record(inspector, fourth.id, { specificationId: strict.id });
    assert.equal(failed.result, 'FAIL');
    assert.equal(failed.treatment.status, 'OPEN');
    const strictDossier = await readQualitySpecificationDossier(db, owner, strict.id.toUpperCase());
    assert.equal(strictDossier.specification.id, strict.id);
    assert.equal(strictDossier.specification.activatedBy, manager.id);
    assert.deepEqual(strictDossier.previousRevision, {
      id: specification.id, revision: 1, minSampleQuantity: 3, maxDefectiveQuantity: 1,
    });
    assert.deepEqual(strictDossier.variation, { minSampleQuantity: 1, maxDefectiveQuantity: -1 });
    assert.deepEqual(strictDossier.usage, {
      inspectionCount: '1', failureCount: '1', inspectedQuantity: String(failed.inspectedQuantity), defectiveQuantity: String(failed.defectiveQuantity),
    });
    const firstDossier = await readQualitySpecificationDossier(db, manager, specification.id);
    assert.equal(firstDossier.previousRevision, null);
    assert.equal(firstDossier.variation, null);
    assert.equal(firstDossier.specification.retiredBy, manager.id);
    await assert.rejects(readQualitySpecificationDossier(db, other, strict.id), { code: 'QUALITY_SPECIFICATION_NOT_FOUND' });
    await assert.rejects(readQualitySpecificationDossier(db, external, strict.id), { code: 'QUALITY_SPECIFICATION_NOT_FOUND' });
    await assert.rejects(readQualitySpecificationDossier(null, planner, strict.id), { code: 'QUALITY_SPECIFICATION_ACCESS_DENIED' });
    await assert.rejects(readQualitySpecificationDossier(null, owner, '2'), { code: 'INVALID_QUALITY_SPECIFICATION_ID' });
    assert.deepEqual((await getInspection(db, inspector, observed.id)).specification, preview);
    assert.equal((await decide(manager, strict.id, 'retire')).status, 'RETIRED');
    const retired = await compareInspectionSpecification(db, manager, observed.id);
    assert.equal(retired.comparison, 'RETIRED');
    assert.deepEqual(retired.current, {
      specificationId: null, revision: null, minSampleQuantity: 1, maxDefectiveQuantity: 0, simulatedResult: 'FAIL',
    });
    assert.equal((await getInspection(db, inspector, observed.id)).result, 'PASS');
    const criteriaSelection = { sku: 'AA', result: 'PASS', specification: specification.id.toUpperCase(), limit: '1' };
    const criteriaPage = await listInspectionPage(db, manager, criteriaSelection);
    assert.deepEqual(criteriaPage.inspections.map(row => row.id), [observed.id]);
    assert.equal(criteriaPage.summary[0].inspectionCount, '1');
    assert.equal(criteriaPage.nextCursor, null);
    assert.deepEqual(await exportQualityInspections(db, manager, criteriaSelection), {
      schemaVersion: 1, filters: { ...criteriaSelection, productionOrderId: null, specification: specification.id, limit: 1 },
      ...criteriaPage,
    });
    assert.deepEqual(await listInspectionPage(db, manager, { ...criteriaSelection, sampleCoverage: 'AT_MINIMUM' }), criteriaPage);
    assert.deepEqual((await listInspectionPage(db, manager, { ...criteriaSelection, sampleCoverage: 'ABOVE_MINIMUM' })).inspections, []);
    const aboveMinimum = { specification: strict.id, sampleCoverage: 'ABOVE_MINIMUM', limit: '1' };
    const abovePage = await listInspectionPage(db, manager, aboveMinimum);
    assert.deepEqual(abovePage.inspections.map(row => row.id), [failed.id]);
    assert.deepEqual(await exportQualityInspections(db, manager, aboveMinimum), {
      schemaVersion: 1, filters: { ...aboveMinimum, productionOrderId: null, result: null, limit: 1 }, ...abovePage,
    });
    const excessSelection = { sku: 'AA', minExcessDefects: '1', limit: '1' };
    const excessPage = await listInspectionPage(db, manager, excessSelection);
    assert.deepEqual(excessPage.inspections.map(row => [row.id, row.excessDefects]), [[failed.id, String(failed.defectiveQuantity)]]);
    assert.ok(excessPage.summary.every(row => row.result === 'FAIL' && BigInt(row.excessDefects) >= BigInt(row.inspectionCount)));
    assert.ok(excessPage.nextCursor);
    const nextExcessPage = await exportQualityInspections(db, manager, { ...excessSelection, cursor: excessPage.nextCursor });
    assert.deepEqual(nextExcessPage.summary, excessPage.summary);
    assert.equal(nextExcessPage.filters.minExcessDefects, 1);
    assert.equal(nextExcessPage.inspections[0].specification, null);
    assert.equal(nextExcessPage.inspections[0].excessDefects, String(nextExcessPage.inspections[0].defectiveQuantity));
    assert.deepEqual((await listInspectionPage(db, manager, { ...excessSelection, specification: specification.id })).inspections, []);
    assert.deepEqual((await listInspectionPage(db, manager, { ...excessSelection, minExcessDefects: '9007199254740991' })).summary, []);
    assert.deepEqual((await listInspectionPage(db, other, excessSelection)).summary, []);
    const defectRateSelection = { sku: 'AA', minDefectRateBps: '2000', maxDefectRateBps: '2000', limit: '1' };
    const defectRatePage = await listInspectionPage(db, manager, defectRateSelection);
    assert.deepEqual(defectRatePage.inspections.map(row => row.id), [failed.id]);
    assert.ok(defectRatePage.nextCursor);
    const nextDefectRate = await exportQualityInspections(db, manager, { ...defectRateSelection, cursor: defectRatePage.nextCursor });
    assert.deepEqual(nextDefectRate.summary, defectRatePage.summary);
    assert.deepEqual(nextDefectRate.inspections.map(row => row.id), [tested.id]);
    assert.equal(nextDefectRate.filters.minDefectRateBps, 2000);
    assert.deepEqual((await listInspectionPage(db, manager, { inspectionId: observed.id, maxDefectRateBps: '3333' })).inspections, []);
    assert.deepEqual((await listInspectionPage(db, manager, { inspectionId: observed.id, maxDefectRateBps: '3334' })).inspections.map(row => row.id), [observed.id]);
    assert.deepEqual((await listInspectionPage(db, other, defectRateSelection)).summary, []);
    for (const selection of [{ minDefectRateBps: '10001' }, { maxDefectRateBps: '0\n' }, { minDefectRateBps: '1', maxDefectRateBps: '0' }]) {
      await assert.rejects(listInspectionPage(null, manager, selection), { code: 'INVALID_QUALITY_DEFECT_RATE_RANGE' });
    }
    for (const invalid of ['0', '1.0', '1\n', '9007199254740992']) {
      await assert.rejects(listInspectionPage(null, manager, { minExcessDefects: invalid }), { code: 'INVALID_QUALITY_MIN_EXCESS_DEFECTS' });
    }
    await assert.rejects(listInspectionPage(null, manager, { sampleCoverage: 'UNKNOWN' }), { code: 'INVALID_QUALITY_SAMPLE_COVERAGE' });
    const defaultCriteria = await listInspectionPage(db, manager, { sku: 'AA', specification: 'default', limit: '1' });
    assert.ok(defaultCriteria.inspections.every(row => row.specification === null));
    assert.ok(defaultCriteria.nextCursor);
    const defaultNext = await listInspectionPage(db, manager, { sku: 'AA', specification: 'DEFAULT', limit: '1', cursor: defaultCriteria.nextCursor });
    assert.deepEqual(defaultNext.summary, defaultCriteria.summary);
    assert.notEqual(defaultNext.inspections[0].id, defaultCriteria.inspections[0].id);
    assert.deepEqual((await listInspectionPage(db, other, criteriaSelection)).inspections, []);
    await assert.rejects(listInspectionPage(null, manager, { specification: '2' }), { code: 'INVALID_QUALITY_INSPECTION_SPECIFICATION' });
    await db.query(`INSERT INTO erp_quality_specification
      (id, company_id, branch_id, sku, revision, min_sample_quantity, max_defective_quantity, created_by, creation_reason, created_at)
      SELECT gen_random_uuid(), $1, $2, 'AA', n, 4, 0, $3, 'Conferência de paginação', statement_timestamp() + interval '1 minute'
      FROM generate_series(3, 103) n`, [inspector.companyId, inspector.branchId, inspector.id]);
    const first = await listQualitySpecifications(db, inspector, { sku: 'AA', status: 'DRAFT' });
    assert.equal(first.specifications.length, 100);
    assert.equal(first.nextCursor, first.specifications.at(-1).id);
    const selection = { sku: 'AA', status: 'DRAFT', cursor: first.nextCursor, limit: '1' };
    const second = await listQualitySpecifications(db, inspector, selection);
    assert.equal(second.specifications.length, 1);
    assert.ok(first.specifications.every(row => row.id !== second.specifications[0].id));
    assert.equal(second.truncated, false);
    assert.deepEqual(await exportQualitySpecifications(db, inspector, selection), {
      schemaVersion: 1, filters: { ...selection, limit: 1 }, ...second,
    });
    assert.deepEqual((await listQualitySpecifications(db, inspector, { sku: 'AA', status: 'RETIRED' }))
      .specifications.map(row => row.id), [strict.id, specification.id]);
    await assert.rejects(listQualitySpecifications(db, other, selection), { code: 'INVALID_QUALITY_SPECIFICATION_CURSOR' });
    await assert.rejects(listQualitySpecifications(null, inspector, { status: 'UNKNOWN' }), { code: 'INVALID_QUALITY_SPECIFICATION_STATUS' });
    await assert.rejects(listQualitySpecifications(null, inspector, { limit: '101' }), { code: 'INVALID_QUALITY_SPECIFICATION_LIMIT' });

    await db.query(`UPDATE erp_quality_specification SET created_at = '2024-02-01 12:00:00+00',
      activated_at = '2024-02-02 00:00:00+00', retired_at = '2024-02-04 00:00:00+00' WHERE id = $1`, [specification.id]);
    await db.query(`UPDATE erp_quality_specification SET created_at = '2024-02-03 12:00:00+00',
      activated_at = '2024-02-04 00:00:00+00', retired_at = '2024-02-05 00:00:00+00' WHERE id = $1`, [strict.id]);
    const beforeActivation = await listQualitySpecifications(db, inspector, { sku: 'AA', asOf: '2024-02-01', status: 'DRAFT' });
    assert.deepEqual(beforeActivation.specifications.map(row => [row.id, row.status, row.activatedAt, row.activatedBy,
      row.activationReason, row.retiredAt, row.retiredBy, row.retirementReason]),
    [[specification.id, 'DRAFT', null, null, null, null, null, null]]);
    const cutoff = { sku: 'AA', asOf: '2024-02-03', limit: 1 };
    const historicalFirst = await listQualitySpecifications(db, inspector, cutoff);
    assert.deepEqual(historicalFirst.specifications.map(row => [row.id, row.status]), [[strict.id, 'DRAFT']]);
    assert.equal(historicalFirst.nextCursor, strict.id);
    const historicalNext = await exportQualitySpecifications(db, inspector, { ...cutoff, cursor: historicalFirst.nextCursor });
    assert.deepEqual(historicalNext.filters, { ...cutoff, cursor: strict.id });
    assert.deepEqual(historicalNext.specifications.map(row => [row.id, row.status, row.retiredAt, row.retirementReason]),
      [[specification.id, 'ACTIVE', null, null]]);
    const summaryCutoff = { ...cutoff, summary: '1' };
    const historicalSummary = { total: '2', draft: '1', active: '1', retired: '0' };
    assert.deepEqual(await listQualitySpecifications(db, inspector, summaryCutoff),
      { ...historicalFirst, summary: historicalSummary });
    assert.deepEqual(await exportQualitySpecifications(db, inspector, { ...summaryCutoff, cursor: strict.id }),
      { ...historicalNext, filters: { ...historicalNext.filters, summary: '1' }, summary: historicalSummary });
    assert.deepEqual((await listQualitySpecifications(db, inspector, { ...summaryCutoff, status: 'DRAFT' })).summary,
      { total: '1', draft: '1', active: '0', retired: '0' });
    assert.deepEqual((await listQualitySpecifications(db, other, summaryCutoff)).summary,
      { total: '0', draft: '0', active: '0', retired: '0' });
    await assert.rejects(listQualitySpecifications(null, inspector, { summary: 'false' }),
      { code: 'INVALID_QUALITY_SPECIFICATION_SUMMARY' });
    const revisionFilters = { ...summaryCutoff, revision: String(specification.revision), status: 'ACTIVE' };
    const byRevision = await listQualitySpecifications(db, inspector, revisionFilters);
    assert.deepEqual(byRevision, {
      specifications: historicalNext.specifications, truncated: false,
      summary: { total: '1', draft: '0', active: '1', retired: '0' },
    });
    assert.deepEqual(await exportQualitySpecifications(db, inspector, revisionFilters), {
      schemaVersion: 1, filters: { ...revisionFilters, revision: specification.revision }, ...byRevision,
    });
    assert.deepEqual((await listQualitySpecifications(db, inspector, { ...revisionFilters, asOf: '2024-02-01' })).specifications, []);
    assert.deepEqual((await listQualitySpecifications(db, other, revisionFilters)).specifications, []);
    for (const revision of ['0', '01', '1.5', '1\n', '2147483648']) {
      await assert.rejects(listQualitySpecifications(null, inspector, { revision }), { code: 'INVALID_QUALITY_SPECIFICATION_REVISION' });
    }
    assert.deepEqual((await listQualitySpecifications(db, inspector, { ...cutoff, asOf: '2024-02-04', status: 'ACTIVE' }))
      .specifications.map(row => [row.id, row.activatedAt.toISOString(), row.retiredAt]), [[strict.id, '2024-02-04T00:00:00.000Z', null]]);
    assert.deepEqual((await listQualitySpecifications(db, other, cutoff)).specifications, []);
    await transaction(db, async client => {
      await client.query('SAVEPOINT specification_comparison_history');
      await client.query('ALTER TABLE erp_quality_inspection DISABLE TRIGGER erp_quality_inspection_append_only');
      await client.query("UPDATE erp_quality_inspection SET inspected_at = '2024-02-03T23:59:59.999999Z' WHERE id = $1", [observed.id]);
      await client.query('ALTER TABLE erp_quality_inspection ENABLE TRIGGER erp_quality_inspection_append_only');
      await assert.rejects(compareInspectionSpecification(client, inspector, observed.id, { asOf: '2024-02-02' }),
        { code: 'QUALITY_INSPECTION_NOT_FOUND' });
      const same = await compareInspectionSpecification(client, inspector, observed.id, { asOf: '2024-02-03' });
      assert.equal(same.asOf, '2024-02-03');
      assert.equal(same.comparison, 'UNCHANGED');
      assert.equal(same.current.specificationId, specification.id);
      const next = await compareInspectionSpecification(client, inspector, observed.id, { asOf: '2024-02-04' });
      assert.equal(next.comparison, 'REVISED');
      assert.equal(next.current.specificationId, strict.id);
      assert.equal(next.current.simulatedResult, 'INSUFFICIENT_SAMPLE');
      const noReplacement = await compareInspectionSpecification(client, inspector, observed.id, { asOf: '2024-02-05' });
      assert.equal(noReplacement.comparison, 'RETIRED');
      assert.deepEqual(next.recorded, same.recorded);
      await client.query('ROLLBACK TO SAVEPOINT specification_comparison_history');
    });
    await assert.rejects(listQualitySpecifications(db, inspector, { ...cutoff, asOf: '2024-02-02', cursor: strict.id }),
      { code: 'INVALID_QUALITY_SPECIFICATION_CURSOR' });
    await assert.rejects(listQualitySpecifications(null, inspector, { asOf: '2024-02-30' }),
      { code: 'INVALID_QUALITY_SPECIFICATION_CUTOFF' });
  });

  await t.test('inspeciona somente unidades boas e exclui ordens encerradas com perda total', async () => {
    async function lose(order, quantity) {
      await transaction(db, client => actOnProductionOrder(client, manufacturer, order.id, 'release', { reason }));
      return transaction(db, client => actOnProductionOrder(client, producer, order.id, 'loss', {
        reason, quantity, reference: 'PERDA-TESTE',
      }));
    }
    const mixed = await open(3);
    await lose(mixed, 1);
    await transaction(db, client => actOnProductionOrder(client, producer, mixed.id, 'complete', { reason }));
    const totalLoss = await open(2);
    assert.equal((await lose(totalLoss, 2)).status, 'COMPLETED');
    assert.deepEqual(await listInspectableOrders(db, inspector), [{ id: mixed.id, sku: 'AA', producedQuantity: 2, specification: null }]);
    await assert.rejects(record(inspector, mixed.id, { inspectedQuantity: 3 }), { code: 'INVALID_INSPECTION_QUANTITY' });
    await assert.rejects(record(inspector, totalLoss.id, { inspectedQuantity: 1 }), { code: 'INVALID_INSPECTION_QUANTITY' });
    assert.equal((await record(inspector, mixed.id, { inspectedQuantity: 2 })).producedQuantity, 2);
  });

  await t.test('filtra os resultados antes do limite de 100 inspeções', async () => {
    await db.query(`WITH orders AS (
      INSERT INTO erp_production_order (
        id, company_id, branch_id, sku, bill_id, bill_revision, quantity, produced_quantity,
        status, created_by, released_by, released_at, release_reason, completed_by, completed_at, completion_reason
      ) SELECT gen_random_uuid(), company_id, branch_id, sku, bill_id, bill_revision, quantity, produced_quantity,
        status, created_by, released_by, released_at, release_reason, completed_by, completed_at, completion_reason
        FROM erp_production_order CROSS JOIN generate_series(1, 100) WHERE id = $1
      RETURNING id, company_id, branch_id, sku, produced_quantity
    ) INSERT INTO erp_quality_inspection (
      id, company_id, branch_id, production_order_id, sku, produced_quantity, inspected_quantity,
      defective_quantity, inspector_id, inspected_at
    ) SELECT gen_random_uuid(), company_id, branch_id, id, sku, 9007199254740991, 9007199254740991, 0, $2,
        (SELECT date_trunc('second', max(inspected_at)) FROM erp_quality_inspection) + interval '1.000001 seconds'
      FROM orders`, [second.id, inspector.id]);

    const latest = await listInspections(db, inspector);
    assert.equal(latest.length, 100);
    assert.ok(latest.every(row => row.result === 'PASS'));
    const approved = await exportQualityInspections(db, inspector, { result: 'PASS' });
    assert.equal(approved.truncated, true);
    assert.deepEqual(approved.inspections, latest);
    const selection = { result: 'PASS', limit: '50' };
    const firstPage = await listInspectionPage(db, inspector, selection);
    assert.equal(firstPage.truncated, true);
    assert.match(firstPage.nextCursor, /\.000001Z\|/);
    const nextSelection = { ...selection, cursor: firstPage.nextCursor };
    const secondPage = await listInspectionPage(db, inspector, nextSelection);
    assert.deepEqual([...firstPage.inspections, ...secondPage.inspections], latest);
    assert.deepEqual(await exportQualityInspections(db, inspector, nextSelection), {
      schemaVersion: 1, filters: { productionOrderId: null, ...nextSelection, limit: 50 }, ...secondPage,
    });
    const lastPage = await listInspectionPage(db, inspector, { ...selection, cursor: secondPage.nextCursor });
    assert.equal(lastPage.inspections.length, 2);
    assert.ok(lastPage.inspections.every(row => row.result === 'PASS' && !latest.some(prior => prior.id === row.id)));
    assert.equal(lastPage.nextCursor, null);
    const older = lastPage.inspections.at(-1);
    const expectedSummary = [{ result: 'PASS', treatmentStatus: null, inspectionCount: '102',
      defectiveQuantity: String(lastPage.inspections.reduce((total, row) => total + BigInt(row.defectiveQuantity), 0n)),
      inspectedQuantity: (100n * BigInt(Number.MAX_SAFE_INTEGER)
        + lastPage.inspections.reduce((total, row) => total + BigInt(row.inspectedQuantity), 0n)).toString(),
      oldestInspectedAt: older.inspectedAt.toISOString() }];
    for (const page of [firstPage, secondPage, lastPage, approved]) assert.deepEqual(page.summary, expectedSummary);
    assert.deepEqual(await listInspectionPage(db, inspector, { ...selection,
      cursor: `${older.inspectedAt.toISOString().replace('Z', '000Z')}|${older.id}` }),
    { inspections: [], truncated: false, nextCursor: null, summary: expectedSummary });
    assert.deepEqual(await listInspectionPage(db, other, nextSelection), { inspections: [], truncated: false, nextCursor: null, summary: [] });
    await assert.rejects(listInspectionPage(null, inspector, { limit: '50\n' }), { code: 'INVALID_QUALITY_INSPECTION_LIMIT' });
    await assert.rejects(listInspectionPage(null, inspector, { cursor: 'inválido' }), { code: 'INVALID_QUALITY_INSPECTION_CURSOR' });
    const rejected = await exportQualityInspections(db, inspector, { result: 'FAIL' });
    assert.equal(rejected.truncated, false);
    assert.ok(rejected.inspections.some(row => row.id === tested.id));
    assert.ok(!latest.some(row => row.id === tested.id));
    const documentFilters = { productionOrderId: first.id, inspectionId: tested.id.toUpperCase(), result: 'FAIL', sku: 'AA' };
    const exact = await listInspections(db, inspector, documentFilters);
    assert.deepEqual(exact.map(row => row.id), [tested.id]);
    assert.deepEqual(await exportQualityInspections(db, inspector, documentFilters), {
      schemaVersion: 1, filters: { ...documentFilters, inspectionId: tested.id }, inspections: exact, truncated: false,
      summary: summaryOfInspection(exact[0]),
    });
    assert.deepEqual(await listInspections(db, inspector, { ...documentFilters, productionOrderId: second.id }), []);
    assert.deepEqual(await listInspections(db, other, documentFilters), []);
    await assert.rejects(listInspections(null, inspector, { inspectionId: 'inválida' }), { code: 'INVALID_QUALITY_IDENTIFIER' });
  });

  await t.test('filtra datas UTC antes do limite usando início e fim inclusivos', async () => {
    await transaction(db, client => moveStock(client, planner, 'fixture', randomUUID(), new Map([['BB', { onHand: 2, reserved: 0 }]])));
    const early = await open(1);
    const late = await open(1);
    await complete(early);
    await complete(late);
    const firstInspected = randomUUID();
    const secondInspected = randomUUID();
    await db.query(`INSERT INTO erp_quality_inspection (
        id, company_id, branch_id, production_order_id, sku, produced_quantity, inspected_quantity,
        defective_quantity, inspector_id, inspected_at
      ) VALUES
        ($1, 'co', 'main', $2, 'AA', 1, 1, 0, $5, '2000-01-01T23:59:59.999999Z'),
        ($3, 'co', 'main', $4, 'AA', 1, 1, 0, $5, '2000-01-02T00:00:00Z')`,
    [firstInspected, early.id, secondInspected, late.id, inspector.id]);
    const selection = { inspectedFrom: '2000-01-01', inspectedTo: '2000-01-01', result: 'PASS', sku: 'AA' };
    const day = await listInspections(db, inspector, selection);
    assert.deepEqual(day.map(row => row.id), [firstInspected]);
    assert.deepEqual(await exportQualityInspections(db, owner, selection), {
      schemaVersion: 1, filters: { productionOrderId: null, result: null, ...selection }, inspections: day, truncated: false,
      summary: summaryOfInspection(day[0]),
    });
    const followingDay = await listInspections(db, inspector, { inspectedFrom: '2000-01-02', inspectedTo: '2000-01-02' });
    assert.deepEqual(followingDay.map(row => row.id), [secondInspected]);
    assert.deepEqual(await listInspections(db, other, selection), []);
    await assert.rejects(listInspections(null, planner, selection), { code: 'QUALITY_ACCESS_DENIED' });
    for (const invalid of [{ inspectedFrom: '2026-02-30' }, { inspectedFrom: '2026-01-02', inspectedTo: '2026-01-01' }, { inspectedTo: ['2026-01-02'] }]) {
      await assert.rejects(listInspections(null, inspector, invalid), { code: 'INVALID_QUALITY_INSPECTION_DATES' });
    }
  });
});
