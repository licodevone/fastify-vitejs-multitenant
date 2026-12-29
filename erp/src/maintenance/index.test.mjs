import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { listStock } from '../platform/stock.mjs';
import { applyWorkOrderAction, createAsset, createWorkOrder, exportMaintenanceAssets, exportMaintenanceOrders, exportMaintenanceWorkOrder, exportMaintenanceWorkOrderWorklist,
  getWorkOrder, listAssets, listMaintenanceDowntime, listMaintenanceWorkOrderWorklist, listWorkOrders } from './index.mjs';
import { applyMaintenancePlanAction, createMaintenancePlan, exportMaintenancePlan, exportMaintenancePlanCoverage, exportMaintenancePlanDeadlines, exportMaintenancePlans,
  getMaintenancePlan, getMaintenancePlanCoverage, listMaintenancePlanDeadlines, listMaintenancePlans } from './plans.mjs';
import { actOnMaintenancePart, exportMaintenanceParts, listMaintenanceParts, reserveMaintenancePart } from './parts.mjs';
import { createMaintenancePartReversal, exportMaintenancePartReversals, listMaintenancePartReversals, reviewMaintenancePartReversal } from './part-reversals.mjs';
import { getMaintenancePartCostEvidence, getMaintenancePartMovementTrace, getMaintenanceReleaseEvidence, getMaintenanceReservationEvidence } from './part-cost-evidence.mjs';
import { getMaintenancePartPostingPreview } from './part-posting-preview.mjs';
import { createMaintenancePartAccountMapping, exportMaintenancePartAccountMappings, listMaintenancePartAccountMappings, reviewMaintenancePartAccountMapping } from './part-account-mapping.mjs';
import { createMaintenancePartCostBasis, exportMaintenancePartCostBasisQueue, listMaintenancePartCostBasis, listMaintenancePartCostBasisQueue,
  reviewMaintenancePartCostBasis } from './part-cost-basis.mjs';
import { createMaintenancePartPostingDraft, exportMaintenancePartPostingDraftQueue, exportMaintenancePartPostingReadiness, listMaintenancePartPostingDrafts, listMaintenancePartPostingDraftQueue,
  compareMaintenancePartValuationScenario, createMaintenancePartValuationDeclaration, listMaintenancePartValuationDeclarations,
  reviewMaintenancePartPostingDraft, reviewMaintenancePartValuationDeclaration } from './part-posting-drafts.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const planner = { id: 'planner', companyId: 'a', branchId: 'sp', role: 'maintenance_planner' };
const tech = { ...planner, id: 'tech', role: 'maintenance_technician' };
const order = { assetCode: 'M-01', type: 'corrective', summary: 'Inspecionar conjunto de acionamento' };

test('valida o perfil, os tipos e as datas antes de acessar o banco', async () => {
  await assert.rejects(createAsset(null, tech, { code: 'M-01', name: 'Máquina de teste' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(exportMaintenanceAssets(null, { ...tech, role: 'requester' }, { cursor: 'invalid' }),
    { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(exportMaintenanceAssets(null, tech, { cursor: 'invalid' }), { statusCode: 400, code: 'INVALID_ASSET_CODE' });
  for (const cursor of [' ', ['M-01']]) {
    await assert.rejects(exportMaintenanceAssets(null, tech, { cursor }), { statusCode: 400, code: 'INVALID_MAINTENANCE_INPUT' });
  }
  for (const q of [null, ['Máquina'], 'a'.repeat(161), '\0']) {
    await assert.rejects(exportMaintenanceAssets(null, tech, { q }), { statusCode: 400, code: 'INVALID_MAINTENANCE_ASSET_SEARCH' });
  }
  await assert.rejects(createWorkOrder(null, planner, { ...order, type: 'other' }), { code: 'INVALID_MAINTENANCE_TYPE' });
  // A client stub fails if invoked because a malformed calendar day must fail before querying.
  await assert.rejects(createWorkOrder({ query() { throw new Error('consulta inesperada'); } }, planner,
    { ...order, dueAt: '2026-02-31T08:00:00Z' }), { code: 'INVALID_MAINTENANCE_DATE' });
  await assert.rejects(listMaintenancePlanDeadlines(null, { ...planner, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(listMaintenancePlanDeadlines(null, planner, { days: '91' }), { code: 'INVALID_MAINTENANCE_DEADLINE_WINDOW' });
  await assert.rejects(listMaintenancePlanDeadlines(null, planner, { assetCode: 'M 01' }), { code: 'INVALID_MAINTENANCE_PLAN_ASSET' });
  await assert.rejects(listMaintenancePlanDeadlines(null, planner, { deadlineStatus: 'CLOSED' }), { code: 'INVALID_MAINTENANCE_DEADLINE_STATUS' });
  await assert.rejects(listMaintenancePlanDeadlines(null, planner, { orderStatus: 'COMPLETED' }), { code: 'INVALID_MAINTENANCE_DEADLINE_STATUS' });
  await assert.rejects(listMaintenancePlanDeadlines(null, planner, { limit: '101' }), { code: 'INVALID_MAINTENANCE_DEADLINE_LIMIT' });
  await assert.rejects(listMaintenancePlanDeadlines(null, planner, { cursor: 'invalido' }), { code: 'INVALID_MAINTENANCE_DEADLINE_CURSOR' });
  await assert.rejects(exportMaintenancePlanDeadlines(null, { ...planner, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(exportMaintenancePlanDeadlines(null, planner, { days: '91' }), { code: 'INVALID_MAINTENANCE_DEADLINE_WINDOW' });
  await assert.rejects(getMaintenancePlanCoverage(null, { ...planner, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(getMaintenancePlanCoverage(null, planner, { status: 'UNKNOWN' }), { code: 'INVALID_MAINTENANCE_COVERAGE_FILTER' });
  await assert.rejects(getMaintenancePlanCoverage(null, planner, { limit: '101' }), { code: 'INVALID_MAINTENANCE_COVERAGE_FILTER' });
  await assert.rejects(exportMaintenancePlanCoverage(null, { ...planner, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(exportMaintenancePlanCoverage(null, planner, { status: 'UNKNOWN' }), { code: 'INVALID_MAINTENANCE_COVERAGE_FILTER' });
  await assert.rejects(exportMaintenancePlanCoverage(null, planner, { limit: '101' }), { code: 'INVALID_MAINTENANCE_COVERAGE_FILTER' });
  await assert.rejects(listMaintenanceWorkOrderWorklist(null, { ...planner, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(listMaintenanceWorkOrderWorklist(null, planner, { cursor: 'bad' }), { code: 'INVALID_CURSOR' });
  await assert.rejects(listMaintenanceWorkOrderWorklist(null, planner, { priority: 'COMPLETED' }), { code: 'INVALID_MAINTENANCE_WORKLIST_FILTER' });
  await assert.rejects(listMaintenanceWorkOrderWorklist(null, planner, { deadlineStatus: 'COMPLETED' }), { code: 'INVALID_MAINTENANCE_WORKLIST_FILTER' });
  await assert.rejects(exportMaintenanceWorkOrderWorklist(null, { ...planner, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(exportMaintenanceWorkOrderWorklist(null, planner, { cursor: 'bad' }), { code: 'INVALID_CURSOR' });
  await assert.rejects(exportMaintenanceWorkOrderWorklist(null, planner, { limit: '101' }), { code: 'INVALID_MAINTENANCE_WORKLIST_FILTER' });
  await assert.rejects(listMaintenanceDowntime(null, { ...tech, role: 'requester' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(listMaintenanceDowntime(null, tech, { from: '2025-02-29', to: '2025-03-01' }),
    { code: 'INVALID_MAINTENANCE_DOWNTIME_RANGE' });
  await assert.rejects(listMaintenanceDowntime(null, tech, { from: '2025-02-28', to: '2025-02-27' }),
    { code: 'INVALID_MAINTENANCE_DOWNTIME_RANGE' });
  await assert.rejects(listMaintenancePartCostBasisQueue(null, planner, { status: 'ALL' }), { code: 'MAINTENANCE_PART_BASIS_DENIED' });
  await assert.rejects(listMaintenancePartCostBasisQueue(null, { ...planner, role: 'controller' }, { status: 'OPEN' }),
    { code: 'MAINTENANCE_PART_BASIS_INVALID_STATUS' });
});

test('opera ordens com isolamento, segregação de funções, reserva exclusiva de indisponibilidade e histórico', { skip: !testUrl }, async t => {
  const schema = `erp_maintenance_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      '../accounting/009-chart-of-accounts.sql',
      '../master-data/005-master-data.sql', './013-maintenance.sql', './037-maintenance-plans.sql',
      './038-maintenance-plan-timezone.sql', './042-maintenance-parts.sql', './097-maintenance-part-reversals.sql',
      './126-maintenance-part-cost-basis.sql', './131-maintenance-part-account-mapping.sql', './133-maintenance-part-posting-drafts.sql',
      './192-maintenance-part-valuation-declarations.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a', 'sp', 'São Paulo', 'BR-SP'), ('a', 'mg', 'Minas Gerais', 'BR-MG'), ('b', 'sp', 'São Paulo', 'BR-SP')");
  });

  const asset = { code: 'M-01', name: 'Máquina de teste' };
  await createAsset(db, planner, asset);
  await createAsset(db, { ...planner, branchId: 'mg' }, asset);
  await assert.rejects(createAsset(db, planner, asset), { code: 'DUPLICATE_ASSET_CODE' });
  assert.equal((await listAssets(db, tech)).assets.length, 1);
  assert.equal((await listAssets(db, { ...tech, companyId: 'b' })).assets.length, 0);
  await t.test('recorta a indisponibilidade nas datas UTC e mantém os totais ao paginar', async () => {
    await db.query("INSERT INTO erp_branch VALUES ('a', 'am', 'Amazonas', 'BR-AM')");
    const local = { ...planner, branchId: 'am' };
    await createAsset(db, local, asset);
    await createAsset(db, local, { ...asset, code: 'M-02' });
    await db.query(`INSERT INTO erp_maintenance_order
      (id, company_id, branch_id, asset_code, type, summary, status, downtime,
       requested_at, started_at, finished_at, requested_by, started_by, finished_by)
      SELECT ('2e2806c8-f446-4593-bcb6-980715882f0' || n)::uuid, 'a', 'am', asset, 'corrective', 'Teste', status, downtime,
        start_at, start_at, finish_at, 'planner', 'tech', CASE WHEN finish_at IS NOT NULL THEN 'tech' END
      FROM (VALUES
        (1, 'M-01', 'CANCELLED', true, '2025-04-19 22:00Z'::timestamptz, '2025-04-20 01:00Z'::timestamptz),
        (2, 'M-01', 'COMPLETED', true, '2025-04-20 10:00Z', '2025-04-21 01:00Z'),
        (3, 'M-01', 'COMPLETED', false, '2025-04-20 00:00Z', '2025-04-20 01:00Z'),
        (4, 'M-01', 'COMPLETED', true, '2025-04-19 21:00Z', '2025-04-19 22:00Z'),
        (5, 'M-02', 'IN_PROGRESS', true, '2025-04-20 11:00Z', NULL)
      ) fixture(n, asset, status, downtime, start_at, finish_at)`);
    const selection = { from: '2025-04-20', to: '2025-04-20', observedAt: '2025-04-20T12:00:00.000Z', assetCode: 'M-01', limit: '1' };
    const firstPage = await listMaintenanceDowntime(db, local, selection);
    assert.equal(firstPage.total, '2');
    assert.equal(firstPage.totalSeconds, '10800');
    const [cancelled] = firstPage.intervals;
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.durationSeconds, '3600');
    assert.equal(cancelled.coveredFrom.toISOString(), '2025-04-20T00:00:00.000Z');
    const secondPage = await listMaintenanceDowntime(db, local, { ...selection, cursor: firstPage.nextCursor });
    const [openAtCutoff] = secondPage.intervals;
    assert.equal(secondPage.totalSeconds, firstPage.totalSeconds);
    assert.equal(secondPage.nextCursor, null);
    assert.equal(openAtCutoff.status, 'IN_PROGRESS');
    assert.equal(openAtCutoff.finishedAt, null);
    assert.equal(openAtCutoff.durationSeconds, '7200');
    assert.equal(openAtCutoff.coveredTo.toISOString(), selection.observedAt);
    const endOfDay = await listMaintenanceDowntime(db, local, { ...selection, observedAt: '2025-04-22T00:00:00.000Z', limit: '2' });
    assert.equal(endOfDay.totalSeconds, '54000');
    assert.equal(endOfDay.intervals[1].coveredTo.toISOString(), '2025-04-21T00:00:00.000Z');
    assert.equal((await listMaintenanceDowntime(db, local, { ...selection, assetCode: undefined })).total, '3');
    const criteria = { ...selection, assetCode: undefined, status: 'IN_PROGRESS', minDurationMinutes: '60' };
    const filtered = await listMaintenanceDowntime(db, local, criteria);
    assert.equal(filtered.filters.status, 'IN_PROGRESS');
    assert.equal(filtered.filters.minDurationMinutes, 60);
    assert.equal(filtered.total, '2');
    assert.equal(filtered.totalSeconds, '10800');
    assert.equal(filtered.intervals[0].id, openAtCutoff.id);
    const filteredNext = await listMaintenanceDowntime(db, local, { ...criteria, cursor: filtered.nextCursor });
    assert.equal(filteredNext.total, filtered.total);
    assert.equal(filteredNext.totalSeconds, filtered.totalSeconds);
    assert.equal(filteredNext.intervals[0].durationSeconds, '3600');
    assert.equal(filteredNext.nextCursor, null);
    const byAsset = { ...criteria, summarizeByAsset: '1' };
    const summarized = await listMaintenanceDowntime(db, local, byAsset);
    assert.deepEqual(summarized.assetSummary, [
      { assetCode: 'M-01', intervalCount: '1', totalSeconds: '7200' },
      { assetCode: 'M-02', intervalCount: '1', totalSeconds: '3600' },
    ]);
    assert.equal(summarized.filters.summarizeByAsset, '1');
    assert.deepEqual(summarized.intervals, filtered.intervals);
    const nextAssetPage = await listMaintenanceDowntime(db, local,
      { ...byAsset, observedAt: summarized.filters.observedAt, cursor: summarized.nextCursor });
    assert.deepEqual(nextAssetPage.assetSummary, summarized.assetSummary);
    assert.deepEqual(nextAssetPage.intervals, filteredNext.intervals);
    await assert.rejects(listMaintenanceDowntime(null, local, { ...criteria, summarizeByAsset: '0' }),
      { code: 'INVALID_MAINTENANCE_DOWNTIME_ASSET_SUMMARY' });
    const tooShort = await listMaintenanceDowntime(db, local, { ...selection, status: 'CANCELLED', minDurationMinutes: '61' });
    assert.deepEqual(tooShort.intervals, []);
    assert.equal(tooShort.totalSeconds, '0');
    const afterCompletion = await listMaintenanceDowntime(db, local, { ...selection, status: 'COMPLETED',
      observedAt: endOfDay.filters.observedAt, minDurationMinutes: '840' });
    assert.equal(afterCompletion.totalSeconds, '50400');
    await assert.rejects(listMaintenanceDowntime(null, local, { ...selection, status: 'REQUESTED' }),
      { code: 'INVALID_MAINTENANCE_DOWNTIME_STATUS' });
    await assert.rejects(listMaintenanceDowntime(null, local, { ...selection, minDurationMinutes: '1\n' }),
      { code: 'INVALID_MAINTENANCE_DOWNTIME_DURATION' });
    assert.equal((await listMaintenanceDowntime(db, { ...local, branchId: 'sp' }, selection)).totalSeconds, '0');
    assert.equal((await listMaintenanceDowntime(db, { ...local, companyId: 'b' }, selection)).total, '0');
  });
  await t.test('exporta a página do cadastro de ativos com o cursor e o escopo da listagem', async () => {
    await db.query("INSERT INTO erp_branch VALUES ('a', 'rj', 'Rio de Janeiro', 'BR-RJ')");
    const exportPlanner = { ...planner, branchId: 'rj' };
    const exportTech = { ...tech, branchId: 'rj' };
    await createAsset(db, exportPlanner, asset);
    await db.query(`INSERT INTO erp_maintenance_asset (company_id, branch_id, code, name, created_by)
      SELECT 'a', 'rj', 'Z-' || lpad(n::text, 3, '0'), 'Ativo ' || n, 'planner' FROM generate_series(1, 100) n`);
    const firstPage = await listAssets(db, exportTech);
    assert.equal(firstPage.assets.length, 100);
    assert.equal(firstPage.nextCursor, 'Z-099');
    assert.deepEqual(await exportMaintenanceAssets(db, exportTech), { schemaVersion: 1, filters: { cursor: null }, ...firstPage });
    const cursor = firstPage.nextCursor;
    const secondPage = await listAssets(db, exportPlanner, { cursor });
    assert.deepEqual(secondPage.assets.map(row => row.code), ['Z-100']);
    assert.equal(secondPage.nextCursor, null);
    assert.deepEqual(await exportMaintenanceAssets(db, exportPlanner, { cursor: ` ${cursor} ` }), {
      schemaVersion: 1, filters: { cursor }, ...secondPage,
    });
    const remote = await exportMaintenanceAssets(db, { ...tech, branchId: 'mg' });
    assert.deepEqual(remote.assets.map(row => row.code), [asset.code]);
    assert.equal(remote.nextCursor, null);
    assert.deepEqual(await exportMaintenanceAssets(db, { ...tech, companyId: 'b' }), {
      schemaVersion: 1, filters: { cursor: null }, assets: [], nextCursor: null,
    });
    await createAsset(db, exportPlanner, { code: 'ZZ-101', name: 'Ativo 100% auxiliar' });
    const matching = await listAssets(db, exportTech, { q: 'ATIVO' });
    assert.equal(matching.assets.length, 100);
    assert.equal(matching.nextCursor, 'Z-100');
    const selection = { q: '  ATIVO  ', cursor: matching.nextCursor };
    const matchingNext = await listAssets(db, exportTech, selection);
    assert.deepEqual(matchingNext.assets.map(row => row.code), ['ZZ-101']);
    assert.equal(matchingNext.nextCursor, null);
    assert.deepEqual(await exportMaintenanceAssets(db, exportTech, selection), {
      schemaVersion: 1, filters: { q: 'ATIVO', cursor: 'Z-100' }, ...matchingNext,
    });
    assert.deepEqual((await listAssets(db, exportTech, { q: '%' })).assets.map(row => row.code), ['ZZ-101']);
    assert.deepEqual((await listAssets(db, exportTech, { q: 'm-01' })).assets.map(row => row.code), [asset.code]);
    assert.deepEqual((await listAssets(db, exportTech, { q: 'MÁQUINA'.normalize('NFD') })).assets.map(row => row.code), [asset.code]);
    assert.deepEqual((await listAssets(db, tech, { q: 'auxiliar' })).assets, []);
  });
  const create = (data = order) => transaction(db, client => createWorkOrder(client, planner, data));
  const act = (person, id, action, body) => transaction(db, client => applyWorkOrderAction(client, person, id, action, body));
  const first = await create();
  const second = await create({ ...order, type: 'preventive', dueAt: '2026-12-30T14:00:00Z' });
  const actionOptions = { orderActions: '1' };
  const available = { allowed: true, blocker: null };
  const blocked = blocker => ({ allowed: false, blocker });
  const orderActionsFor = async (actor, orderId, options = actionOptions) => (await getWorkOrder(db, actor, orderId, options)).orderActions;
  assert.deepEqual(await orderActionsFor(tech, first.id), { start: available, startDowntime: available,
    finish: blocked('MAINTENANCE_INVALID_STATE'), cancel: blocked('MAINTENANCE_ACCESS_DENIED') });
  assert.deepEqual((await orderActionsFor(planner, first.id)).cancel, available);
  assert.deepEqual((await orderActionsFor({ ...tech, id: planner.id }, first.id)).start, blocked('MAINTENANCE_SEGREGATION_REQUIRED'));
  await assert.rejects(getWorkOrder(db, tech, first.id, { orderActions: '0' }), { code: 'INVALID_MAINTENANCE_ORDER_ACTIONS' });
  await assert.rejects(act(planner, first.id, 'start', { downtime: true }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(act({ ...tech, id: planner.id }, first.id, 'start', { downtime: true }), { code: 'MAINTENANCE_SEGREGATION_REQUIRED' });
  await assert.rejects(getWorkOrder(db, { ...tech, branchId: 'mg' }, first.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
  await assert.rejects(getWorkOrder(db, { ...tech, companyId: 'b' }, first.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
  const simultaneous = await Promise.allSettled([
    act(tech, first.id, 'start', { downtime: true }),
    act(tech, second.id, 'start', { downtime: true }),
  ]);
  const running = simultaneous.find(result => result.status === 'fulfilled').value;
  const waiting = running.id === first.id ? second : first;
  assert.equal(simultaneous.find(result => result.status === 'rejected').reason.code, 'ASSET_DOWNTIME_CONFLICT');
  const waitingOrder = await getWorkOrder(db, tech, waiting.id, actionOptions);
  assert.deepEqual(waitingOrder.orderActions.start, available);
  assert.deepEqual(waitingOrder.orderActions.startDowntime, blocked('ASSET_DOWNTIME_CONFLICT'));
  assert.deepEqual(await exportMaintenanceWorkOrder(db, tech, waiting.id, actionOptions), { schemaVersion: 1, order: waitingOrder });
  assert.deepEqual((await orderActionsFor(tech, running.id)).finish, available);
  assert.deepEqual((await orderActionsFor(planner, running.id)).cancel, available);
  const historicalActions = await orderActionsFor(tech, running.id, {
    ...actionOptions, asOf: new Date(running.startedAt).toISOString().slice(0, 10),
  });
  assert.ok(Object.values(historicalActions).every(action => !action.allowed && action.blocker === 'MAINTENANCE_ORDER_HISTORICAL_READ_ONLY'));
  const parallel = await create();
  await act(tech, parallel.id, 'start', { downtime: false });
  const firstWorklistPage = await listMaintenanceWorkOrderWorklist(db, tech, { limit: '1' });
  assert.deepEqual(firstWorklistPage.workOrders.map(row => [row.id, row.priority]), [[running.id, 'ACTIVE_DOWNTIME']]);
  const secondWorklistPage = await listMaintenanceWorkOrderWorklist(db, planner, { cursor: firstWorklistPage.nextCursor });
  assert.deepEqual(secondWorklistPage.workOrders.map(row => [row.id, row.priority]), [[parallel.id, 'IN_PROGRESS'], [waiting.id, 'REQUESTED']]);
  assert.equal(secondWorklistPage.nextCursor, null);
  assert.deepEqual(firstWorklistPage.summary.map(row => [row.priority, row.orderCount]), [
    ['ACTIVE_DOWNTIME', '1'], ['IN_PROGRESS', '1'], ['REQUESTED', '1'],
  ]);
  assert.deepEqual(secondWorklistPage.summary, firstWorklistPage.summary);
  assert.deepEqual(await exportMaintenanceWorkOrderWorklist(db, tech, { limit: '1' }), { schemaVersion: 1, ...firstWorklistPage });
  const assetFilters = { assetCode: ' M-01 ', cursor: firstWorklistPage.nextCursor, limit: 1 };
  const assetPage = await listMaintenanceWorkOrderWorklist(db, tech, assetFilters);
  assert.deepEqual(assetPage.workOrders.map(row => row.id), [parallel.id]);
  assert.deepEqual(await exportMaintenanceWorkOrderWorklist(db, tech, assetFilters), { schemaVersion: 1, ...assetPage });
  const emptyWorklist = { workOrders: [], summary: [], nextCursor: null };
  const dateFilters = { requestedFrom: '2001-01-02', requestedTo: '2001-01-02', limit: '1' };
  const rollbackDateFixture = new Error('Encerrar cenário de datas de solicitação');
  await assert.rejects(transaction(db, async client => {
    const dated = [];
    for (const instant of ['2001-01-01T23:59:59.999999Z', '2001-01-02T00:00:00Z', '2001-01-02T23:59:59.999999Z', '2001-01-03T00:00:00Z']) {
      const created = await createWorkOrder(client, planner, order);
      await client.query('UPDATE erp_maintenance_order SET requested_at = $1 WHERE id = $2', [instant, created.id]);
      dated.push(created.id);
    }
    const rangePage = await listMaintenanceWorkOrderWorklist(client, tech, dateFilters);
    assert.deepEqual(rangePage.workOrders.map(row => row.id), [dated[1]]);
    assert.equal(rangePage.summary[0].orderCount, '2');
    assert.equal(rangePage.summary[0].oldestRequestedAt, '2001-01-02T00:00:00.000Z');
    const continuation = { ...dateFilters, cursor: rangePage.nextCursor };
    const nextRangePage = await listMaintenanceWorkOrderWorklist(client, planner, continuation);
    assert.deepEqual(nextRangePage.workOrders.map(row => row.id), [dated[2]]);
    assert.deepEqual(nextRangePage.summary, rangePage.summary);
    assert.equal(nextRangePage.nextCursor, null);
    assert.deepEqual(await exportMaintenanceWorkOrderWorklist(client, planner, continuation), {
      schemaVersion: 1, ...nextRangePage, filters: { requestedFrom: dateFilters.requestedFrom, requestedTo: dateFilters.requestedTo },
    });
    assert.deepEqual(await listMaintenanceWorkOrderWorklist(client, { ...tech, branchId: 'mg' }, dateFilters), emptyWorklist);
    await client.query(`UPDATE erp_maintenance_order SET due_at = CASE WHEN id = $1
      THEN statement_timestamp() - interval '2 hours 1 minute'
      ELSE statement_timestamp() - interval '4 hours 1 minute' END WHERE id IN ($1, $2)`, [dated[1], dated[2]]);
    const overdueFilters = { ...dateFilters, minOverdueHours: '2' };
    const overduePage = await listMaintenanceWorkOrderWorklist(client, tech, overdueFilters);
    assert.deepEqual(overduePage.workOrders.map(row => [row.id, row.overdueHours]), [[dated[1], '2']]);
    assert.equal(overduePage.summary[0].maxOverdueHours, '4');
    assert.equal(overduePage.summary[0].orderCount, '2');
    const overdueNext = await exportMaintenanceWorkOrderWorklist(client, tech, { ...overdueFilters, cursor: overduePage.nextCursor });
    assert.deepEqual(overdueNext.summary, overduePage.summary);
    assert.deepEqual(overdueNext.workOrders.map(row => [row.id, row.overdueHours]), [[dated[2], '4']]);
    assert.deepEqual(overdueNext.filters, { requestedFrom: dateFilters.requestedFrom, requestedTo: dateFilters.requestedTo, minOverdueHours: 2 });
    assert.deepEqual((await listMaintenanceWorkOrderWorklist(client, tech, { ...overdueFilters, minOverdueHours: 3 }))
      .workOrders.map(row => row.id), [dated[2]]);
    assert.deepEqual(await listMaintenanceWorkOrderWorklist(client, tech, { ...overdueFilters, deadlineStatus: 'NO_DEADLINE' }), emptyWorklist);
    throw rollbackDateFixture;
  }), error => error === rollbackDateFixture);
  for (const selection of [{ requestedTo: '2001-02-29' }, { requestedFrom: '2001-01-03', requestedTo: '2001-01-02' }]) {
    await assert.rejects(listMaintenanceWorkOrderWorklist(null, tech, selection), { code: 'INVALID_MAINTENANCE_WORKLIST_DATE_RANGE' });
  }
  for (const minOverdueHours of ['1.5', '-1', '2147483648', null]) {
    await assert.rejects(listMaintenanceWorkOrderWorklist(null, tech, { minOverdueHours }),
      { code: 'INVALID_MAINTENANCE_WORKLIST_OVERDUE_HOURS' });
  }
  assert.deepEqual(await listMaintenanceWorkOrderWorklist(db, tech, { assetCode: 'OTHER' }), emptyWorklist);
  await assert.rejects(listMaintenanceWorkOrderWorklist(null, tech, { assetCode: 'M%01' }), { code: 'INVALID_ASSET_CODE' });
  const exportFilters = { cursor: firstWorklistPage.nextCursor, type: waiting.type, priority: 'REQUESTED', limit: '1' };
  assert.deepEqual(await exportMaintenanceWorkOrderWorklist(db, planner, exportFilters), {
    schemaVersion: 1, workOrders: [secondWorklistPage.workOrders[1]], nextCursor: null, summary: [firstWorklistPage.summary[2]],
  });
  const correctiveWorklist = await listMaintenanceWorkOrderWorklist(db, tech, { type: 'corrective' });
  assert.ok(correctiveWorklist.workOrders.every(row => row.type === 'corrective' && row.dueAt === null));
  const preventiveWorklist = await listMaintenanceWorkOrderWorklist(db, tech, { type: 'preventive' });
  assert.equal(preventiveWorklist.workOrders[0].dueAt.toISOString(), '2026-12-30T14:00:00.000Z');
  assert.deepEqual(await listMaintenanceWorkOrderWorklist(db, { ...tech, branchId: 'mg' }), emptyWorklist);
  assert.deepEqual(await listMaintenanceWorkOrderWorklist(db, { ...tech, companyId: 'b' }), emptyWorklist);
  for (const scope of [{ branchId: 'mg' }, { companyId: 'b' }]) {
    assert.deepEqual(await exportMaintenanceWorkOrderWorklist(db, { ...tech, ...scope }), { schemaVersion: 1, ...emptyWorklist });
  }
  const withoutDeadline = await listMaintenanceWorkOrderWorklist(db, tech, { deadlineStatus: 'NO_DEADLINE' });
  assert.deepEqual(new Set(withoutDeadline.workOrders.map(row => row.id)), new Set([first.id, parallel.id]));
  assert.ok(withoutDeadline.summary.every(row => row.orderCount === row.noDeadlineCount));
  const rollbackDeadlineFixture = new Error('Encerrar cenário de prazo');
  await assert.rejects(transaction(db, async client => {
    const past = await createWorkOrder(client, planner, { ...order, dueAt: '2000-01-01T00:00:00Z' });
    const aged = await listMaintenanceWorkOrderWorklist(client, tech, { type: 'corrective', deadlineStatus: 'OVERDUE' });
    assert.deepEqual(aged.workOrders.map(row => [row.id, row.deadlineStatus]), [[past.id, 'OVERDUE']]);
    assert.deepEqual(aged.summary, [{ priority: 'REQUESTED', orderCount: '1', overdueCount: '1', noDeadlineCount: '0',
      oldestRequestedAt: past.requestedAt.toISOString() }]);
    throw rollbackDeadlineFixture;
  }), error => error === rollbackDeadlineFixture);
  const done = await act(tech, running.id, 'finish', { reason: 'Serviço validado' });
  assert.equal(done.status, 'COMPLETED');
  const next = await act(tech, waiting.id, 'start', { downtime: true });
  assert.ok(+next.startedAt >= +done.finishedAt);
  await assert.rejects(act(planner, next.id, 'cancel', {}), { code: 'INVALID_MAINTENANCE_INPUT' });
  await act(planner, next.id, 'cancel', { reason: 'Material indisponível' });
  const detail = await getWorkOrder(db, tech, next.id);
  assert.deepEqual(await exportMaintenanceWorkOrder(db, tech, next.id), { schemaVersion: 1, order: detail });
  await assert.rejects(exportMaintenanceWorkOrder(db, { ...tech, branchId: 'mg' }, next.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
  await assert.rejects(exportMaintenanceWorkOrder(null, { ...tech, role: 'requester' }, next.id), { code: 'MAINTENANCE_ACCESS_DENIED' });
  assert.deepEqual(detail.history.map(({ action, beforeStatus, afterStatus, actorId }) => [action, beforeStatus, afterStatus, actorId]), [
    ['request', null, 'REQUESTED', planner.id], ['start', 'REQUESTED', 'IN_PROGRESS', tech.id],
    ['cancel', 'IN_PROGRESS', 'CANCELLED', planner.id],
  ]);
  assert.equal(detail.history[2].reason, 'Material indisponível');
  assert.ok(+detail.finishedAt >= +detail.startedAt);
  const rollbackDossierFixture = new Error('Encerrar cenário de dossiê histórico');
  await assert.rejects(transaction(db, async client => {
    const historicalId = randomUUID();
    await client.query(`INSERT INTO erp_maintenance_order
      (id, company_id, branch_id, asset_code, type, summary, status, downtime, requested_by, started_by, finished_by,
        requested_at, started_at, finished_at)
      VALUES ($1, 'a', 'sp', 'M-01', 'corrective', 'Ensaio de corte', 'CANCELLED', true, $2, $3, $2,
        '2000-01-01T23:59:59.999999Z', '2000-01-02T00:00:00Z', '2000-01-03T00:00:00Z')`, [historicalId, planner.id, tech.id]);
    await client.query(`INSERT INTO erp_maintenance_order_history
      (company_id, branch_id, order_id, action, actor_id, before_status, after_status, reason, occurred_at)
      VALUES ('a', 'sp', $1, 'request', $2, NULL, 'REQUESTED', NULL, '2000-01-01T23:59:59.999999Z'),
        ('a', 'sp', $1, 'start', $3, 'REQUESTED', 'IN_PROGRESS', NULL, '2000-01-02T00:00:00Z'),
        ('a', 'sp', $1, 'cancel', $2, 'IN_PROGRESS', 'CANCELLED', 'Ensaio', '2000-01-03T00:00:00Z')`, [historicalId, planner.id, tech.id]);
    const requestDay = await getWorkOrder(client, tech, historicalId, { asOf: '2000-01-01' });
    assert.deepEqual([requestDay.status, requestDay.downtime, requestDay.startedAt, requestDay.startedBy],
      ['REQUESTED', false, null, null]);
    assert.deepEqual(requestDay.history.map(event => event.action), ['request']);
    const asOf = '2000-01-02';
    const startDay = await getWorkOrder(client, tech, historicalId, { asOf });
    assert.deepEqual([startDay.status, startDay.downtime, startDay.finishedAt, startDay.finishedBy],
      ['IN_PROGRESS', true, null, null]);
    assert.deepEqual(startDay.history.map(event => event.action), ['request', 'start']);
    assert.deepEqual(await exportMaintenanceWorkOrder(client, tech, historicalId, { asOf }), { schemaVersion: 1, order: startDay });
    const cancelDay = await getWorkOrder(client, tech, historicalId, { asOf: '2000-01-03' });
    assert.equal(cancelDay.status, 'CANCELLED');
    assert.equal(cancelDay.history.at(-1).action, 'cancel');
    await assert.rejects(getWorkOrder(client, tech, historicalId, { asOf: '1999-12-31' }), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(getWorkOrder(client, { ...tech, branchId: 'mg' }, historicalId, { asOf }), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(getWorkOrder(null, tech, historicalId, { asOf: '2000-02-30' }), { code: 'INVALID_MAINTENANCE_ORDER_CUTOFF' });
    throw rollbackDossierFixture;
  }), error => error === rollbackDossierFixture);
  assert.equal((await listWorkOrders(db, tech, { assetCode: 'M-01' })).workOrders.length, 3);
  assert.deepEqual((await listMaintenanceWorkOrderWorklist(db, tech)).workOrders.map(row => row.id), [parallel.id]);
  const rollbackCompletionFixture = new Error('Encerrar cenário de conclusão por prazo');
  await assert.rejects(transaction(db, async client => {
    const byCompletion = { assetCode: 'M-01', completionStatus: 'ALL' };
    for (const [deadline, expected] of [['finished_at', 'ON_TIME'], ["finished_at - interval '1 microsecond'", 'LATE'], ['NULL', 'NO_DEADLINE']]) {
      await client.query(`UPDATE erp_maintenance_order SET due_at = ${deadline} WHERE id = $1`, [done.id]);
      const result = await listWorkOrders(client, tech, byCompletion);
      assert.deepEqual(result.workOrders.map(row => [row.id, row.completionStatus]), [[done.id, expected]]);
      assert.equal(result.total, '1');
      const selection = { ...byCompletion, completionStatus: expected, cursor: done.id };
      assert.deepEqual(await exportMaintenanceOrders(client, tech, selection), { schemaVersion: 1,
        filters: { ...selection, status: null }, workOrders: [], nextCursor: null, total: '1' });
    }
    assert.equal((await listWorkOrders(client, tech, { ...byCompletion, status: 'CANCELLED' })).total, '0');
    assert.equal((await listWorkOrders(client, { ...tech, branchId: 'mg' }, byCompletion)).total, '0');
    throw rollbackCompletionFixture;
  }), error => error === rollbackCompletionFixture);
  await assert.rejects(listWorkOrders(null, tech, { completionStatus: '' }), { code: 'INVALID_MAINTENANCE_COMPLETION_STATUS' });
  await assert.rejects(db.query('DELETE FROM erp_maintenance_order_history'), /append-only/);

  await t.test('filtra a situação do cadastro antes do limite e mantém o cursor no mesmo recorte', async () => {
    const remote = { ...tech, branchId: 'rj' };
    await db.query(`INSERT INTO erp_maintenance_order (id, company_id, branch_id, asset_code, type, summary, requested_by)
      SELECT lpad(to_hex(n), 32, '0')::uuid, 'a', 'rj', 'M-01', 'corrective', 'Solicitação de teste', 'planner'
      FROM generate_series(1, 101) AS n`);
    await db.query(`INSERT INTO erp_maintenance_order
      (id, company_id, branch_id, asset_code, type, summary, status, requested_by, finished_by, finished_at)
      SELECT lpad(to_hex(n), 32, '0')::uuid, 'a', 'rj', CASE WHEN n = 102 THEN 'Z-001' ELSE 'M-01' END,
        'corrective', 'Cancelamento de teste', 'CANCELLED', 'planner', 'planner', now() + interval '1 minute'
      FROM generate_series(102, 203) AS n`);
    const filter = { status: 'CANCELLED', assetCode: 'M-01' };
    const firstPage = await listWorkOrders(db, remote, filter);
    assert.equal(firstPage.workOrders.length, 100);
    assert.ok(firstPage.workOrders.every(row => row.status === filter.status && row.assetCode === filter.assetCode));
    assert.equal(firstPage.nextCursor, firstPage.workOrders.at(-1).id);
    const secondPage = await listWorkOrders(db, remote, { ...filter, cursor: firstPage.nextCursor });
    assert.deepEqual(secondPage.workOrders.map(row => row.id), ['00000000-0000-0000-0000-0000000000cb']);
    assert.equal(secondPage.nextCursor, null);
    assert.deepEqual(await exportMaintenanceOrders(db, remote, filter),
      { schemaVersion: 1, filters: { ...filter, cursor: null }, ...firstPage });
    assert.deepEqual(await exportMaintenanceOrders(db, remote, { ...filter, assetCode: ' M-01 ', cursor: firstPage.nextCursor.toUpperCase() }),
      { schemaVersion: 1, filters: { ...filter, cursor: firstPage.nextCursor }, ...secondPage });
    assert.deepEqual(await exportMaintenanceOrders(db, remote), {
      schemaVersion: 1, filters: { assetCode: null, cursor: null, status: null }, ...await listWorkOrders(db, remote),
    });
    assert.deepEqual((await listWorkOrders(db, tech, { status: 'CANCELLED' })).workOrders.map(row => row.id), [next.id]);
    assert.deepEqual(await listWorkOrders(db, { ...remote, companyId: 'b' }, filter), { workOrders: [], nextCursor: null });
    assert.deepEqual((await exportMaintenanceOrders(db, { ...remote, companyId: 'b' }, filter)).workOrders, []);
    await assert.rejects(exportMaintenanceOrders(db, { ...remote, role: 'requester' }, filter), { code: 'MAINTENANCE_ACCESS_DENIED' });
    await assert.rejects(listWorkOrders(db, remote, { status: '' }), { code: 'INVALID_MAINTENANCE_ORDER_STATUS' });
    await assert.rejects(listWorkOrders(db, remote, { ...filter, cursor: 'bad-cursor' }), { code: 'INVALID_CURSOR' });
  });

  await t.test('gera uma ocorrência preventiva por data local e preserva histórico sob concorrência', async () => {
    const input = { assetCode: 'M-01', summary: 'Inspecionar a lubrificação', firstDueOn: '2020-07-01', intervalDays: 7 };
    const createPlan = (actor, data = input) => transaction(db, client => createMaintenancePlan(client, actor, data));
    const actPlan = (actor, id, action, version) => transaction(db,
      client => applyMaintenancePlanAction(client, actor, id, action, { version, reason: 'Ação de teste verificada' }));
    await assert.rejects(createPlan(tech), { code: 'MAINTENANCE_ACCESS_DENIED' });
    await assert.rejects(createPlan(planner, { ...input, firstDueOn: '2020-02-30' }), { code: 'INVALID_MAINTENANCE_PLAN' });
    const pending = await createPlan(planner, { ...input, firstDueOn: '2099-07-01' });
    assert.equal(pending.due, false);
    await assert.rejects(actPlan(planner, pending.id, 'generate', pending.version), { code: 'MAINTENANCE_PLAN_NOT_DUE' });
    const scheduled = await createPlan(planner);
    assert.equal(scheduled.timeZone, 'America/Sao_Paulo');
    assert.equal(scheduled.due, true);
    assert.deepEqual(await listMaintenancePlans(db, { ...tech, branchId: 'mg' }), { plans: [], nextCursor: null });
    const page = await listMaintenancePlans(db, tech);
    assert.equal(page.plans.length, 2);
    assert.deepEqual(await exportMaintenancePlans(db, tech), { schemaVersion: 1, filters: { cursor: null }, ...page });
    const selection = { status: 'ACTIVE', assetCode: ' m-01 ', dueFrom: '2020-07-01', dueTo: '2020-07-01' };
    const selected = await listMaintenancePlans(db, tech, selection);
    assert.deepEqual(selected.plans.map(plan => plan.id), [scheduled.id]);
    assert.deepEqual(await exportMaintenancePlans(db, tech, selection), {
      schemaVersion: 1, filters: { cursor: null, ...selection, assetCode: 'M-01' }, ...selected,
    });
    assert.deepEqual((await listMaintenancePlans(db, { ...tech, branchId: 'mg' }, selection)).plans, []);
    await assert.rejects(listMaintenancePlans(db, tech, { dueFrom: '2020-07-02', dueTo: '2020-07-01' }), {
      code: 'INVALID_MAINTENANCE_PLAN_DUE_RANGE',
    });
    const cursor = page.plans[0].id;
    assert.deepEqual(await exportMaintenancePlans(db, tech, { cursor }), {
      schemaVersion: 1, filters: { cursor }, plans: [page.plans[1]], nextCursor: null,
    });
    assert.deepEqual(await exportMaintenancePlans(db, { ...tech, branchId: 'mg' }, { cursor }), {
      schemaVersion: 1, filters: { cursor }, plans: [], nextCursor: null,
    });
    await assert.rejects(exportMaintenancePlans(db, tech, { cursor: 'invalid' }), { code: 'INVALID_CURSOR' });
    for (const status of ['UNKNOWN', '', ['ACTIVE'], null]) {
      await assert.rejects(exportMaintenancePlans(db, tech, { status }), { code: 'INVALID_MAINTENANCE_PLAN_STATUS' });
    }
    await assert.rejects(exportMaintenancePlans(db, { ...tech, role: 'warehouse' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
    await assert.rejects(getMaintenancePlan(db, { ...tech, branchId: 'mg' }, scheduled.id), { code: 'MAINTENANCE_PLAN_NOT_FOUND' });
    await assert.rejects(actPlan(tech, scheduled.id, 'generate', scheduled.version), { code: 'MAINTENANCE_ACCESS_DENIED' });
    assert.equal((await listWorkOrders(db, tech)).workOrders.length, 3);

    const pause = await actPlan(planner, scheduled.id, 'pause', scheduled.version);
    assert.equal(pause.plan.status, 'PAUSED');
    assert.deepEqual(await exportMaintenancePlans(db, tech, { status: 'PAUSED' }), {
      schemaVersion: 1, filters: { cursor: null, status: 'PAUSED' }, plans: [pause.plan], nextCursor: null,
    });
    await assert.rejects(actPlan(planner, scheduled.id, 'generate', pause.plan.version), { code: 'MAINTENANCE_PLAN_INVALID_STATE' });
    const resume = await actPlan(planner, scheduled.id, 'resume', pause.plan.version);
    const attempts = await Promise.allSettled([
      actPlan(planner, scheduled.id, 'generate', resume.plan.version),
      actPlan(planner, scheduled.id, 'generate', resume.plan.version),
    ]);
    const generated = attempts.find(attempt => attempt.status === 'fulfilled').value;
    assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'MAINTENANCE_PLAN_VERSION_CONFLICT');
    assert.equal(generated.plan.nextDueOn, '2020-07-08');
    assert.equal(generated.workOrder.dueAt.toISOString(), '2020-07-01T03:00:00.000Z');
    assert.equal(generated.workOrder.status, 'REQUESTED');
    assert.equal(generated.workOrder.type, 'preventive');
    assert.equal((await listWorkOrders(db, tech)).workOrders.length, 4);
    const detail = await getMaintenancePlan(db, tech, scheduled.id);
    const { history } = detail;
    assert.deepEqual(await exportMaintenancePlan(db, tech, scheduled.id.toUpperCase()), { schemaVersion: 1, plan: detail });
    await assert.rejects(exportMaintenancePlan(db, { ...tech, branchId: 'mg' }, scheduled.id), { code: 'MAINTENANCE_PLAN_NOT_FOUND' });
    assert.deepEqual(history.map(({ action, version }) => [action, version]), [['generate', 4], ['resume', 3], ['pause', 2], ['create', 1]]);
    assert.equal(history[0].orderId, generated.workOrder.id);
    assert.equal(history[0].dueOn, '2020-07-01');
    await assert.rejects(db.query('UPDATE erp_maintenance_plan_event SET reason = $1 WHERE order_id = $2', ['Alteração', generated.workOrder.id]), /append-only/);

    await db.query("INSERT INTO erp_branch VALUES ('a', 'lis', 'Lisboa', 'PT')");
    const portugal = { ...planner, branchId: 'lis' };
    await createAsset(db, portugal, asset);
    const portuguese = await createPlan(portugal);
    assert.equal(portuguese.timeZone, 'Europe/Lisbon');
    const portugueseOrder = await actPlan(portugal, portuguese.id, 'generate', portuguese.version);
    assert.equal(portugueseOrder.workOrder.dueAt.toISOString(), '2020-06-30T23:00:00.000Z');
    assert.notEqual(portugueseOrder.workOrder.id, generated.workOrder.id);
  });

  await t.test('aplica situação antes de paginar e exportar planos da filial', async () => {
    const branchId = 'pr';
    const filteredPlanner = { ...planner, branchId };
    const filteredTech = { ...tech, branchId };
    await db.query("INSERT INTO erp_branch VALUES ('a', 'pr', 'Paraná', 'BR-PR')");
    await createAsset(db, filteredPlanner, asset);
    await db.query(`INSERT INTO erp_maintenance_plan (id, company_id, branch_id, asset_code, summary, interval_days,
       first_due_on, next_due_on, status, created_by, time_zone)
      SELECT ('10000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'a', 'pr', 'M-01', 'Inspeção periódica', 7,
       DATE '2026-12-01', DATE '2026-12-01', CASE WHEN n <= 101 THEN 'ACTIVE' ELSE 'PAUSED' END, 'planner', 'America/Sao_Paulo'
      FROM generate_series(1, 203) AS ids(n)`);
    const first = await listMaintenancePlans(db, filteredTech, { status: 'PAUSED' });
    assert.equal(first.plans.length, 100);
    assert.ok(first.plans.every(plan => plan.status === 'PAUSED'));
    assert.equal(first.nextCursor, first.plans.at(-1).id);
    const selection = { status: 'PAUSED', cursor: first.nextCursor };
    const second = await listMaintenancePlans(db, filteredTech, selection);
    assert.equal(second.plans.length, 2);
    assert.ok(second.plans.every(plan => plan.status === 'PAUSED' && plan.id > selection.cursor));
    assert.equal(second.nextCursor, null);
    assert.deepEqual(await exportMaintenancePlans(db, filteredTech, selection), {
      schemaVersion: 1, filters: selection, ...second,
    });
    assert.deepEqual(await listMaintenancePlans(db, { ...filteredTech, branchId: 'mg' }, selection), { plans: [], nextCursor: null });
  });

  await t.test('reserva e consome estoque da filial e libera sobras ao encerrar a ordem', async () => {
    const item = { sku: 'ROLAMENTO-01', quantity: 3, reason: 'Separar rolamentos para a manutenção' };
    await db.query("INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('a', $1, 'Rolamento', 'UN')", [item.sku]);
    await db.query("INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand) VALUES ('a', 'sp', $1, 5)", [item.sku]);
    const workOrders = [await create(), await create()];
    const reserve = (person, workOrder, input = item) => transaction(db, client => reserveMaintenancePart(client, person, workOrder, input));
    const decide = (person, workOrder, part, action) => transaction(db, client =>
      actOnMaintenancePart(client, person, workOrder, part, action, { reason: 'Decisão de teste de manutenção' }));
    const balances = () => listStock(db, planner);
    await assert.rejects(reserve(tech, workOrders[0].id), { code: 'MAINTENANCE_PART_ACCESS_DENIED' });
    await assert.rejects(reserve(planner, workOrders[0].id, { ...item, sku: 'INEXISTENTE' }), { code: 'MAINTENANCE_PART_PRODUCT_NOT_FOUND' });
    const outcomes = await Promise.allSettled(workOrders.map(workOrder => reserve(planner, workOrder.id)));
    const success = outcomes.findIndex(result => result.status === 'fulfilled');
    const part = outcomes[success].value;
    const active = workOrders[success];
    const waiting = workOrders[1 - success];
    assert.equal(outcomes[1 - success].reason.code, 'STOCK_CONFLICT');
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 5, reserved: 3 }]);
    await assert.rejects(listMaintenanceParts(db, { ...tech, branchId: 'mg' }, active.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(decide(tech, active.id, part.id, 'consume'), { code: 'MAINTENANCE_PART_ORDER_STATE' });
    await act(tech, active.id, 'start', { downtime: false });
    await assert.rejects(decide(tech, waiting.id, part.id, 'release'), { code: 'MAINTENANCE_PART_ACCESS_DENIED' });
    await assert.rejects(decide(tech, active.id, randomUUID(), 'consume'), { code: 'MAINTENANCE_PART_NOT_FOUND' });
    const consumed = await decide(tech, active.id, part.id, 'consume');
    assert.equal(consumed.status, 'CONSUMED');
    assert.equal(consumed.decidedBy, tech.id);
    await assert.rejects(decide(tech, active.id, part.id, 'consume'), { code: 'MAINTENANCE_PART_ALREADY_DECIDED' });
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 2, reserved: 0 }]);
    const manual = await reserve(planner, active.id, { ...item, quantity: 1 });
    await decide(planner, active.id, manual.id, 'release');
    assert.deepEqual((await getMaintenanceReleaseEvidence(db, planner, active.id)).rows, [{
      sku: item.sku, releasedQuantity: '1', manualMovementQuantity: '1', orderCloseMovementQuantity: '0',
      quantityDifference: '0', movementCount: '1', invalidMovementCount: '0', status: 'MATCHED',
    }]);
    const unused = await reserve(planner, active.id, { ...item, quantity: 1 });
    const cancelled = await reserve(planner, waiting.id, { ...item, quantity: 1 });
    assert.deepEqual(await getMaintenanceReservationEvidence(db, planner, waiting.id), {
      schemaVersion: 1, orderId: waiting.id, rows: [{ sku: item.sku, originalQuantity: '1', openQuantity: '1',
        releasedQuantity: '0', consumedQuantity: '0', reservationMismatches: '0' }],
    });
    await act(tech, active.id, 'finish', { reason: 'Equipamento pronto' });
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 2, reserved: 1 }]);
    await act(planner, waiting.id, 'cancel', { reason: 'Trabalho cancelado' });
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 2, reserved: 0 }]);
    const finishedPartRegistry = await listMaintenanceParts(db, planner, active.id);
    const finishedParts = finishedPartRegistry.parts;
    assert.equal(finishedParts.find(row => row.id === unused.id).decisionReason, 'Equipamento pronto');
    assert.equal(finishedParts.find(row => row.id === part.id).status, 'CONSUMED');
    const exportedParts = await exportMaintenanceParts(db, tech, active.id.toUpperCase());
    assert.deepEqual(exportedParts, { schemaVersion: 1, orderId: active.id, ...finishedPartRegistry });
    assert.equal(exportedParts.parts.find(row => row.id === part.id).decidedBy, tech.id);
    await assert.rejects(exportMaintenanceParts(db, { ...tech, branchId: 'mg' }, active.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(exportMaintenanceParts(db, { ...tech, role: 'requester' }, active.id), { code: 'MAINTENANCE_PART_ACCESS_DENIED' });
    const cancelledParts = (await listMaintenanceParts(db, planner, waiting.id)).parts;
    assert.equal(cancelledParts.find(row => row.id === cancelled.id).status, 'RELEASED');
    assert.equal(cancelledParts.find(row => row.id === cancelled.id).decisionReason, 'Trabalho cancelado');
    await assert.rejects(reserve(planner, active.id, { ...item, quantity: 1 }), { code: 'MAINTENANCE_PART_ORDER_CLOSED' });
    await assert.rejects(db.query("UPDATE erp_maintenance_part SET reserve_reason = 'Alteração' WHERE id = $1", [part.id]), /cannot be rewritten/);
    const controller = { ...planner, id: 'control', role: 'controller' };
    const costEvidence = async () => (await getMaintenancePartCostEvidence(db, controller, active.id)).rows[0];
    const trace = (connection = db, options = {}) => getMaintenancePartMovementTrace(connection, controller, active.id,
      { sku: item.sku, ...options });
    await assert.rejects(getMaintenanceReservationEvidence(db, { ...controller, branchId: 'mg' }, active.id),
      { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(getMaintenanceReservationEvidence(null, { ...controller, role: 'requester' }, active.id),
      { code: 'MAINTENANCE_PART_COST_ACCESS_DENIED' });
    assert.deepEqual((await getMaintenanceReservationEvidence(db, controller, active.id)).rows, [{
      sku: item.sku, originalQuantity: '5', openQuantity: '0', releasedQuantity: '2', consumedQuantity: '3', reservationMismatches: '0',
    }]);
    const releaseEvidence = await getMaintenanceReleaseEvidence(db, controller, active.id);
    assert.deepEqual(releaseEvidence, { schemaVersion: 1, orderId: active.id, orderStatus: 'COMPLETED', rows: [{
      sku: item.sku, releasedQuantity: '2', manualMovementQuantity: '1', orderCloseMovementQuantity: '1',
      quantityDifference: '0', movementCount: '2', invalidMovementCount: '0', status: 'MATCHED',
    }] });
    assert.equal((await getMaintenanceReleaseEvidence(db, controller, waiting.id)).rows[0].status, 'MATCHED');
    await assert.rejects(getMaintenanceReleaseEvidence(db, { ...controller, branchId: 'mg' }, active.id),
      { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(getMaintenanceReleaseEvidence(null, { ...controller, role: 'requester' }, active.id),
      { code: 'MAINTENANCE_PART_COST_ACCESS_DENIED' });
    const reservationOnly = await getMaintenancePartMovementTrace(db, controller, waiting.id,
      { sku: item.sku, scope: 'with-reservations' });
    assert.deepEqual(reservationOnly.operations.map(row =>
      [row.sourceType, row.sourceId, row.expectedOnHandDelta, row.expectedReservedDelta, row.status]),
    [['maintenance_part_reserve', cancelled.id, '0', '1', 'MATCHED']]);
    await assert.rejects(trace(db, { scope: 'all' }), { code: 'INVALID_MAINTENANCE_PART_TRACE_SCOPE' });
    await assert.rejects(trace(db, { status: 'PENDING' }), { code: 'INVALID_MAINTENANCE_PART_TRACE_STATUS' });
    await assert.rejects(getMaintenancePartMovementTrace(db, { ...controller, branchId: 'mg' }, active.id, { sku: item.sku }),
      { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(getMaintenancePartMovementTrace(db, { ...controller, role: 'requester' }, active.id, { sku: item.sku }),
      { code: 'MAINTENANCE_PART_COST_ACCESS_DENIED' });
    await assert.rejects(trace(db, { sku: '' }), { code: 'INVALID_MAINTENANCE_PART_TRACE_SKU' });
    await assert.rejects(trace(db, { cursor: 'bad' }), { code: 'INVALID_MAINTENANCE_PART_TRACE_CURSOR' });
    assert.deepEqual((await trace(db, { sku: 'OUTRO' })).operations, []);
    await assert.rejects(getMaintenancePartCostEvidence(db, { ...controller, branchId: 'mg' }, active.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(getMaintenancePartCostEvidence(db, { ...controller, role: 'requester' }, active.id), { code: 'MAINTENANCE_PART_COST_ACCESS_DENIED' });
    assert.deepEqual((await getMaintenancePartCostEvidence(db, tech, waiting.id)).rows, []);
    const request = (quantity, source = part.id) => transaction(db, client => createMaintenancePartReversal(client, planner, active.id, source, {
      quantity, evidenceReference: 'Conferência de retorno no estoque', reason: 'Retorno de peça não utilizada',
    }));
    const review = (person, id, decision) => transaction(db, client => reviewMaintenancePartReversal(client, person, active.id, id, {
      decision, reason: 'Conferência do consumo e devolução',
    }));
    await assert.rejects(request(1, unused.id), { code: 'MAINTENANCE_PART_NOT_CONSUMED' });
    await assert.rejects(request(4), { code: 'MAINTENANCE_PART_REVERSAL_EXCEEDS_CONSUMED' });
    const attempts = await Promise.allSettled([request(2), request(2)]);
    const reversal = attempts.find(result => result.status === 'fulfilled').value;
    assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_REVERSAL_PENDING');
    assert.deepEqual(await costEvidence(), { sku: item.sku, consumedQuantity: '3', reversedQuantity: '0', netQuantity: '3',
      consumptionMismatches: '0', reversalMismatches: '0', status: 'NO_COST_BASIS' });
    const consumptionTrace = await trace();
    const [consumption] = consumptionTrace.operations;
    assert.equal(consumptionTrace.operations.length, 1);
    assert.equal(consumption.sourceId, part.id);
    assert.equal(consumption.partId, part.id);
    assert.equal(consumption.status, 'MATCHED');
    assert.deepEqual([consumption.expectedOnHandDelta, consumption.expectedReservedDelta], ['-3', '-3']);
    assert.deepEqual(consumption.movements.map(movement => [movement.sku, movement.onHandDelta, movement.reservedDelta]),
      [[item.sku, '-3', '-3']]);
    assert.match(consumption.movements[0].id, /^\d+$/);
    const costInput = { sku: item.sku, currency: 'BRL', unitCostMinor: '9007199254740993',
      evidenceReference: 'FONTE-INTERNA-01', reason: 'Valor unitário documentado' };
    const propose = () => transaction(db, client => createMaintenancePartCostBasis(client, planner, active.id, costInput));
    const reviewBasis = (actor, id, decision) => transaction(db, client => reviewMaintenancePartCostBasis(client, actor, active.id, id,
      { decision, reason: 'Parecer de custo' }));
    const postingPreview = async () => (await transaction(db, client => getMaintenancePartPostingPreview(client, controller, active.id),
      { consistentSnapshot: true })).rows[0];
    await assert.rejects(getMaintenancePartPostingPreview(db, { ...controller, branchId: 'mg' }, active.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    assert.equal((await postingPreview()).status, 'NO_COST_BASIS');
    const costRace = await Promise.allSettled([propose(), propose()]);
    const basis = costRace.find(result => result.status === 'fulfilled').value;
    assert.equal(costRace.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_BASIS_CONFLICT');
    assert.equal(basis.costMinor, '27021597764222979');
    assert.equal((await listMaintenancePartCostBasisQueue(db, controller)).entries[0].id, basis.id);
    assert.deepEqual((await postingPreview()).candidateLines, []);
    await assert.rejects(reviewBasis({ ...controller, id: planner.id }, basis.id, 'approve'), { code: 'MAINTENANCE_PART_BASIS_SEGREGATION' });
    assert.equal((await reviewBasis(controller, basis.id, 'approve')).status, 'APPROVED');
    assert.equal((await listMaintenancePartCostBasis(db, tech, active.id)).entries[0].basisStatus, 'CURRENT');
    const preview = await postingPreview();
    assert.equal(preview.status, 'MAPPING_REQUIRED');
    assert.equal(preview.basis.id, basis.id);
    assert.deepEqual(preview.candidateLines, [
      { side: 'DEBIT', role: 'MAINTENANCE_EXPENSE', amountMinor: '27021597764222979' },
      { side: 'CREDIT', role: 'INVENTORY_VALUATION', amountMinor: '27021597764222979' },
    ]);
    const accountingManager = { ...controller, id: 'accounting-manager', role: 'accounting_manager' };
    await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES
      ('a','MAINTENANCE_EXPENSE','Despesa de manutenção','EXPENSE',true),
      ('a','INVENTORY','Estoque','ASSET',true), ('a','INACTIVE','Ativo inativo','ASSET',true)`);
    await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'INACTIVE'");
    const mappingInput = { currency: 'BRL', debitAccount: 'MAINTENANCE_EXPENSE', creditAccount: 'INVENTORY', reason: 'Política interna conferida' };
    const proposeMapping = (input = mappingInput) => transaction(db, client => createMaintenancePartAccountMapping(client, accountingManager, input));
    const reviewMapping = (person, id) => transaction(db, client => reviewMaintenancePartAccountMapping(client, person, id,
      { decision: 'approve', reason: 'Contas conferidas' }));
    await assert.rejects(proposeMapping({ ...mappingInput, creditAccount: 'INACTIVE' }), { code: 'MAINTENANCE_PART_MAPPING_INVALID_ACCOUNTS' });
    await assert.rejects(proposeMapping({ ...mappingInput, debitAccount: 'INVENTORY', creditAccount: 'MAINTENANCE_EXPENSE' }),
      { code: 'MAINTENANCE_PART_MAPPING_INVALID_ACCOUNTS' });
    const mapping = await proposeMapping();
    assert.deepEqual((await listMaintenancePartAccountMappings(db, controller, { status: 'PENDING' })).mappings.map(row => row.id), [mapping.id]);
    assert.equal((await postingPreview()).status, 'MAPPING_REQUIRED');
    await assert.rejects(proposeMapping(), { code: 'MAINTENANCE_PART_MAPPING_PENDING' });
    await assert.rejects(reviewMapping({ ...controller, id: accountingManager.id }, mapping.id), { code: 'MAINTENANCE_PART_MAPPING_SEGREGATION' });
    assert.equal((await listMaintenancePartAccountMappings(db, { ...controller, branchId: 'mg' })).mappings.length, 0);
    await db.query("UPDATE erp_chart_account SET postable = false WHERE company_id = 'a' AND code = 'MAINTENANCE_EXPENSE'");
    await assert.rejects(reviewMapping(controller, mapping.id), { code: 'MAINTENANCE_PART_MAPPING_INVALID_ACCOUNTS' });
    await db.query("UPDATE erp_chart_account SET postable = true WHERE company_id = 'a' AND code = 'MAINTENANCE_EXPENSE'");
    assert.equal((await reviewMapping(controller, mapping.id)).status, 'APPROVED');
    const probeMappings = await db.connect();
    try {
      await probeMappings.query('BEGIN');
      await probeMappings.query(`INSERT INTO erp_maintenance_part_account_mapping
        (id, company_id, branch_id, currency, debit_account, credit_account, reason, created_by)
        SELECT drafts.id, 'a', 'sp', 'X' || chr(65 + ((ord - 1) / 26)::integer) || chr(65 + ((ord - 1) % 26)::integer),
          'MAINTENANCE_EXPENSE', 'INVENTORY', 'Propostas recentes para conferir o limite', $1
        FROM unnest($2::uuid[]) WITH ORDINALITY drafts(id, ord)`,
      [accountingManager.id, Array.from({ length: 101 }, () => randomUUID())]);
      const allMappings = await listMaintenancePartAccountMappings(probeMappings, controller);
      assert.equal(allMappings.truncated, true);
      assert.ok(!allMappings.mappings.some(row => row.id === mapping.id));
      const approvedMappings = await listMaintenancePartAccountMappings(probeMappings, accountingManager, { status: 'APPROVED' });
      assert.deepEqual(approvedMappings.mappings.map(row => row.id), [mapping.id]);
      assert.equal(approvedMappings.truncated, false);
      const pendingMappings = await listMaintenancePartAccountMappings(probeMappings, controller, { status: 'PENDING' });
      assert.equal(pendingMappings.truncated, true);
      assert.equal(pendingMappings.mappings.length, 100);
      assert.ok(pendingMappings.mappings.every(row => row.status === 'PENDING'));
      assert.deepEqual(await exportMaintenancePartAccountMappings(probeMappings, controller),
        { schemaVersion: 1, filters: { status: null }, ...allMappings });
      assert.deepEqual(await exportMaintenancePartAccountMappings(probeMappings, accountingManager, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedMappings });
      assert.deepEqual(await exportMaintenancePartAccountMappings(probeMappings, { ...controller, branchId: 'mg' }, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, mappings: [], truncated: false });
      await assert.rejects(exportMaintenancePartAccountMappings(probeMappings, tech, { status: 'APPROVED' }),
        { code: 'MAINTENANCE_PART_MAPPING_DENIED', statusCode: 403 });
      await assert.rejects(exportMaintenancePartAccountMappings(probeMappings, controller, { status: '' }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_STATUS', statusCode: 400 });
      assert.deepEqual(await listMaintenancePartAccountMappings(probeMappings, { ...controller, branchId: 'mg' }, { status: 'APPROVED' }),
        { mappings: [], truncated: false });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, tech, { status: 'APPROVED' }),
        { code: 'MAINTENANCE_PART_MAPPING_DENIED', statusCode: 403 });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, controller, { status: '' }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_STATUS', statusCode: 400 });
      const oldMappings = await listMaintenancePartAccountMappings(probeMappings, controller, { cursor: allMappings.nextCursor, limit: '2' });
      assert.equal(oldMappings.mappings.at(-1).id, mapping.id);
      assert.equal(oldMappings.mappings.length, 2);
      assert.equal(oldMappings.filteredCount, '102');
      assert.equal(oldMappings.nextCursor, null);
      assert.equal(oldMappings.truncated, false);
      const filters = { status: 'APPROVED', currency: ' brl ', limit: '1' };
      const brlMappings = await listMaintenancePartAccountMappings(probeMappings, controller, filters);
      assert.deepEqual(brlMappings.mappings.map(row => row.id), [mapping.id]);
      assert.equal(brlMappings.filteredCount, '1');
      assert.deepEqual(await exportMaintenancePartAccountMappings(probeMappings, controller, filters),
        { schemaVersion: 1, filters: { status: 'APPROVED', currency: 'BRL', limit: 1 }, ...brlMappings });
      const beyond = { status: 'APPROVED', currency: 'BRL', cursor: mapping.id, limit: '1' };
      assert.deepEqual(await exportMaintenancePartAccountMappings(probeMappings, controller, beyond),
        { schemaVersion: 1, filters: { ...beyond, limit: 1 }, mappings: [], truncated: false, nextCursor: null, filteredCount: '1' });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, controller, { ...beyond, currency: 'EUR' }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_CURSOR', statusCode: 400 });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, { ...controller, branchId: 'mg' }, beyond),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_CURSOR', statusCode: 400 });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, controller, { cursor: 'invalid' }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_CURSOR', statusCode: 400 });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, controller, { currency: 'BRA1' }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_CURRENCY', statusCode: 400 });
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, controller, { limit: '101' }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_LIMIT', statusCode: 400 });
      const firstPending = await listMaintenancePartAccountMappings(probeMappings, controller, { status: 'PENDING', limit: '1' });
      assert.equal(firstPending.filteredCount, '101');
      await reviewMaintenancePartAccountMapping(probeMappings, controller, firstPending.nextCursor,
        { decision: 'reject', reason: 'Conferência da âncora após revisão' });
      const secondPending = await listMaintenancePartAccountMappings(probeMappings, controller, {
        status: 'PENDING', limit: '1', cursor: firstPending.nextCursor,
      });
      assert.deepEqual(secondPending.mappings.map(row => row.id), [pendingMappings.mappings[1].id]);
      assert.equal(secondPending.filteredCount, '100');
      const [oldId, newId] = [randomUUID(), randomUUID()];
      for (const [id, created, reviewed] of [
        [oldId, '2026-01-01T18:00:00Z', '2026-01-02T23:59:59.999999Z'],
        [newId, '2026-01-02T23:59:59Z', '2026-01-03T00:00:00Z'],
      ]) {
        await probeMappings.query(`INSERT INTO erp_maintenance_part_account_mapping
          (id, company_id, branch_id, currency, debit_account, credit_account, reason, created_by, created_at)
          VALUES ($1, 'a', 'sp', 'EUR', 'MAINTENANCE_EXPENSE', 'INVENTORY', 'Teste histórico', $2, $3)`,
        [id, accountingManager.id, created]);
        await probeMappings.query(`UPDATE erp_maintenance_part_account_mapping
          SET status = 'APPROVED', reviewed_at = $2, reviewed_by = $3, review_reason = 'Aprovado' WHERE id = $1`,
        [id, reviewed, controller.id]);
      }
      const history = { asOf: '2026-01-02', currency: 'EUR', limit: '1' };
      const recent = await listMaintenancePartAccountMappings(probeMappings, controller, history);
      assert.equal(recent.filteredCount, '2');
      assert.deepEqual(recent.mappings.map(row => [row.id, row.status, row.reviewedAt, row.reviewedBy, row.reviewReason, row.latestApproved]),
        [[newId, 'PENDING', null, null, null, false]]);
      const prior = await listMaintenancePartAccountMappings(probeMappings, controller, { ...history, cursor: recent.nextCursor });
      assert.equal(prior.filteredCount, '2');
      assert.deepEqual(prior.mappings.map(row => [row.id, row.status, row.latestApproved]), [[oldId, 'APPROVED', true]]);
      const nextDay = await exportMaintenancePartAccountMappings(probeMappings, controller,
        { ...history, limit: '2', asOf: '2026-01-03', status: 'APPROVED' });
      assert.equal(nextDay.filters.asOf, '2026-01-03');
      assert.deepEqual(nextDay.mappings.map(row => [row.id, row.latestApproved]), [[newId, true], [oldId, false]]);
      await assert.rejects(listMaintenancePartAccountMappings(probeMappings, controller, { ...history, asOf: '2026-01-01', cursor: newId }),
        { code: 'MAINTENANCE_PART_MAPPING_INVALID_CURSOR' });
    } finally {
      await probeMappings.query('ROLLBACK');
      probeMappings.release();
    }
    const mapped = await postingPreview();
    assert.equal(mapped.status, 'MAPPED');
    assert.equal(mapped.mapping.id, mapping.id);
    assert.deepEqual(mapped.candidateLines.map(line => [line.account, line.amountMinor]), [
      ['MAINTENANCE_EXPENSE', '27021597764222979'], ['INVENTORY', '27021597764222979'],
    ]);
    const draftInput = { sku: item.sku, reason: 'Preparação contábil conferida' };
    const proposeDraft = (actor = planner) => transaction(db, client => createMaintenancePartPostingDraft(client, actor, active.id, draftInput));
    const reviewDraft = (actor, id, decision = 'approve') => transaction(db, client => reviewMaintenancePartPostingDraft(client, actor,
      active.id, id, { decision, reason: 'Parecer sobre as partidas propostas' }));
    const drafts = () => transaction(db, client => listMaintenancePartPostingDrafts(client, tech, active.id), { consistentSnapshot: true });
    const lookup = (id, actor = controller) => transaction(db, client => listMaintenancePartPostingDrafts(client,
      actor, active.id, { draftId: id }), { consistentSnapshot: true });
    const exportReadiness = (id, actor = controller) => transaction(db, client => exportMaintenancePartPostingReadiness(client,
      actor, active.id, { draftId: id }), { consistentSnapshot: true });
    const compareValuation = (draftId, valuation, actor = controller) => transaction(db, client =>
      compareMaintenancePartValuationScenario(client, actor, active.id, { draftId, valuation }), { consistentSnapshot: true });
    await assert.rejects(proposeDraft(tech), { code: 'MAINTENANCE_PART_POSTING_DRAFT_DENIED' });
    await assert.rejects(proposeDraft(), { code: 'MAINTENANCE_PART_POSTING_DRAFT_PERIOD_NOT_OPEN' });
    await db.query("INSERT INTO erp_accounting_policy VALUES ('a', 'America/Sao_Paulo')");
    await assert.rejects(proposeDraft(), { code: 'MAINTENANCE_PART_POSTING_DRAFT_PERIOD_NOT_OPEN' });
    const { accountingPeriod: period } = await getMaintenancePartPostingPreview(db, controller, active.id);
    await db.query("INSERT INTO erp_accounting_period (company_id,period) VALUES ('a',$1)", [`${period.period}-01`]);
    assert.deepEqual((await drafts()).eligibleRows, [{ sku: item.sku, netQuantity: '3', currency: 'BRL', costMinor: '27021597764222979' }]);
    const draftRace = await Promise.allSettled([proposeDraft(), proposeDraft()]);
    const firstDraft = draftRace.find(result => result.status === 'fulfilled').value;
    assert.equal(draftRace.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_POSTING_DRAFT_CONFLICT');
    assert.deepEqual(firstDraft.snapshot.accountingPeriod, { ...period, status: 'OPEN' });
    assert.deepEqual(firstDraft.snapshot.row.candidateLines, mapped.candidateLines);
    assert.equal(firstDraft.snapshot.row.netQuantity, '3');
    assert.equal((await listMaintenancePartPostingDraftQueue(db, controller)).drafts[0].id, firstDraft.id);
    assert.equal((await lookup(firstDraft.id)).postingReadiness, undefined);
    await assert.rejects(exportReadiness(firstDraft.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_NOT_APPROVED', statusCode: 409 });
    await assert.rejects(compareValuation(firstDraft.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_NOT_APPROVED', statusCode: 409 });
    assert.deepEqual((await listMaintenancePartPostingDraftQueue(db, { ...controller, branchId: 'mg' })).drafts, []);
    await assert.rejects(reviewDraft({ ...controller, id: planner.id }, firstDraft.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_SEGREGATION' });
    await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'a'");
    await assert.rejects(reviewDraft(controller, firstDraft.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_PERIOD_NOT_OPEN' });
    assert.equal((await drafts()).drafts[0].current, false);
    await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'a'");
    assert.equal((await drafts()).drafts[0].current, true);
    const replacement = await proposeMapping();
    await reviewMapping(controller, replacement.id);
    await assert.rejects(reviewDraft(controller, firstDraft.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_STALE' });
    const rejectedDraft = await reviewDraft(controller, firstDraft.id, 'reject');
    assert.equal(rejectedDraft.status, 'REJECTED');
    assert.deepEqual(rejectedDraft.snapshot, firstDraft.snapshot);
    const draft = await proposeDraft();
    assert.equal(draft.snapshot.row.mapping.id, replacement.id);
    await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'a' AND code = 'MAINTENANCE_EXPENSE'");
    const invalidMapping = await postingPreview();
    assert.equal(invalidMapping.status, 'MAPPING_INVALID');
    assert.deepEqual(invalidMapping.candidateLines, []);
    await assert.rejects(reviewDraft(controller, draft.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_INELIGIBLE' });
    await db.query("UPDATE erp_chart_account SET active = true WHERE company_id = 'a' AND code = 'MAINTENANCE_EXPENSE'");
    const reviewRace = await Promise.allSettled([reviewDraft(controller, draft.id), reviewDraft(controller, draft.id)]);
    const approvedDraft = reviewRace.find(result => result.status === 'fulfilled').value;
    assert.equal(reviewRace.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_POSTING_DRAFT_REVIEWED');
    assert.equal(approvedDraft.status, 'APPROVED');
    assert.deepEqual(approvedDraft.snapshot, draft.snapshot);
    const postingDraftQueue = status => listMaintenancePartPostingDraftQueue(db, controller, { status });
    assert.deepEqual((await postingDraftQueue()).drafts, []);
    assert.deepEqual((await postingDraftQueue('APPROVED')).drafts.map(row => row.id), [approvedDraft.id]);
    assert.deepEqual((await postingDraftQueue('REJECTED')).drafts.map(row => row.id), [rejectedDraft.id]);
    assert.deepEqual((await postingDraftQueue('ALL')).drafts.map(row => row.id), [rejectedDraft.id, approvedDraft.id]);
    const firstPage = await listMaintenancePartPostingDraftQueue(db, controller, { status: 'ALL', limit: '1' });
    assert.deepEqual(firstPage.drafts.map(row => row.id), [rejectedDraft.id]);
    assert.equal(firstPage.filteredCount, '2');
    assert.equal(firstPage.nextCursor, rejectedDraft.id);
    const pageSelection = { status: 'ALL', limit: 1, cursor: firstPage.nextCursor };
    const secondPage = await listMaintenancePartPostingDraftQueue(db, controller, pageSelection);
    assert.deepEqual(secondPage.drafts.map(row => row.id), [approvedDraft.id]);
    assert.equal(secondPage.filteredCount, '2');
    assert.equal(secondPage.nextCursor, null);
    assert.deepEqual(await exportMaintenancePartPostingDraftQueue(db, controller, pageSelection),
      { schemaVersion: 1, filters: pageSelection, ...secondPage });
    const emptyPage = await listMaintenancePartPostingDraftQueue(db, controller, { ...pageSelection, cursor: approvedDraft.id });
    assert.deepEqual(emptyPage, { drafts: [], truncated: false, filteredCount: '2', nextCursor: null });
    const reviewedAnchor = await listMaintenancePartPostingDraftQueue(db, controller, { ...pageSelection, status: 'APPROVED' });
    assert.equal(reviewedAnchor.drafts[0].id, approvedDraft.id);
    assert.equal(reviewedAnchor.filteredCount, '1');
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, { ...controller, branchId: 'mg' }, pageSelection),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CURSOR' });
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, controller, { limit: '101' }),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_LIMIT' });
    const queueScope = { status: 'APPROVED', orderId: draft.orderId.toUpperCase(), sku: ` ${draft.sku} `,
      period: draft.snapshot.accountingPeriod.date.slice(0, 7) };
    const scopedQueue = await listMaintenancePartPostingDraftQueue(db, controller, queueScope);
    assert.deepEqual(scopedQueue.drafts.map(row => row.id), [approvedDraft.id]);
    assert.deepEqual(await exportMaintenancePartPostingDraftQueue(db, controller, queueScope), {
      schemaVersion: 1, filters: { ...queueScope, orderId: draft.orderId, sku: draft.sku }, ...scopedQueue,
    });
    const { currency, costMinor } = approvedDraft.snapshot.row.basis;
    const costSelection = { status: 'ALL', currency, minCostMinor: costMinor, maxCostMinor: costMinor, limit: 1 };
    const costPage = await listMaintenancePartPostingDraftQueue(db, controller, costSelection);
    assert.equal(costPage.filteredCount, '2');
    assert.equal(costPage.drafts[0].id, rejectedDraft.id);
    const secondCostSelection = { ...costSelection, cursor: costPage.nextCursor };
    const secondCostPage = await listMaintenancePartPostingDraftQueue(db, controller, secondCostSelection);
    assert.equal(secondCostPage.filteredCount, '2');
    assert.equal(secondCostPage.drafts[0].id, approvedDraft.id);
    assert.deepEqual(await exportMaintenancePartPostingDraftQueue(db, controller, secondCostSelection),
      { schemaVersion: 1, filters: secondCostSelection, ...secondCostPage });
    const belowCost = String(BigInt(costMinor) - 1n);
    assert.equal((await listMaintenancePartPostingDraftQueue(db, controller,
      { ...costSelection, minCostMinor: undefined, maxCostMinor: belowCost })).filteredCount, '0');
    assert.equal((await listMaintenancePartPostingDraftQueue(db, controller, { ...costSelection, currency: 'JPY' })).filteredCount, '0');
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, controller, { ...costSelection, maxCostMinor: belowCost }),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_COST_RANGE' });
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, controller, { currency: 'usd' }),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CURRENCY' });
    assert.deepEqual((await listMaintenancePartPostingDraftQueue(db, controller, { ...queueScope, period: '2099-01' })).drafts, []);
    assert.deepEqual((await listMaintenancePartPostingDraftQueue(db, controller, { ...queueScope, sku: 'OUTRO-SKU' })).drafts, []);
    assert.deepEqual((await listMaintenancePartPostingDraftQueue(db, { ...controller, branchId: 'mg' }, queueScope)).drafts, []);
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, controller, { orderId: `${draft.orderId}\n` }),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_QUEUE_FILTER' });
    for (const status of [undefined, 'APPROVED', 'REJECTED', 'ALL']) {
      assert.deepEqual(await exportMaintenancePartPostingDraftQueue(db, controller, { status }), {
        schemaVersion: 1, filters: { status: status ?? 'PENDING' }, ...await postingDraftQueue(status),
      });
    }
    assert.deepEqual(await exportMaintenancePartPostingDraftQueue(db, { ...controller, branchId: 'mg' }, { status: 'APPROVED' }),
      { schemaVersion: 1, filters: { status: 'APPROVED' }, drafts: [], truncated: false });
    await assert.rejects(exportMaintenancePartPostingDraftQueue(db, tech, { status: 'ALL' }), { code: 'MAINTENANCE_PART_POSTING_DRAFT_DENIED' });
    await assert.rejects(exportMaintenancePartPostingDraftQueue(db, controller, { status: '' }),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_STATUS', statusCode: 400 });
    assert.deepEqual((await listMaintenancePartPostingDraftQueue(db, { ...controller, branchId: 'mg' }, { status: 'APPROVED' })).drafts, []);
    await assert.rejects(postingDraftQueue(''), { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_STATUS', statusCode: 400 });
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, tech, { status: 'ALL' }), { code: 'MAINTENANCE_PART_POSTING_DRAFT_DENIED' });
    const readiness = await lookup(draft.id);
    const { id: basisId, evidenceReference } = draft.snapshot.row.basis;
    assert.equal(readiness.selectedDraft.current, true);
    assert.deepEqual(readiness.postingReadiness, { status: 'BLOCKED',
      costSource: { type: 'MANUAL', basisId, evidenceReference, inventoryValuationId: null },
      blockers: ['NO_INVENTORY_VALUATION_LINK'] });
    assert.deepEqual(await exportReadiness(draft.id, tech), { schemaVersion: 1, selectedDraft: readiness.selectedDraft,
      currentEvidence: readiness.currentEvidence, postingReadiness: readiness.postingReadiness });
    assert.equal((await exportReadiness(draft.id)).selectedDraft.snapshot.row.basis.costMinor, '27021597764222979');
    const scenario = {
      companyId: controller.companyId, branchId: controller.branchId, orderId: active.id, sku: item.sku,
      currency: 'BRL', period: period.period, netQuantity: '3', costMinor: '27021597764222979',
      basisEvidenceReference: evidenceReference, valuationReference: 'SIMULACAO-ESTOQUE-01', validFrom: period.date, validThrough: period.date,
    };
    const matchingValuation = await compareValuation(draft.id, scenario, tech);
    assert.deepEqual(matchingValuation, { schemaVersion: 1, orderId: active.id, draftId: draft.id, status: 'MATCHED', differences: [],
      valuationReference: scenario.valuationReference, postingReadiness: readiness.postingReadiness });
    assert.deepEqual((await compareValuation(draft.id, { ...scenario, companyId: 'b', branchId: 'mg', orderId: randomUUID(),
      sku: 'OTHER', currency: 'USD', period: '2000-01', netQuantity: '2', costMinor: '27021597764222980',
      basisEvidenceReference: 'OUTRA-BASE', validFrom: '1900-01-01', validThrough: '1900-01-01' })).differences,
    ['companyId', 'branchId', 'orderId', 'sku', 'currency', 'period', 'netQuantity', 'costMinor', 'basisEvidenceReference', 'validity']);
    await assert.rejects(compareValuation(draft.id, { ...scenario, costMinor: Number(scenario.costMinor) }),
      { code: 'MAINTENANCE_PART_VALUATION_SCENARIO_INVALID', statusCode: 400 });
    await assert.rejects(compareValuation(draft.id, { ...scenario, validThrough: '1900-01-01' }),
      { code: 'MAINTENANCE_PART_VALUATION_SCENARIO_INVALID', statusCode: 400 });
    await assert.rejects(compareValuation(draft.id, scenario, { ...controller, branchId: 'mg' }),
      { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(exportReadiness(), { code: 'MAINTENANCE_PART_POSTING_DRAFT_NOT_FOUND', statusCode: 404 });
    await assert.rejects(exportReadiness(draft.id, { ...controller, role: 'warehouse' }), { code: 'MAINTENANCE_PART_POSTING_DRAFT_DENIED' });
    await assert.rejects(exportReadiness(draft.id, { ...controller, branchId: 'mg' }), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'a'");
    const closedReadiness = await lookup(draft.id);
    assert.equal(closedReadiness.selectedDraft.current, false);
    assert.equal(closedReadiness.currentEvidence.accountingPeriod.status, 'CLOSED');
    assert.deepEqual(closedReadiness.postingReadiness.blockers, ['PERIOD_NOT_OPEN', 'NO_INVENTORY_VALUATION_LINK']);
    assert.deepEqual((await exportReadiness(draft.id)).postingReadiness, closedReadiness.postingReadiness);
    assert.deepEqual((await compareValuation(draft.id, scenario)).postingReadiness, closedReadiness.postingReadiness);
    await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'a'");
    const declare = payload => transaction(db, client => createMaintenancePartValuationDeclaration(client, planner, active.id, draft.id,
      { ...scenario, ...payload, reason: 'Referência de valoração do almoxarifado' }));
    const reviewDeclaration = (id, decision = 'approve', actor = controller) => transaction(db, client =>
      reviewMaintenancePartValuationDeclaration(client, actor, active.id, draft.id, id, { decision, reason: 'Conferência independente' }));
    const declarations = (actor = controller) => transaction(db, client =>
      listMaintenancePartValuationDeclarations(client, actor, active.id, draft.id), { consistentSnapshot: true });
    await assert.rejects(declarations({ ...controller, branchId: 'mg' }), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    await assert.rejects(declarations(tech), { code: 'MAINTENANCE_PART_POSTING_DRAFT_DENIED' });
    const valuationQueue = valuationStatus => listMaintenancePartPostingDraftQueue(db, controller, { status: 'APPROVED', valuationStatus, limit: '1' });
    assert.deepEqual((await valuationQueue('UNDECLARED')).drafts.map(row => [row.id, row.valuationStatus]), [[draft.id, 'UNDECLARED']]);
    await assert.rejects(valuationQueue('UNKNOWN'), { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_VALUATION_STATUS' });
    const mismatch = await declare({ costMinor: '0' });
    assert.deepEqual(mismatch.differences, ['costMinor']);
    await assert.rejects(reviewDeclaration(mismatch.id), { code: 'MAINTENANCE_PART_VALUATION_MISMATCH' });
    assert.equal((await reviewDeclaration(mismatch.id, 'reject')).status, 'REJECTED');
    assert.deepEqual((await valuationQueue('REJECTED')).drafts.map(row => [row.id, row.valuationStatus]), [[draft.id, 'REJECTED']]);
    const declarationsRace = await Promise.allSettled([declare(), declare()]);
    const declared = declarationsRace.find(result => result.status === 'fulfilled').value;
    assert.equal(declarationsRace.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_VALUATION_CONFLICT');
    assert.equal(declared.valuation.costMinor, '27021597764222979');
    assert.equal((await valuationQueue('REJECTED')).filteredCount, '0');
    assert.deepEqual((await valuationQueue('PENDING')).drafts.map(row => [row.id, row.valuationStatus]), [[draft.id, 'PENDING']]);
    await assert.rejects(reviewDeclaration(declared.id, 'approve', { ...controller, id: planner.id }),
      { code: 'MAINTENANCE_PART_VALUATION_SEGREGATION' });
    await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'a'");
    await assert.rejects(reviewDeclaration(declared.id), { code: 'MAINTENANCE_PART_POSTING_DRAFT_PERIOD_NOT_OPEN' });
    await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'a'");
    const reviewAttempts = await Promise.allSettled([reviewDeclaration(declared.id), reviewDeclaration(declared.id)]);
    assert.equal(reviewAttempts.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(reviewAttempts.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_VALUATION_REVIEWED');
    const approvedValuationQueue = await valuationQueue('APPROVED');
    assert.deepEqual(approvedValuationQueue.drafts.map(row => [row.id, row.valuationStatus]), [[draft.id, 'APPROVED']]);
    assert.deepEqual(await exportMaintenancePartPostingDraftQueue(db, controller, { status: 'APPROVED', valuationStatus: 'APPROVED', limit: '1' }), {
      schemaVersion: 1, filters: { status: 'APPROVED', valuationStatus: 'APPROVED', limit: 1 }, ...approvedValuationQueue,
    });
    const historicalDrafts = await db.connect();
    try {
      await historicalDrafts.query('BEGIN');
      const history = [randomUUID(), randomUUID(), randomUUID()];
      for (const [index, historicalId] of history.entries()) {
        await historicalDrafts.query(`INSERT INTO erp_maintenance_part_posting_draft
          (id, company_id, branch_id, order_id, sku, basis_id, mapping_id, posting_date, snapshot, reason, created_by, created_at)
          SELECT $1, company_id, branch_id, order_id, sku, basis_id, mapping_id, posting_date, snapshot, reason, created_by,
            $3::timestamptz FROM erp_maintenance_part_posting_draft WHERE id = $2`,
        [historicalId, draft.id, ['2001-01-01T00:00:00Z', '2001-01-02T23:59:59.999999Z', '2001-01-03T00:00:00Z'][index]]);
        await historicalDrafts.query(`UPDATE erp_maintenance_part_posting_draft SET status = 'REJECTED',
          reviewed_at = '2001-01-04T00:00:00Z', reviewed_by = $2, review_reason = 'Revisão posterior ao corte' WHERE id = $1`,
        [historicalId, controller.id]);
      }
      for (const [createdAt, reviewedAt] of [
        ['2001-01-02T10:00:00Z', '2001-01-03T00:00:00Z'], ['2001-01-04T00:00:00Z', '2001-01-05T00:00:00Z'],
      ]) {
        const declarationId = randomUUID();
        await historicalDrafts.query(`INSERT INTO erp_maintenance_part_valuation_declaration
          (id, draft_id, valuation, differences, reason, created_by, created_at)
          VALUES ($1, $2, '{}', '{}', 'Declaração de teste', $3, $4)`, [declarationId, history[0], planner.id, createdAt]);
        await historicalDrafts.query(`UPDATE erp_maintenance_part_valuation_declaration SET status = 'REJECTED',
          reviewed_at = $2, reviewed_by = $3, review_reason = 'Revisão posterior' WHERE id = $1`, [declarationId, reviewedAt, controller.id]);
      }
      const historicalScope = { orderId: draft.orderId, asOf: '2001-01-02', status: 'PENDING', valuationStatus: 'ALL', limit: 1 };
      const first = await listMaintenancePartPostingDraftQueue(historicalDrafts, controller, historicalScope);
      assert.deepEqual(first.drafts.map(row => [row.id, row.status, row.valuationStatus, row.reviewedAt, row.reviewedBy, row.reviewReason]),
        [[history[0], 'PENDING', 'PENDING', null, null, null]]);
      assert.equal(first.filteredCount, '2');
      assert.equal(first.nextCursor, history[0]);
      const secondScope = { ...historicalScope, cursor: first.nextCursor };
      const second = await listMaintenancePartPostingDraftQueue(historicalDrafts, controller, secondScope);
      assert.deepEqual(second.drafts.map(row => [row.id, row.valuationStatus]), [[history[1], 'UNDECLARED']]);
      assert.equal(second.filteredCount, '2');
      assert.equal(second.nextCursor, null);
      assert.deepEqual(await exportMaintenancePartPostingDraftQueue(historicalDrafts, controller, secondScope),
        { schemaVersion: 1, filters: secondScope, ...second });
      const filtered = await listMaintenancePartPostingDraftQueue(historicalDrafts, controller,
        { ...historicalScope, valuationStatus: 'PENDING' });
      assert.equal(filtered.filteredCount, '1');
      assert.equal(filtered.nextCursor, null);
      const after = await listMaintenancePartPostingDraftQueue(historicalDrafts, controller,
        { ...historicalScope, asOf: '2001-01-03', valuationStatus: 'REJECTED' });
      assert.deepEqual(after.drafts.map(row => row.id), [history[0]]);
      await assert.rejects(listMaintenancePartPostingDraftQueue(historicalDrafts, controller, { ...historicalScope, cursor: history[2] }),
        { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CURSOR' });
    } finally {
      await historicalDrafts.query('ROLLBACK');
      historicalDrafts.release();
    }
    await assert.rejects(listMaintenancePartPostingDraftQueue(db, controller, { asOf: '2026-02-29' }),
      { code: 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CUTOFF' });
    const reviewedDeclarations = await declarations(planner);
    assert.deepEqual(reviewedDeclarations.declarations.map(row => row.status), ['APPROVED', 'REJECTED']);
    assert.deepEqual(reviewedDeclarations.postingReadiness.blockers, ['NO_INVENTORY_VALUATION_LINK']);
    await assert.rejects(db.query('DELETE FROM erp_maintenance_part_valuation_declaration WHERE id = $1', [declared.id]), { code: '55000' });
    await assert.rejects(proposeDraft(), { code: 'MAINTENANCE_PART_POSTING_DRAFT_CONFLICT' });
    await assert.rejects(db.query('DELETE FROM erp_maintenance_part_posting_draft WHERE id = $1', [draft.id]), { code: '55000' });
    await assert.rejects(db.query("UPDATE erp_maintenance_part_posting_draft SET reason = 'Alteração' WHERE id = $1", [draft.id]), { code: '55000' });
    assert.equal((await db.query('SELECT count(*) FROM erp_ledger_entry')).rows[0].count, '0');
    await assert.rejects(db.query('DELETE FROM erp_maintenance_part_account_mapping WHERE id = $1', [mapping.id]), { code: '55000' });
    await assert.rejects(db.query('DELETE FROM erp_maintenance_part_cost_basis WHERE id = $1', [basis.id]), { code: '55000' });
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 2, reserved: 0 }]);
    assert.equal((await listMaintenancePartReversals(db, { ...controller, branchId: 'mg' })).reversals.length, 0);
    assert.equal((await listMaintenancePartReversals(db, controller)).reversals[0].id, reversal.id);
    await assert.rejects(review({ ...controller, id: planner.id }, reversal.id, 'approve'), { code: 'MAINTENANCE_PART_REVERSAL_SEGREGATION' });
    const approvals = await Promise.allSettled([review(controller, reversal.id, 'approve'), review(controller, reversal.id, 'approve')]);
    assert.equal(approvals.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(approvals.find(result => result.status === 'rejected').reason.code, 'MAINTENANCE_PART_REVERSAL_ALREADY_REVIEWED');
    assert.deepEqual(await costEvidence(), { sku: item.sku, consumedQuantity: '3', reversedQuantity: '2', netQuantity: '1',
      consumptionMismatches: '0', reversalMismatches: '0', status: 'NO_COST_BASIS' });
    assert.equal((await listMaintenancePartCostBasis(db, tech, active.id)).entries[0].basisStatus, 'STALE');
    const stalePreview = await postingPreview();
    assert.equal(stalePreview.status, 'BASIS_STALE');
    assert.equal(stalePreview.basis.netQuantity, '3');
    assert.equal(stalePreview.netQuantity, '1');
    assert.deepEqual(stalePreview.candidateLines, []);
    const staleDraft = (await drafts()).drafts.find(entry => entry.id === draft.id);
    assert.equal(staleDraft.status, 'APPROVED');
    assert.equal(staleDraft.current, false);
    assert.deepEqual(staleDraft.snapshot, draft.snapshot);
    const confirmation = await lookup(draft.id);
    assert.deepEqual(confirmation.selectedDraft, staleDraft);
    assert.equal(confirmation.currentEvidence.row.netQuantity, '1');
    assert.equal(confirmation.currentEvidence.row.status, 'BASIS_STALE');
    assert.deepEqual(confirmation.postingReadiness.blockers, ['EVIDENCE_CHANGED', 'NO_INVENTORY_VALUATION_LINK']);
    assert.deepEqual((await compareValuation(draft.id, scenario)).differences, ['currentEvidence']);
    await assert.rejects(lookup('inválido'), { code: 'MAINTENANCE_PART_POSTING_DRAFT_NOT_FOUND' });
    await assert.rejects(lookup(draft.id, { ...controller, branchId: 'mg' }), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
    const updatedBasis = await propose();
    assert.equal(updatedBasis.netQuantity, '1');
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 4, reserved: 0 }]);
    await assert.rejects(request(2), { code: 'MAINTENANCE_PART_REVERSAL_EXCEEDS_CONSUMED' });
    const rejected = await request(1);
    assert.equal((await review(controller, rejected.id, 'reject')).status, 'REJECTED');
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 4, reserved: 0 }]);
    const last = await request(1);
    await review(controller, last.id, 'approve');
    await assert.rejects(reviewBasis(controller, updatedBasis.id, 'approve'), { code: 'MAINTENANCE_PART_BASIS_STALE' });
    assert.equal((await reviewBasis(controller, updatedBasis.id, 'reject')).status, 'REJECTED');
    const listQueue = status => listMaintenancePartCostBasisQueue(db, controller, { status });
    assert.deepEqual((await listQueue()).entries, []);
    const approved = await listQueue('APPROVED');
    assert.deepEqual(approved.entries.map(row => [row.id, row.costMinor]), [[basis.id, '27021597764222979']]);
    const exportQueue = (actor, status) => exportMaintenancePartCostBasisQueue(db, actor, { status });
    assert.deepEqual(await exportQueue(controller, 'APPROVED'), { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approved });
    assert.deepEqual(await exportQueue(controller), { schemaVersion: 1, filters: { status: 'PENDING' }, entries: [], truncated: false });
    assert.deepEqual(await exportQueue({ ...controller, branchId: 'mg' }, 'ALL'),
      { schemaVersion: 1, filters: { status: 'ALL' }, entries: [], truncated: false });
    await assert.rejects(exportQueue(planner, 'APPROVED'), { code: 'MAINTENANCE_PART_BASIS_DENIED' });
    await assert.rejects(exportQueue(controller, 'OPEN'), { code: 'MAINTENANCE_PART_BASIS_INVALID_STATUS' });
    assert.deepEqual((await listQueue('REJECTED')).entries.map(row => row.id), [updatedBasis.id]);
    assert.deepEqual((await listQueue('ALL')).entries.map(row => row.id), [basis.id, updatedBasis.id]);
    const selection = { status: 'ALL', orderId: active.id.toUpperCase(), sku: item.sku, currency: ' brl ', limit: '1' };
    const first = await listMaintenancePartCostBasisQueue(db, controller, selection);
    assert.deepEqual(first.entries.map(row => row.id), [basis.id]);
    assert.equal(first.nextCursor, basis.id);
    const next = { ...selection, cursor: first.nextCursor };
    const second = await listMaintenancePartCostBasisQueue(db, controller, next);
    assert.deepEqual(second.entries.map(row => row.id), [updatedBasis.id]);
    assert.equal(second.truncated, false);
    assert.deepEqual(await exportMaintenancePartCostBasisQueue(db, controller, next), { schemaVersion: 1,
      filters: { ...next, orderId: active.id, currency: 'BRL', limit: 1 }, ...second });
    assert.deepEqual((await listMaintenancePartCostBasisQueue(db, controller, { ...selection, currency: 'USD' })).entries, []);
    await assert.rejects(listMaintenancePartCostBasisQueue(db, { ...controller, branchId: 'mg' }, next),
      { code: 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CURSOR' });
    await assert.rejects(listMaintenancePartCostBasisQueue(null, controller, { orderId: 'invalido' }),
      { code: 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_ORDER' });
    assert.deepEqual(await listMaintenancePartCostBasisQueue(db, { ...controller, branchId: 'mg' }, { status: 'ALL' }),
      { entries: [], truncated: false });
    await assert.rejects(request(1), { code: 'MAINTENANCE_PART_REVERSAL_EXCEEDS_CONSUMED' });
    assert.deepEqual(await balances(), [{ sku: item.sku, onHand: 5, reserved: 0 }]);
    await assert.rejects(db.query("UPDATE erp_maintenance_part_reversal_review SET reason = 'Alteração' WHERE reversal_id = $1", [last.id]), /cannot be rewritten/);
    assert.equal((await listMaintenanceParts(db, planner, active.id)).parts.find(row => row.id === part.id).status, 'CONSUMED');
    assert.deepEqual(await costEvidence(), { sku: item.sku, consumedQuantity: '3', reversedQuantity: '3', netQuantity: '0',
      consumptionMismatches: '0', reversalMismatches: '0', status: 'NO_NET_CONSUMPTION' });
    const movementTrace = await trace();
    assert.deepEqual(new Set(movementTrace.operations.map(row => row.sourceId)), new Set([part.id, reversal.id, last.id]));
    assert.ok(movementTrace.operations.every(row => row.partId === part.id && row.status === 'MATCHED'));
    assert.equal(movementTrace.nextCursor, null);
    const probe = await db.connect();
    try {
      await probe.query('BEGIN');
      await probe.query(`INSERT INTO erp_maintenance_part_reversal
        (id, company_id, branch_id, order_id, part_id, quantity, evidence_reference, reason, created_by)
        SELECT pending.id, 'a', 'sp', $1, $2, 1, 'FILA', 'Registro sintético para paginação', $3
        FROM unnest($4::uuid[]) pending(id)`, [active.id, part.id, planner.id, Array.from({ length: 101 }, () => randomUUID())]);
      const defaultQueue = await listMaintenancePartReversals(probe, controller);
      assert.equal(defaultQueue.truncated, true);
      assert.equal(defaultQueue.reversals.length, 100);
      assert.ok(defaultQueue.reversals.every(row => row.status === 'PENDING'));
      const approvedQueue = await listMaintenancePartReversals(probe, controller, undefined, { status: 'APPROVED' });
      assert.ok(approvedQueue.reversals.some(row => row.id === reversal.id));
      assert.ok(approvedQueue.reversals.every(row => row.status === 'APPROVED'));
      assert.deepEqual(await exportMaintenancePartReversals(probe, controller, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedQueue });
      assert.deepEqual(await exportMaintenancePartReversals(probe, controller),
        { schemaVersion: 1, filters: { status: null }, ...defaultQueue });
      assert.deepEqual(await exportMaintenancePartReversals(probe, { ...controller, branchId: 'mg' }, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, reversals: [], truncated: false });
      await assert.rejects(exportMaintenancePartReversals(probe, planner, { status: 'APPROVED' }),
        { code: 'MAINTENANCE_PART_REVERSAL_ACCESS_DENIED' });
      await assert.rejects(exportMaintenancePartReversals(probe, controller, { status: '' }),
        { code: 'INVALID_MAINTENANCE_PART_REVERSAL_STATUS', statusCode: 400 });
      const rejectedQueue = await listMaintenancePartReversals(probe, controller, undefined, { status: 'REJECTED' });
      assert.deepEqual(rejectedQueue.reversals.map(row => row.id), [rejected.id]);
      assert.deepEqual(await listMaintenancePartReversals(probe, { ...controller, branchId: 'mg' }, undefined, { status: 'APPROVED' }),
        { reversals: [], truncated: false });
      await assert.rejects(listMaintenancePartReversals(probe, planner, undefined, { status: 'APPROVED' }),
        { code: 'MAINTENANCE_PART_REVERSAL_ACCESS_DENIED' });
      await assert.rejects(listMaintenancePartReversals(probe, controller, undefined, { status: '' }),
        { code: 'INVALID_MAINTENANCE_PART_REVERSAL_STATUS', statusCode: 400 });
      const selection = { status: 'PENDING', orderId: active.id, sku: item.sku, limit: '2' };
      const page = await listMaintenancePartReversals(probe, controller, undefined, selection);
      assert.equal(page.total, '101');
      assert.equal(page.truncated, true);
      assert.deepEqual(page.reversals, defaultQueue.reversals.slice(0, 2));
      const nextSelection = { ...selection, cursor: page.nextCursor };
      const nextPage = await listMaintenancePartReversals(probe, controller, undefined, nextSelection);
      assert.equal(nextPage.total, page.total);
      assert.deepEqual(nextPage.reversals, defaultQueue.reversals.slice(2, 4));
      assert.deepEqual(await exportMaintenancePartReversals(probe, controller, nextSelection), {
        schemaVersion: 1, filters: { ...nextSelection, limit: 2 }, ...nextPage,
      });
      assert.equal((await listMaintenancePartReversals(probe, controller, undefined, { ...selection, sku: 'SEM-ESTORNO' })).total, '0');
      await assert.rejects(listMaintenancePartReversals(probe, { ...controller, branchId: 'mg' }, undefined, nextSelection),
        { code: 'INVALID_MAINTENANCE_PART_REVERSAL_CURSOR', statusCode: 400 });
      await assert.rejects(listMaintenancePartReversals(probe, controller, undefined, { ...selection, limit: '101' }),
        { code: 'INVALID_MAINTENANCE_PART_REVERSAL_LIMIT', statusCode: 400 });
      const [beforeId, afterId] = [randomUUID(), randomUUID()];
      await probe.query(`INSERT INTO erp_maintenance_part_reversal
        (id, company_id, branch_id, order_id, part_id, quantity, evidence_reference, reason, created_by, created_at)
        VALUES ($1, 'a', 'sp', $3, $4, 1, 'UTC', 'Solicitação visível no corte', $5, '2025-02-01T23:59:59.999999Z'),
          ($2, 'a', 'sp', $3, $4, 1, 'UTC', 'Solicitação após o corte', $5, '2025-02-02T00:00:00Z')`,
      [beforeId, afterId, active.id, part.id, planner.id]);
      await probe.query(`INSERT INTO erp_maintenance_part_reversal_review
        (reversal_id, created_by, status, reviewed_by, reviewed_at, reason)
        VALUES ($1, $2, 'REJECTED', $3, '2025-02-02T00:00:00Z', 'Parecer após o corte')`, [beforeId, planner.id, controller.id]);
      const historicalSelection = { asOf: '2025-02-01', orderId: active.id, limit: '1' };
      const historical = await listMaintenancePartReversals(probe, controller, undefined, historicalSelection);
      assert.equal(historical.total, '1');
      assert.equal(historical.nextCursor, null);
      assert.deepEqual(historical.reversals.map(row => [row.id, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
        [[beforeId, 'PENDING', null, null, null]]);
      assert.deepEqual(await exportMaintenancePartReversals(probe, controller, historicalSelection), {
        schemaVersion: 1, filters: { status: null, ...historicalSelection, limit: 1 }, ...historical,
      });
      const nextDate = await listMaintenancePartReversals(probe, controller, undefined, { ...historicalSelection, asOf: '2025-02-02' });
      assert.equal(nextDate.total, '2');
      assert.equal(nextDate.nextCursor, `1.${afterId}`);
      const historicalTail = await listMaintenancePartReversals(probe, controller, undefined, {
        ...historicalSelection, asOf: '2025-02-02', cursor: nextDate.nextCursor,
      });
      assert.deepEqual(historicalTail.reversals.map(row => [row.id, row.status]), [[beforeId, 'REJECTED']]);
      await assert.rejects(listMaintenancePartReversals(probe, controller, undefined, { ...historicalSelection, cursor: nextDate.nextCursor }),
        { code: 'INVALID_MAINTENANCE_PART_REVERSAL_CURSOR' });
      const [earlyBasis, lateBasis, futureBasis] = Array.from({ length: 3 }, () => randomUUID());
      async function insertBasis(id, quantity, date) {
        await probe.query(`INSERT INTO erp_maintenance_part_cost_basis
          (id, company_id, branch_id, order_id, sku, currency, net_quantity, unit_cost_minor, evidence_reference, reason, created_by, created_at)
          VALUES ($1, 'a', 'sp', $2, $3, 'BRL', $4, 7, 'CUSTO-HISTORICO', 'Proposta de teste', $5, $6)`,
        [id, active.id, item.sku, quantity, planner.id, date]);
      }
      async function decideBasis(id, status, date) {
        await probe.query(`UPDATE erp_maintenance_part_cost_basis SET status = $2, reviewed_by = $3,
          reviewed_at = $4, review_reason = 'Parecer de teste' WHERE id = $1`, [id, status, controller.id, date]);
      }
      await insertBasis(earlyBasis, '8', '2025-02-01T20:00:00Z');
      await decideBasis(earlyBasis, 'APPROVED', '2025-02-01T23:59:59.999999Z');
      await insertBasis(lateBasis, '9', '2025-02-01T23:59:59.999999Z');
      await decideBasis(lateBasis, 'REJECTED', '2025-02-02T00:00:00Z');
      await insertBasis(futureBasis, '10', '2025-02-02T00:00:00Z');
      const basisCut = { ...historicalSelection, status: 'ALL' };
      const historicalBasisPage = await listMaintenancePartCostBasisQueue(probe, controller, basisCut);
      assert.equal(historicalBasisPage.asOf, basisCut.asOf);
      assert.equal(historicalBasisPage.nextCursor, earlyBasis);
      assert.deepEqual(historicalBasisPage.entries.map(row => [row.id, row.status, row.reviewedBy, row.costMinor]),
        [[earlyBasis, 'APPROVED', controller.id, '56']]);
      const nextBasisCut = { ...basisCut, cursor: earlyBasis };
      const historicalTailBasis = await listMaintenancePartCostBasisQueue(probe, controller, nextBasisCut);
      assert.equal(historicalTailBasis.truncated, false);
      assert.deepEqual(historicalTailBasis.entries.map(row => [row.id, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
        [[lateBasis, 'PENDING', null, null, null]]);
      assert.deepEqual(await exportMaintenancePartCostBasisQueue(probe, controller, nextBasisCut), {
        schemaVersion: 1, filters: { ...nextBasisCut, limit: 1 }, ...historicalTailBasis,
      });
      const pendingBasisCut = { ...basisCut, status: 'PENDING' };
      assert.deepEqual(await listMaintenancePartCostBasisQueue(probe, controller, pendingBasisCut), historicalTailBasis);
      assert.deepEqual((await listMaintenancePartCostBasisQueue(probe, controller, {
        ...basisCut, asOf: '2025-02-02', status: 'REJECTED',
      })).entries.map(row => [row.id, row.reviewedBy]), [[lateBasis, controller.id]]);
      assert.deepEqual(await listMaintenancePartCostBasisQueue(probe, { ...controller, branchId: 'mg' }, basisCut),
        { asOf: basisCut.asOf, entries: [], truncated: false });
      await assert.rejects(listMaintenancePartCostBasisQueue(probe, controller, { ...basisCut, cursor: futureBasis }),
        { code: 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CURSOR' });
      await assert.rejects(listMaintenancePartCostBasisQueue(probe, controller, { asOf: '2025-02-29' }),
        { code: 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CUTOFF' });
      await probe.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
        SELECT 'a', 'sp', $1, 'maintenance_part_reversal', $2, 1, 0 FROM generate_series(1, 20)`, [item.sku, last.id]);
      const { rows: [divergent] } = await getMaintenancePartCostEvidence(probe, controller, active.id);
      assert.equal(divergent.status, 'DIVERGENT');
      assert.equal(divergent.reversalMismatches, '1');
      const { rows: [divergentPreview] } = await getMaintenancePartPostingPreview(probe, controller, active.id);
      assert.equal(divergentPreview.status, 'DIVERGENT');
      assert.deepEqual(divergentPreview.candidateLines, []);
      const duplicate = (await trace(probe)).operations.find(row => row.sourceId === last.id);
      assert.equal(duplicate.status, 'MULTIPLE');
      assert.equal(duplicate.movementCount, '21');
      assert.equal(duplicate.movementsTruncated, true);
      assert.equal(duplicate.movements.length, 20);
      await probe.query(`UPDATE erp_stock_movement SET reserved_delta = 1
        WHERE source_type = 'maintenance_part_reversal' AND source_id = $1`, [reversal.id]);
      await probe.query(`UPDATE erp_stock_movement SET reserved_delta = 2
        WHERE source_type = 'maintenance_part_reserve' AND source_id = $1`, [part.id]);
      assert.equal((await getMaintenanceReservationEvidence(probe, controller, active.id)).rows[0].reservationMismatches, '1');
      const reservation = (await trace(probe, { scope: 'with-reservations' })).operations
        .find(row => row.sourceType === 'maintenance_part_reserve' && row.sourceId === part.id);
      assert.equal(reservation.status, 'MISMATCH');
      assert.deepEqual(reservation.movements.map(row => row.reservedDelta), ['2']);
      await probe.query(`UPDATE erp_stock_movement SET on_hand_delta = 1
        WHERE source_type = 'maintenance_part_release' AND source_id = $1`, [manual.id]);
      const { rows: [divergentRelease] } = await getMaintenanceReleaseEvidence(probe, controller, active.id);
      assert.equal(divergentRelease.quantityDifference, '0');
      assert.equal(divergentRelease.invalidMovementCount, '1');
      assert.equal(divergentRelease.status, 'DIVERGENT');
      await probe.query(`DELETE FROM erp_stock_movement
        WHERE source_type = 'maintenance_order_close' AND source_id = $1`, [waiting.id]);
      const { rows: [missingRelease] } = await getMaintenanceReleaseEvidence(probe, controller, waiting.id);
      assert.equal(missingRelease.status, 'MISSING');
      assert.equal(missingRelease.quantityDifference, '-1');
      await probe.query(`INSERT INTO erp_maintenance_part
        (id, company_id, branch_id, order_id, sku, quantity, status, reserved_by, reserve_reason, decided_by, decided_at, decision_reason)
        SELECT id, 'a', 'sp', $1, $2, 1, 'CONSUMED', $3, 'Reserva de teste', $3, clock_timestamp(), 'Consumo de teste'
        FROM unnest($4::uuid[]) AS ids(id)`, [active.id, item.sku, planner.id, Array.from({ length: 101 }, () => randomUUID())]);
      const firstTracePage = await trace(probe);
      assert.equal(firstTracePage.operations.length, 100);
      assert.ok(firstTracePage.nextCursor);
      const secondTracePage = await trace(probe, { cursor: firstTracePage.nextCursor });
      const allOperations = [...firstTracePage.operations, ...secondTracePage.operations];
      assert.equal(secondTracePage.nextCursor, null);
      assert.equal(new Set(allOperations.map(row => row.sourceId)).size, 104);
      assert.equal(allOperations.filter(row => row.status === 'MISSING').length, 101);
      const mismatched = allOperations.find(row => row.sourceId === reversal.id);
      assert.equal(mismatched.status, 'MISMATCH');
      assert.equal(mismatched.movements[0].reservedDelta, '1');
      const matching = await trace(probe, { status: 'MISMATCH' });
      assert.deepEqual(matching.operations, [mismatched]);
      assert.equal(matching.filteredCount, '1');
      assert.deepEqual(matching.summary, { MATCHED: '1', MISSING: '101', MULTIPLE: '1', MISMATCH: '1' });
      const firstMissing = await trace(probe, { status: 'MISSING' });
      const secondMissing = await trace(probe, { status: 'MISSING', cursor: firstMissing.nextCursor });
      assert.deepEqual(secondMissing.summary, firstMissing.summary);
      assert.equal(secondMissing.filteredCount, '101');
      assert.equal(secondMissing.nextCursor, null);
      assert.deepEqual([...firstMissing.operations, ...secondMissing.operations],
        allOperations.filter(row => row.status === 'MISSING'));
    } finally {
      await probe.query('ROLLBACK');
      probe.release();
    }
    const { rows: [{ count }] } = await db.query('SELECT count(*) FROM erp_ledger_entry');
    assert.equal(count, '0');
    await db.query("DELETE FROM erp_accounting_period WHERE company_id = 'a' AND period = $1", [`${period.period}-01`]);
    await db.query("DELETE FROM erp_accounting_policy WHERE company_id = 'a'");
    await db.query(`INSERT INTO erp_maintenance_part
      (id, company_id, branch_id, order_id, sku, quantity, status, reserved_by, reserved_at, reserve_reason, decided_by, decided_at, decision_reason)
      SELECT id, 'a', 'sp', $1, $2, 1, 'RELEASED', $3, clock_timestamp() + interval '1 day', 'Reserva de teste',
        $3, clock_timestamp() + interval '1 day', 'Liberação de teste'
      FROM unnest($4::uuid[]) AS ids(id)`, [active.id, item.sku, planner.id, Array.from({ length: 101 }, () => randomUUID())]);
    const listing = await listMaintenanceParts(db, tech, active.id);
    assert.equal(listing.truncated, true);
    assert.ok(!listing.parts.some(row => row.id === part.id));
    const filter = { status: 'CONSUMED' };
    const filtered = await listMaintenanceParts(db, tech, active.id, filter);
    assert.deepEqual(filtered, { parts: [finishedParts.find(row => row.id === part.id)], truncated: false });
    assert.deepEqual(await exportMaintenanceParts(db, planner, active.id, filter),
      { schemaVersion: 1, orderId: active.id, filters: filter, ...filtered });
    assert.deepEqual(await listMaintenanceParts(db, tech, active.id, { status: 'RESERVED' }), { parts: [], truncated: false });
    await assert.rejects(listMaintenanceParts(db, tech, active.id, { status: 'INVALID' }), { code: 'INVALID_MAINTENANCE_PART_STATUS' });
  });

  await t.test('prioriza prazos locais e mantém visíveis as ordens abertas de planos pausados', async () => {
    const { rows: [dates] } = await db.query(`SELECT to_char(local_day, 'YYYY-MM-DD') AS today,
      to_char(local_day + 4, 'YYYY-MM-DD') AS upcoming, to_char(local_day + 5, 'YYYY-MM-DD') AS later
      FROM (SELECT (statement_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date AS local_day) dates`);
    const createPlan = (person, firstDueOn) => transaction(db, client => createMaintenancePlan(client, person, {
      assetCode: asset.code, summary: 'Preventiva da fila de teste', firstDueOn, intervalDays: 7,
    }));
    const actPlan = (plan, action) => transaction(db, client => applyMaintenancePlanAction(client, planner, plan.id, action,
      { version: plan.version, reason: 'Ação de teste da fila' }));
    const due = await createPlan(planner, dates.today);
    const soon = await createPlan(planner, dates.upcoming);
    const outside = await createPlan(planner, dates.later);
    const paused = await createPlan(planner, '2021-01-01');
    await actPlan(paused, 'pause');
    const foreign = await createPlan({ ...planner, branchId: 'mg' }, '2021-01-01');
    const linkedPlan = await createPlan(planner, '2021-01-02');
    const { plan, workOrder } = await actPlan(linkedPlan, 'generate');
    await actPlan(plan, 'pause');
    const list = () => listMaintenancePlanDeadlines(db, tech, { days: '4' });
    const report = await list();
    const exported = await exportMaintenancePlanDeadlines(db, tech, { days: '4' });
    assert.deepEqual(JSON.parse(JSON.stringify(exported)), { schemaVersion: 1, ...report });
    assert.equal(report.days, 4);
    assert.equal(report.truncated, false);
    assert.deepEqual(report.deadlines.filter(row => row.dueOn >= dates.today).map(row => [row.planId, row.deadlineStatus, row.daysUntilDue]), [
      [due.id, 'DUE_TODAY', 0], [soon.id, 'UPCOMING', 4],
    ]);
    assert.ok(!report.deadlines.some(row => [outside.id, paused.id, foreign.id].includes(row.planId)));
    const linked = report.deadlines.filter(row => row.planId === plan.id);
    assert.equal(linked.length, 1);
    assert.deepEqual([linked[0].orderId, linked[0].orderStatus, linked[0].deadlineStatus, linked[0].timeZone],
      [workOrder.id, 'REQUESTED', 'OVERDUE', 'America/Sao_Paulo']);
    assert.deepEqual([linked[0].dueToGenerate, linked[0].toGenerateThrough], [0, 0]);
    const pagedSelection = { days: 4, limit: '1' };
    const page = await listMaintenancePlanDeadlines(db, tech, pagedSelection);
    assert.deepEqual(page.totals, report.totals);
    assert.ok(page.nextCursor);
    const ids = new Set();
    let next = page;
    for (let index = 0; index < report.deadlines.length; index += 1) {
      const [row] = next.deadlines;
      assert.ok(row);
      ids.add(`${row.dueOn}/${row.planId}/${row.orderId ?? 'none'}`);
      assert.deepEqual(next.totals, page.totals);
      if (next.nextCursor) {
        const selection = { ...pagedSelection, cursor: next.nextCursor };
        next = await listMaintenancePlanDeadlines(db, tech, selection);
        assert.deepEqual(await exportMaintenancePlanDeadlines(db, tech, selection), {
          schemaVersion: 1, ...next, filters: { limit: 1, cursor: selection.cursor },
        });
      }
    }
    assert.equal(next.nextCursor, null);
    assert.equal(ids.size, report.deadlines.length);
    const requestedSelection = { days: 4, assetCode: asset.code, deadlineStatus: 'OVERDUE', orderStatus: 'REQUESTED' };
    const requestedQueue = await listMaintenancePlanDeadlines(db, tech, requestedSelection);
    assert.deepEqual(requestedQueue.deadlines, report.deadlines.filter(row =>
      row.assetCode === asset.code && row.deadlineStatus === 'OVERDUE' && row.orderStatus === 'REQUESTED'));
    const requestedCount = String(requestedQueue.deadlines.length);
    assert.deepEqual(requestedQueue.totals,
      { rows: requestedCount, dueToGenerate: '0', toGenerateThrough: '0', requestedOrders: requestedCount, inProgressOrders: '0' });
    const overdueDays = -linked[0].daysUntilDue;
    const delayedRequest = await listMaintenancePlanDeadlines(db, tech, { ...requestedSelection, minOverdueDays: overdueDays });
    assert.ok(delayedRequest.deadlines.some(row => row.orderId === workOrder.id));
    const beyondRequest = await listMaintenancePlanDeadlines(db, tech, { ...requestedSelection, minOverdueDays: overdueDays + 1 });
    assert.ok(!beyondRequest.deadlines.some(row => row.orderId === workOrder.id));
    assert.deepEqual((await listMaintenancePlanDeadlines(db, tech, {
      days: 4, deadlineStatus: 'DUE_TODAY', minOverdueDays: 1,
    })).deadlines, []);
    assert.deepEqual((await listMaintenancePlanDeadlines(db, { ...tech, branchId: 'mg' }, requestedSelection)).deadlines, []);
    await act(tech, workOrder.id, 'start', { downtime: false });
    assert.equal((await list()).deadlines.find(row => row.orderId === workOrder.id).orderStatus, 'IN_PROGRESS');
    assert.ok(!(await listMaintenancePlanDeadlines(db, tech, requestedSelection)).deadlines.some(row => row.orderId === workOrder.id));
    assert.ok((await listMaintenancePlanDeadlines(db, tech, { ...requestedSelection, orderStatus: 'IN_PROGRESS' }))
      .deadlines.some(row => row.orderId === workOrder.id));
    await act(tech, workOrder.id, 'finish', { reason: 'Ocorrência atendida' });
    assert.ok(!(await list()).deadlines.some(row => row.orderId === workOrder.id));
    const empty = { days: 30, deadlines: [], truncated: false,
      totals: { rows: '0', dueToGenerate: '0', toGenerateThrough: '0', requestedOrders: '0', inProgressOrders: '0' } };
    assert.deepEqual(await listMaintenancePlanDeadlines(db, { ...tech, companyId: 'b' }), empty);
    assert.deepEqual(await exportMaintenancePlanDeadlines(db, { ...tech, companyId: 'b' }),
      { schemaVersion: 1, ...empty });
    const pausedAsset = await createAsset(db, planner, { code: 'M-02', name: 'Ativo com plano pausado' });
    const uncovered = await createAsset(db, planner, { code: 'M-03', name: 'Ativo sem plano' });
    const pausedOnly = await transaction(db, client => createMaintenancePlan(client, planner, {
      assetCode: pausedAsset.code, summary: 'Plano pausado', firstDueOn: '2020-01-01', intervalDays: 7,
    }));
    await actPlan(pausedOnly, 'pause');
    const coverage = await getMaintenancePlanCoverage(db, tech, { limit: '1' });
    assert.deepEqual(coverage.summary, { total: '3', activePlan: '1', pausedOnly: '1', noPlan: '1' });
    assert.equal(coverage.truncated, true);
    assert.equal(coverage.assets.length, 1);
    assert.equal(coverage.filteredCount, '3');
    const secondCoverage = await getMaintenancePlanCoverage(db, tech, { limit: '1', cursor: coverage.nextCursor });
    assert.notEqual(secondCoverage.assets[0].assetCode, coverage.assets[0].assetCode);
    assert.equal(secondCoverage.filteredCount, '3');
    assert.deepEqual(secondCoverage.summary, coverage.summary);
    assert.deepEqual(await exportMaintenancePlanCoverage(db, tech, { limit: '1', cursor: coverage.nextCursor }),
      { schemaVersion: 1, ...secondCoverage, filters: { status: null, limit: 1, cursor: coverage.nextCursor } });
    const dueAssets = await getMaintenancePlanCoverage(db, tech, { dueOnly: '1' });
    assert.deepEqual(dueAssets.assets.map(row => row.assetCode), [asset.code]);
    assert.equal(dueAssets.filteredCount, '1');
    assert.deepEqual((await getMaintenancePlanCoverage(db, tech, { dueOnly: '1', status: 'NO_PLAN' })).assets, []);
    assert.deepEqual(JSON.parse(JSON.stringify(await exportMaintenancePlanCoverage(db, tech, { limit: '1' }))),
      { schemaVersion: 1, ...coverage, filters: { status: null, limit: 1 } });
    const [coveredAsset] = coverage.assets;
    const current = (await listMaintenancePlans(db, planner)).plans.filter(row => row.assetCode === asset.code);
    assert.deepEqual(coveredAsset, {
      assetCode: asset.code, assetName: asset.name, status: 'ACTIVE_PLAN',
      activePlans: String(current.filter(row => row.status === 'ACTIVE').length),
      pausedPlans: String(current.filter(row => row.status === 'PAUSED').length),
      nextDueOn: current.filter(row => row.status === 'ACTIVE').map(row => row.nextDueOn).sort()[0], hasDueActivePlan: true,
    });
    const filtered = await getMaintenancePlanCoverage(db, planner, { status: 'PAUSED_ONLY', limit: 1 });
    assert.deepEqual(filtered, { summary: coverage.summary, filteredCount: '1', assets: [{ assetCode: pausedAsset.code, assetName: pausedAsset.name, status: 'PAUSED_ONLY',
      activePlans: '0', pausedPlans: '1', nextDueOn: null, hasDueActivePlan: false }], truncated: false });
    assert.deepEqual(await exportMaintenancePlanCoverage(db, planner, { status: 'PAUSED_ONLY', limit: '1' }),
      { schemaVersion: 1, ...filtered, filters: { status: 'PAUSED_ONLY', limit: 1 } });
    const noPlan = await getMaintenancePlanCoverage(db, tech, { status: 'NO_PLAN' });
    assert.deepEqual(noPlan.assets.map(row => row.assetCode), [uncovered.code]);
    const otherBranch = await getMaintenancePlanCoverage(db, { ...tech, branchId: 'mg' });
    assert.deepEqual(otherBranch.summary, { total: '1', activePlan: '1', pausedOnly: '0', noPlan: '0' });
    assert.deepEqual(await exportMaintenancePlanCoverage(db, { ...tech, branchId: 'mg' }),
      { schemaVersion: 1, ...otherBranch, filters: { status: null, limit: 100 } });
    assert.deepEqual(await getMaintenancePlanCoverage(db, { ...tech, companyId: 'b' }),
      { summary: { total: '0', activePlan: '0', pausedOnly: '0', noPlan: '0' }, filteredCount: '0', assets: [], truncated: false });
    const { rows: [{ futureDate }] } = await db.query(`SELECT to_char(
      (statement_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date + 7, 'YYYY-MM-DD') AS "futureDate"`);
    await transaction(db, client => createMaintenancePlan(client, planner, {
      assetCode: uncovered.code, summary: 'Prazo da semana seguinte', firstDueOn: futureDate, intervalDays: 7,
    }));
    const shorterHorizon = await getMaintenancePlanCoverage(db, tech, { dueWithinDays: '6' });
    assert.ok(shorterHorizon.assets.every(row => row.assetCode !== uncovered.code));
    const horizon = await getMaintenancePlanCoverage(db, tech, { dueWithinDays: '7' });
    assert.equal(horizon.filteredCount, '2');
    assert.equal(horizon.assets.find(row => row.assetCode === uncovered.code).horizonPlanCount, '1');
    assert.deepEqual(await exportMaintenancePlanCoverage(db, tech, { dueWithinDays: '7' }), {
      schemaVersion: 1, ...horizon, filters: { status: null, limit: 100, dueWithinDays: 7 },
    });
    await assert.rejects(getMaintenancePlanCoverage(null, tech, { dueWithinDays: '366' }), { code: 'INVALID_MAINTENANCE_COVERAGE_HORIZON' });
    const overdueSelection = { days: 4, assetCode: asset.code, deadlineStatus: 'OVERDUE', orderStatus: 'TO_GENERATE' };
    const overdueBefore = await listMaintenancePlanDeadlines(db, tech, overdueSelection);
    await db.query(`INSERT INTO erp_maintenance_plan (id, company_id, branch_id, asset_code, summary, interval_days, first_due_on,
        next_due_on, time_zone, created_by)
      SELECT gen_random_uuid(), 'a', 'sp', $1, 'Ocorrência anterior', 7, '2020-01-01', '2020-01-01', 'America/Sao_Paulo', $2
      FROM generate_series(1, 101)`, [asset.code, planner.id]);
    assert.equal((await list()).truncated, true);
    assert.ok(!(await list()).deadlines.some(row => row.planId === due.id));
    const overdue = await listMaintenancePlanDeadlines(db, tech, overdueSelection);
    const archivedSchedule = overdue.deadlines.find(row => row.dueOn === '2020-01-01');
    assert.equal(archivedSchedule.dueToGenerate, 1 + Math.floor(-archivedSchedule.daysUntilDue / 7));
    assert.equal(archivedSchedule.toGenerateThrough, 1 + Math.floor((4 - archivedSchedule.daysUntilDue) / 7));
    assert.equal(overdue.totals.rows, String(Number(overdueBefore.totals.rows) + 101));
    for (const key of ['dueToGenerate', 'toGenerateThrough']) {
      assert.equal(overdue.totals[key], String(BigInt(overdueBefore.totals[key]) + 101n * BigInt(archivedSchedule[key])));
    }
    const delayedSelection = { ...overdueSelection, minOverdueDays: String(-archivedSchedule.daysUntilDue), limit: '1' };
    const delayedPage = await listMaintenancePlanDeadlines(db, tech, delayedSelection);
    assert.equal(delayedPage.deadlines[0].dueOn, archivedSchedule.dueOn);
    assert.equal(delayedPage.totals.rows, '101');
    assert.ok(delayedPage.nextCursor);
    const delayedContinuation = { ...delayedSelection, cursor: delayedPage.nextCursor };
    const delayedNext = await listMaintenancePlanDeadlines(db, tech, delayedContinuation);
    assert.notEqual(delayedNext.deadlines[0].planId, delayedPage.deadlines[0].planId);
    assert.deepEqual(delayedNext.totals, delayedPage.totals);
    assert.deepEqual(await exportMaintenancePlanDeadlines(db, tech, delayedContinuation), {
      schemaVersion: 1, ...delayedNext,
      filters: { assetCode: asset.code, deadlineStatus: 'OVERDUE', orderStatus: 'TO_GENERATE',
        minOverdueDays: Number(delayedSelection.minOverdueDays), limit: 1, cursor: delayedPage.nextCursor },
    });
    await assert.rejects(listMaintenancePlanDeadlines(db, tech, { minOverdueDays: '0' }),
      { code: 'INVALID_MAINTENANCE_DEADLINE_OVERDUE_DAYS' });
    const dueSelection = { days: '4', assetCode: ` ${asset.code.toLowerCase()} `, deadlineStatus: 'DUE_TODAY', orderStatus: 'TO_GENERATE' };
    const upcoming = await listMaintenancePlanDeadlines(db, tech, dueSelection);
    assert.deepEqual(upcoming.deadlines.map(row => row.planId), [due.id]);
    assert.equal(upcoming.truncated, false);
    assert.deepEqual(upcoming.totals, { rows: '1', dueToGenerate: '1', toGenerateThrough: '1', requestedOrders: '0', inProgressOrders: '0' });
    assert.deepEqual(await exportMaintenancePlanDeadlines(db, tech, dueSelection), {
      schemaVersion: 1, ...upcoming, filters: { assetCode: asset.code, deadlineStatus: 'DUE_TODAY', orderStatus: 'TO_GENERATE' },
    });
  });

  await t.test('determina a competência no fuso contábil da empresa sem abrir períodos', async () => {
    const requested = await create();
    const preview = id => transaction(db, client => getMaintenancePartPostingPreview(client, tech, id), { consistentSnapshot: true });
    assert.equal((await preview(requested.id)).accountingPeriod.status, 'ORDER_NOT_COMPLETED');
    const { rows: [completed] } = await db.query(`INSERT INTO erp_maintenance_order
      (id, company_id, branch_id, asset_code, type, summary, status, requested_by, requested_at, started_by, started_at, finished_by, finished_at)
      VALUES ($1,'a','sp','M-01','corrective','Ordem histórica','COMPLETED','planner','2026-11-30T20:00:00Z',
        'tech','2026-11-30T23:00:00Z','tech','2026-12-01T02:30:00Z') RETURNING id`, [randomUUID()]);
    assert.deepEqual((await preview(completed.id)).accountingPeriod, {
      date: null, period: null, timeZone: null, status: 'POLICY_MISSING',
    });
    await db.query(`INSERT INTO erp_accounting_policy VALUES ('a','America/Sao_Paulo'), ('b','America/Sao_Paulo');
      INSERT INTO erp_accounting_period VALUES ('b','2026-11-01','CLOSED'), ('a','2026-12-01','OPEN')`);
    const expected = { date: '2026-11-30', period: '2026-11', timeZone: 'America/Sao_Paulo' };
    assert.deepEqual((await preview(completed.id)).accountingPeriod, { ...expected, status: 'UNREGISTERED' });
    const { rows: [{ count }] } = await db.query("SELECT count(*) FROM erp_accounting_period WHERE company_id = 'a'");
    assert.equal(count, '1');
    await db.query("INSERT INTO erp_accounting_period VALUES ('a','2026-11-01','OPEN')");
    assert.deepEqual((await preview(completed.id)).accountingPeriod, { ...expected, status: 'OPEN' });
    await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'a' AND period = '2026-11-01'");
    assert.deepEqual((await preview(completed.id)).accountingPeriod, { ...expected, status: 'CLOSED' });
  });
});
