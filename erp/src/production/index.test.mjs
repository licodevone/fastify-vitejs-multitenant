import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { actOnBillOfMaterials, createBillOfMaterials } from '../manufacturing/index.mjs';
import { actOnManufacturingRouting, createManufacturingRouting, exportManufacturingRoutings, listManufacturingRoutings } from '../manufacturing/routings.mjs';
import { actOnStockTransfer, createStockTransfer, listTransferredLotCustody } from '../inventory/transfers.mjs';
import { createCustodyIssue, createCustodyRelease, exportCustodyIssues, exportCustodyReleases, listCustodyIssues, listCustodyReleases, reviewCustodyIssue, reviewCustodyRelease } from '../inventory/custody-release.mjs';
import { exportCustodyReconciliation, listCustodyReconciliation } from '../inventory/custody-reconciliation.mjs';
import { createCustodyIssueReversal, exportCustodyIssueReversalDossier, exportCustodyIssueReversals,
  listCustodyIssueReversals, reviewCustodyIssueReversal } from '../inventory/custody-issue-reversal.mjs';
import { exportTransferredLotTrace, getTransferredLotTrace } from '../inventory/transferred-lot-trace.mjs';
import { transaction } from '../platform/store.mjs';
import { createSalesStore } from '../platform/sales-store.mjs';
import { listStock, moveStock } from '../platform/stock.mjs';
import { cancelDispatchPacking, createDispatchPacking, exportDispatchPacking, listDispatchPacking, matchDispatchPacking } from '../sales/dispatch-packing.mjs';
import { exportProductionInputCostPreview, previewProductionInputCost } from './input-cost-preview.mjs';
import { actOnProductionOrder, createProductionOrder, exportProductionLotDossier, exportProductionOrderRegistry, findProductionLot,
  exportProductionReportDossier, listProductionOrderPage, listProductionOrders, readProductionOrderYield } from './index.mjs';
import { actOnRouteStep, exportRouteExecution, exportRouteExecutionWorklist, getRouteExecution, listRouteExecutionWorklist,
  recordRouteExecution } from './route-execution.mjs';
import { actOnProductionLotQuality, actOnProductionLotStock, exportProductionLotReversalEvidence, exportProductionLotStockQueue, getProductionLotQuality, getProductionLotReversalEvidence, getProductionLotStock,
  listProductionLotStockQueue, recordProductionLotExpiry } from './lot-stock.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('ordens congelam a estrutura e concluem com consumo atômico, saldo disponível e segregação', { skip: !url }, async t => {
  const schema = `erp_production_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../manufacturing/010-bills-of-materials.sql', './011-production-orders.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co', 'Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG');
    INSERT INTO erp_product (company_id, sku, name, unit) SELECT 'co', s, s, 'UN' FROM unnest(ARRAY['AA','BB','CC','LEG']) AS s;`);
  const planner = { companyId: 'co', branchId: 'main', id: 'planner', role: 'manufacturing_planner' };
  const manager = { ...planner, id: 'manager', role: 'manufacturing_manager' };
  const operator = { ...planner, id: 'operator', role: 'production_operator' };
  const other = { ...operator, branchId: 'other' };
  const reason = 'Ensaio do piloto';
  const reviseBill = quantity => transaction(db, async client => {
    const draft = await createBillOfMaterials(client, planner, { sku: 'AA', components: [{ sku: 'BB', quantity }, { sku: 'CC', quantity }] });
    return actOnBillOfMaterials(client, manager, draft.id, 'activate', { reason });
  });
  const open = quantity => transaction(db, client => createProductionOrder(client, planner, { sku: 'AA', quantity }));
  const act = (actor, id, action) => transaction(db, client => actOnProductionOrder(client, actor, id, action, { reason }));
  const move = (sku, onHand, reserved = 0) => transaction(db, client =>
    moveStock(client, planner, 'fixture', randomUUID(), new Map([[sku, { onHand, reserved }]])));

  const oldBill = await transaction(db, client =>
    createBillOfMaterials(client, planner, { sku: 'LEG', components: [{ sku: 'BB', quantity: 1 }] }));
  const legacyId = randomUUID();
  await db.query(
    `INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by,
       released_by, released_at, release_reason, completed_by, completed_at, completion_reason)
     VALUES ($1, 'co', 'main', 'LEG', $2, 1, 3, 'COMPLETED', 'planner',
       'manager', '2026-01-10T12:00:00Z', 'liberação antiga', 'operator', '2026-01-10T13:00:00Z', 'conclusão antiga')`,
    [legacyId, oldBill.id],
  );
  await db.query(await readFile(new URL('./039-production-reports.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./044-production-loss.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('../quality/012-quality.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./048-production-loss-reversal.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('../manufacturing/050-manufacturing-routings.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./052-route-execution.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./134-route-step-lifecycle.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./061-production-output-lots.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./062-production-lot-stock.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./065-sales-production-lots.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./068-sales-lot-returns.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./071-production-lot-quality.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./075-production-lot-expiry.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('./111-production-input-lots.sql', import.meta.url), 'utf8'));
  await db.query('ALTER TABLE erp_sales_order ADD UNIQUE (company_id, branch_id, id)');
  await db.query(await readFile(new URL('../sales/083-dispatch-packing.sql', import.meta.url), 'utf8'));
  for (const migration of ['073-stock-transfers.sql', '076-stock-transfer-receipts.sql', '082-transferred-lot-custody.sql',
    '085-transferred-lot-custody-release.sql', '115-transferred-lot-custody-issue.sql', '118-custody-issue-reversal.sql']) {
    await db.query(await readFile(new URL(`../inventory/${migration}`, import.meta.url), 'utf8'));
  }
  await db.query(await readFile(new URL('./138-production-output-reversals.sql', import.meta.url), 'utf8'));
  const legacyOrder = (await listProductionOrders(db, planner)).find(row => row.id === legacyId);
  assert.equal(legacyOrder.producedQuantity, 3);
  assert.equal(legacyOrder.reports[0].reason, 'conclusão antiga');
  assert.equal(legacyOrder.reports[0].kind, 'OUTPUT');
  assert.equal(legacyOrder.reports[0].lotCode, null);
  assert.equal(legacyOrder.lostQuantity, 0);
  assert.equal(legacyOrder.routing, null);
  assert.equal((await db.query('SELECT 1 FROM erp_stock_movement WHERE source_id = $1', [legacyId])).rowCount, 0);

  await t.test('filtra ordens por situação, identificador, produto e insumo antes do limite da filial', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision,
          quantity, status, created_by, created_at)
        SELECT draft_id, 'co', 'main', 'LEG', $1, 1, 1, 'DRAFT', 'planner', legacy.created_at + interval '1 day'
        FROM unnest($2::uuid[]) AS drafts(draft_id)
        CROSS JOIN erp_production_order legacy WHERE legacy.id = $3`,
      [oldBill.id, Array.from({ length: 101 }, () => randomUUID()), legacyId]);
      await client.query("INSERT INTO erp_production_order_component (company_id, order_id, sku, quantity) VALUES ('co', $1, 'BB', 3)", [legacyId]);
      const latest = await listProductionOrders(client, planner);
      assert.equal(latest.length, 100);
      assert.ok(latest.every(order => order.status === 'DRAFT'));
      const [older] = await listProductionOrders(client, planner, { status: 'COMPLETED' });
      assert.deepEqual(older, { ...legacyOrder, components: [{ sku: 'BB', quantity: 3 }] });
      assert.deepEqual(await listProductionOrders(client, planner, { componentSku: 'bb' }), [older]);
      const exact = { orderId: legacyId.toUpperCase(), sku: 'leg', componentSku: 'bb' };
      assert.deepEqual(await listProductionOrders(client, planner, exact), [older]);
      assert.deepEqual(await listProductionOrders(client, planner, { ...exact, status: 'DRAFT' }), []);
      assert.deepEqual(await listProductionOrders(client, planner, { ...exact, sku: 'BB' }), []);
      assert.deepEqual(await listProductionOrders(client, other, exact), []);
      assert.deepEqual(await listProductionOrders(client, other, { status: 'COMPLETED' }), []);
      await assert.rejects(listProductionOrders(client, planner, { status: '' }), { code: 'INVALID_PRODUCTION_ORDER_STATUS' });
      await assert.rejects(listProductionOrders(client, { ...planner, role: 'requester' }, { status: 'COMPLETED' }),
        { code: 'PRODUCTION_ACCESS_DENIED' });
      assert.deepEqual(await exportProductionOrderRegistry(client, planner), {
        schemaVersion: 1, filters: { status: null }, orders: latest, truncated: true,
      });
      assert.deepEqual(await exportProductionOrderRegistry(client, planner, { status: 'COMPLETED' }), {
        schemaVersion: 1, filters: { status: 'COMPLETED' }, orders: [older], truncated: false,
      });
      assert.deepEqual(await exportProductionOrderRegistry(client, planner, exact), {
        schemaVersion: 1, filters: { status: null, orderId: legacyId, sku: 'LEG', componentSku: 'BB' },
        orders: [older], truncated: false,
      });
      assert.deepEqual(await exportProductionOrderRegistry(client, other, { status: 'COMPLETED' }), {
        schemaVersion: 1, filters: { status: 'COMPLETED' }, orders: [], truncated: false,
      });
      const firstPage = await listProductionOrderPage(client, planner, { limit: '100', sku: 'leg' });
      assert.equal(firstPage.total, '102');
      assert.equal(firstPage.nextCursor, latest.at(-1).id);
      assert.deepEqual(firstPage.orders, latest);
      const nextFilters = { limit: 100, sku: 'leg', cursor: firstPage.nextCursor };
      const nextPage = await listProductionOrderPage(client, planner, nextFilters);
      assert.equal(nextPage.total, '102');
      assert.equal(nextPage.nextCursor, null);
      assert.equal(nextPage.orders.length, 2);
      assert.deepEqual(nextPage.orders.at(-1), older);
      assert.ok(!nextPage.orders.some(order => latest.some(first => first.id === order.id)));
      assert.deepEqual(await exportProductionOrderRegistry(client, planner, nextFilters), {
        schemaVersion: 1, filters: { ...nextFilters, sku: 'LEG', status: null }, ...nextPage, truncated: false,
      });
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      const [before, insideStart, insideEnd, after] = latest.map(order => order.id);
      await client.query(`UPDATE erp_production_order AS ord SET created_at = boundary.created_at
        FROM unnest($1::uuid[], $2::timestamptz[]) AS boundary(id, created_at) WHERE ord.id = boundary.id`,
      [[before, insideStart, insideEnd, after], ['2001-01-01T23:59:59.999999Z', '2001-01-02T00:00:00Z',
        '2001-01-02T23:59:59.999999Z', '2001-01-03T00:00:00Z']]);
      const createdDay = { createdFrom: '2001-01-02', createdTo: '2001-01-02' };
      const byCreation = await listProductionOrderPage(client, planner, { ...createdDay, limit: '1', status: 'DRAFT' });
      assert.equal(byCreation.total, '2');
      assert.equal(byCreation.nextCursor, insideEnd);
      assert.deepEqual(byCreation.orders.map(order => order.id), [insideEnd]);
      const datedPage = await exportProductionOrderRegistry(client, planner, { ...createdDay, limit: 1, cursor: insideEnd, status: 'DRAFT' });
      assert.deepEqual(datedPage.orders.map(order => order.id), [insideStart]);
      assert.equal(datedPage.total, '2');
      assert.equal(datedPage.nextCursor, null);
      assert.deepEqual(datedPage.filters, { ...createdDay, limit: 1, cursor: insideEnd, status: 'DRAFT' });
      assert.deepEqual((await listProductionOrders(client, planner, { createdTo: '2001-01-01' })).map(order => order.id), [before]);
      assert.deepEqual(await listProductionOrders(client, other, createdDay), []);
      await assert.rejects(listProductionOrderPage(client, planner, { createdFrom: '2001-02-29' }),
        { code: 'INVALID_PRODUCTION_ORDER_CREATION_RANGE' });
      await assert.rejects(exportProductionOrderRegistry(client, planner, { ...createdDay, createdFrom: '2001-01-03' }),
        { code: 'INVALID_PRODUCTION_ORDER_CREATION_RANGE' });
      await assert.rejects(listProductionOrderPage(client, other, nextFilters), { code: 'INVALID_PRODUCTION_ORDER_CURSOR' });
      await assert.rejects(listProductionOrderPage(client, planner, { limit: 101 }), { code: 'INVALID_PRODUCTION_ORDER_LIMIT' });
      await assert.rejects(exportProductionOrderRegistry(client, planner, { status: '' }), { code: 'INVALID_PRODUCTION_ORDER_STATUS' });
      await assert.rejects(listProductionOrders(client, planner, { orderId: 'abc' }), { code: 'INVALID_PRODUCTION_ORDER_ID' });
      await assert.rejects(exportProductionOrderRegistry(client, planner, { componentSku: '%' }), { code: 'INVALID_PRODUCTION_ORDER_SKU' });
      await assert.rejects(exportProductionOrderRegistry(client, { ...planner, role: 'requester' }),
        { code: 'PRODUCTION_ACCESS_DENIED' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  await assert.rejects(open(2), { code: 'PRODUCTION_BOM_UNAVAILABLE' });
  const first = await reviseBill(2);
  const original = await open(2);
  assert.equal(original.billId, first.id);
  assert.deepEqual(original.components, [{ sku: 'BB', quantity: 4 }, { sku: 'CC', quantity: 4 }]);
  await assert.rejects(open(Number.MAX_SAFE_INTEGER), { code: 'INVALID_PRODUCTION_ORDER' });
  assert.deepEqual(await listProductionOrders(db, other), []);
  await assert.rejects(act(other, original.id, 'complete'), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
  await assert.rejects(act({ ...manager, id: planner.id }, original.id, 'release'), { code: 'PRODUCTION_SEGREGATION' });
  await act(manager, original.id, 'release');
  await assert.rejects(act({ ...operator, id: manager.id }, original.id, 'complete'), { code: 'PRODUCTION_SEGREGATION' });
  await move('BB', 7, 2);
  await move('CC', 5, 2);
  await assert.rejects(act(operator, original.id, 'complete'), { code: 'STOCK_CONFLICT' });
  assert.deepEqual(await listStock(db, planner), [{ sku: 'BB', onHand: 7, reserved: 2 }, { sku: 'CC', onHand: 5, reserved: 2 }]);
  await move('CC', 1);
  const results = await Promise.allSettled([1, 2].map(() => act(operator, original.id, 'complete')));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const completed = results.find(result => result.status === 'fulfilled').value;
  assert.equal(completed.producedQuantity, 2);
  assert.equal(completed.reports[0].reference, null);
  assert.deepEqual(await listStock(db, planner),
    [{ sku: 'AA', onHand: 2, reserved: 0 }, { sku: 'BB', onHand: 3, reserved: 2 }, { sku: 'CC', onHand: 2, reserved: 2 }]);
  const movements = await db.query('SELECT sku, on_hand_delta FROM erp_stock_movement WHERE source_id = $1 ORDER BY sku', [original.id]);
  assert.deepEqual(movements.rows, [{ sku: 'AA', on_hand_delta: '2' }, { sku: 'BB', on_hand_delta: '-4' }, { sku: 'CC', on_hand_delta: '-4' }]);
  const costPreview = (actor, input) => previewProductionInputCost(db, actor, original.id, input);
  const costAssumptions = { currency: 'BRL', unitCosts: [{ sku: 'bb', unitCostMinor: '9007199254740993' }] };
  const preview = await transaction(db, async client => {
    await client.query('SET TRANSACTION READ ONLY');
    return previewProductionInputCost(client, planner, original.id, costAssumptions);
  });
  assert.deepEqual(preview, {
    orderId: original.id, currency: 'BRL',
    inputs: [
      { sku: 'BB', consumedQuantity: '4', unitCostMinor: '9007199254740993', costMinor: '36028797018963972' },
      { sku: 'CC', consumedQuantity: '4', unitCostMinor: null, costMinor: null },
    ],
    pricedSubtotalMinor: '36028797018963972', totalMinor: null, complete: false,
    comparison: { processedQuantity: '2', inputs: [
      { sku: 'BB', expectedQuantity: '4', consumedQuantity: '4', varianceQuantity: '0' },
      { sku: 'CC', expectedQuantity: '4', consumedQuantity: '4', varianceQuantity: '0' },
    ] },
  });
  const exportCostPreview = (actor, input) => transaction(db, async client => {
    await client.query('SET TRANSACTION READ ONLY');
    return exportProductionInputCostPreview(client, actor, original.id, input);
  });
  assert.deepEqual(await exportCostPreview(planner, costAssumptions), {
    schemaVersion: 1, assumptions: { currency: 'BRL', unitCosts: [{ sku: 'BB', unitCostMinor: '9007199254740993' }] }, preview,
  });
  const costWithZero = {
    ...costAssumptions, unitCosts: [...costAssumptions.unitCosts, { sku: 'CC', unitCostMinor: '0' }],
  };
  const expectedWithZero = {
    ...preview, inputs: [preview.inputs[0], { ...preview.inputs[1], unitCostMinor: '0', costMinor: '0' }],
    totalMinor: '36028797018963972', complete: true,
  };
  const controller = { ...manager, role: 'controller' };
  assert.deepEqual(await costPreview(controller, costWithZero), expectedWithZero);
  const exportedWithZero = await exportCostPreview(controller, {
    currency: ' brl ', unitCosts: [...costWithZero.unitCosts, { sku: 'AA', unitCostMinor: '999' }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(exportedWithZero)), {
    schemaVersion: 1,
    assumptions: { currency: 'BRL', unitCosts: [{ sku: 'BB', unitCostMinor: '9007199254740993' }, { sku: 'CC', unitCostMinor: '0' }] },
    preview: expectedWithZero,
  });
  await assert.rejects(exportCostPreview(operator, costAssumptions), { code: 'PRODUCTION_ACCESS_DENIED' });
  await assert.rejects(exportCostPreview({ ...manager, branchId: 'other' }, costAssumptions), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
  await assert.rejects(exportCostPreview(planner, { currency: 'BR' }), { code: 'INVALID_PRODUCTION_INPUT_COST' });
  await assert.rejects(costPreview(planner, { ...costAssumptions, includeCostVariance: 'true' }),
    { code: 'INVALID_PRODUCTION_INPUT_COST_VARIANCE' });
  await assert.rejects(costPreview(planner, { ...costAssumptions, includeMovementCost: 'true' }),
    { code: 'INVALID_PRODUCTION_INPUT_MOVEMENT_COST' });
  const rollbackComparison = new Error('Descartar movimentos sintéticos de divergência');
  await assert.rejects(transaction(db, async client => {
    await client.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
      VALUES ($1,$2,'BB','production_order',$3,-1,0), ($1,$2,'CC','production_order',$3,4,0)`,
    [planner.companyId, planner.branchId, original.id]);
    const traceAssumptions = { ...costAssumptions, includeMovementTrace: true };
    const divergent = await previewProductionInputCost(client, planner, original.id, traceAssumptions);
    assert.deepEqual(divergent.inputs.map(row => row.sku), ['BB']);
    assert.deepEqual(divergent.comparison, { processedQuantity: '2', inputs: [
      { sku: 'BB', expectedQuantity: '4', consumedQuantity: '5', varianceQuantity: '1' },
      { sku: 'CC', expectedQuantity: '4', consumedQuantity: '0', varianceQuantity: '-4' },
    ] });
    assert.deepEqual(divergent.movementTrace, [
      { sku: 'BB', origins: [{ sourceType: 'production_order', issuedQuantity: '5', returnedQuantity: '0' }] },
      { sku: 'CC', origins: [{ sourceType: 'production_order', issuedQuantity: '4', returnedQuantity: '4' }] },
    ]);
    assert.deepEqual(await exportProductionInputCostPreview(client, planner, original.id, traceAssumptions), {
      schemaVersion: 1, assumptions: { currency: 'BRL', unitCosts: [{ sku: 'BB', unitCostMinor: '9007199254740993' }],
        includeMovementTrace: true }, preview: divergent,
    });
    const partialCostAssumptions = { ...costAssumptions, includeCostVariance: true };
    const costVariance = {
      complete: false,
      inputs: [
        { sku: 'BB', unitCostMinor: '9007199254740993', expectedMinor: '36028797018963972',
          consumedMinor: '45035996273704965', varianceMinor: '9007199254740993' },
        { sku: 'CC', unitCostMinor: null, expectedMinor: null, consumedMinor: null, varianceMinor: null },
      ],
      pricedSubtotals: { expectedMinor: '36028797018963972', consumedMinor: '45035996273704965', varianceMinor: '9007199254740993' },
    };
    const partialCost = await previewProductionInputCost(client, planner, original.id, partialCostAssumptions);
    assert.deepEqual(partialCost.costVariance, costVariance);
    assert.equal(partialCost.complete, true);
    const fullExport = await exportProductionInputCostPreview(client, planner, original.id, {
      ...partialCostAssumptions, unitCosts: [...costAssumptions.unitCosts, { sku: 'cc', unitCostMinor: '10' }],
    });
    assert.deepEqual(fullExport.preview.costVariance, {
      complete: true,
      inputs: [costVariance.inputs[0], { sku: 'CC', unitCostMinor: '10', expectedMinor: '40', consumedMinor: '0', varianceMinor: '-40' }],
      pricedSubtotals: { expectedMinor: '36028797018964012', consumedMinor: '45035996273704965', varianceMinor: '9007199254740953' },
    });
    assert.deepEqual(fullExport.assumptions, { currency: 'BRL', includeCostVariance: true,
      unitCosts: [{ sku: 'BB', unitCostMinor: '9007199254740993' }, { sku: 'CC', unitCostMinor: '10' }] });
    const movementScenario = { ...costAssumptions, includeMovementCost: true };
    const movementCost = await previewProductionInputCost(client, planner, original.id, movementScenario);
    assert.equal(movementCost.movementTrace, undefined);
    assert.deepEqual(movementCost.movementCosts, {
      complete: false,
      inputs: [
        { sku: 'BB', unitCostMinor: '9007199254740993', origins: [{ sourceType: 'production_order',
          issuedMinor: '45035996273704965', returnedMinor: '0', netMinor: '45035996273704965' }] },
        { sku: 'CC', unitCostMinor: null, origins: [{ sourceType: 'production_order',
          issuedMinor: null, returnedMinor: null, netMinor: null }] },
      ],
      pricedSubtotals: { issuedMinor: '45035996273704965', returnedMinor: '0', netMinor: '45035996273704965' },
    });
    const completeMovementScenario = { ...movementScenario,
      unitCosts: [...movementScenario.unitCosts, { sku: 'CC', unitCostMinor: '10' }] };
    const movementExport = await exportProductionInputCostPreview(client, planner, original.id, completeMovementScenario);
    assert.deepEqual(movementExport.assumptions, { ...completeMovementScenario,
      unitCosts: [{ sku: 'BB', unitCostMinor: '9007199254740993' }, { sku: 'CC', unitCostMinor: '10' }] });
    assert.equal(movementExport.preview.movementCosts.complete, true);
    assert.deepEqual(movementExport.preview.movementCosts.inputs[1].origins, [
      { sourceType: 'production_order', issuedMinor: '40', returnedMinor: '40', netMinor: '0' },
    ]);
    assert.deepEqual(movementExport.preview.movementCosts.pricedSubtotals,
      { issuedMinor: '45035996273705005', returnedMinor: '40', netMinor: '45035996273704965' });
    throw rollbackComparison;
  }), rollbackComparison);
  await assert.rejects(costPreview(operator, costAssumptions), { code: 'PRODUCTION_ACCESS_DENIED' });
  await assert.rejects(costPreview({ ...manager, branchId: 'other' }, costAssumptions), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
  await assert.rejects(costPreview({ ...manager, companyId: 'other' }, costAssumptions), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
  await assert.rejects(costPreview(planner, { ...costAssumptions, includeMovementTrace: 'true' }), { code: 'INVALID_PRODUCTION_INPUT_COST_TRACE' });
  for (const input of [
    { ...costAssumptions, currency: 'BRL,USD' },
    { ...costAssumptions, unitCosts: [...costAssumptions.unitCosts, { sku: 'BB', unitCostMinor: '1' }] },
    { ...costAssumptions, unitCosts: [{ sku: 'BB', unitCostMinor: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...costAssumptions, unitCosts: [{ sku: 'BB', unitCostMinor: '1.05' }] },
  ]) {
    await assert.rejects(costPreview(planner, input), { code: 'INVALID_PRODUCTION_INPUT_COST' });
  }
  await assert.rejects(act(manager, original.id, 'cancel'), { code: 'PRODUCTION_INVALID_STATE' });

  const stale = await open(1);
  await act(manager, stale.id, 'release');
  await reviseBill(1);
  await assert.rejects(act(operator, stale.id, 'complete'), { code: 'PRODUCTION_BOM_STALE' });
  assert.equal((await act(manager, stale.id, 'cancel')).status, 'CANCELLED');
  const inactive = await open(1);
  await db.query("UPDATE erp_product SET active = false WHERE company_id = 'co' AND sku = 'CC'");
  await assert.rejects(act(manager, inactive.id, 'release'), { code: 'PRODUCTION_PRODUCT_INACTIVE' });

  await t.test('apontamentos parciais são atômicos e concluem só com a quantidade total', async () => {
    await db.query("UPDATE erp_product SET active = true WHERE company_id = 'co' AND sku = 'CC'");
    const order = await open(5);
    await act(manager, order.id, 'release');
    const report = (reference, quantity) => transaction(db,
      client => actOnProductionOrder(client, operator, order.id, 'report', { reason, reference, quantity }));
    await move('BB', 5);
    await assert.rejects(report('AP-01', 2), { code: 'STOCK_CONFLICT' });
    assert.equal((await listProductionOrders(db, planner)).find(row => row.id === order.id).reports.length, 0);
    await move('CC', 5);
    const partial = await report('AP-01', 2);
    assert.equal(partial.status, 'RELEASED');
    assert.equal(partial.completedBy, null);
    assert.equal(partial.producedQuantity, 2);
    assert.equal(partial.remainingQuantity, 3);
    await assert.rejects(report('ap-01', 1), { code: 'DUPLICATE_PRODUCTION_REPORT' });
    await assert.rejects(act(manager, order.id, 'cancel'), { code: 'PRODUCTION_ALREADY_STARTED' });
    await reviseBill(3);
    const concurrent = await Promise.allSettled([report('AP-02', 2), report('AP-03', 2)]);
    assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_QUANTITY_EXCEEDS_REMAINING');
    const finished = await act(operator, order.id, 'complete');
    assert.equal(finished.status, 'COMPLETED');
    assert.equal(finished.producedQuantity, 5);
    assert.equal(finished.remainingQuantity, 0);
    assert.deepEqual(finished.reports.map(row => row.quantity), [1, 2, 2]);
    assert.deepEqual(await listStock(db, planner), [
      { sku: 'AA', onHand: 7, reserved: 0 }, { sku: 'BB', onHand: 3, reserved: 2 }, { sku: 'CC', onHand: 2, reserved: 2 },
    ]);
  });

  await t.test('perda consome insumos, sem fabricar unidades, e disputa o saldo com o apontamento de peças boas', async () => {
    const order = await open(3);
    await act(manager, order.id, 'release');
    const post = (action, reference, quantity, actor = operator) => transaction(db, client =>
      actOnProductionOrder(client, actor, order.id, action, { reason, reference, quantity }));
    await assert.rejects(post('loss', 'PERDA-1', 1, manager), { code: 'PRODUCTION_ACCESS_DENIED' });
    await assert.rejects(post('loss', 'PERDA-1', 1), { code: 'STOCK_CONFLICT' });
    assert.equal((await listProductionOrders(db, planner)).find(row => row.id === order.id).reports.length, 0);
    await move('BB', 9);
    await move('CC', 9);
    const lost = await post('loss', 'PERDA-1', 1);
    assert.equal(lost.producedQuantity, 0);
    assert.equal(lost.lostQuantity, 1);
    assert.equal(lost.remainingQuantity, 2);
    assert.equal(lost.reports[0].kind, 'LOSS');
    const stock = await db.query('SELECT sku, on_hand_delta FROM erp_stock_movement WHERE source_id = $1 ORDER BY sku', [lost.reports[0].id]);
    assert.deepEqual(stock.rows, [{ sku: 'BB', on_hand_delta: '-3' }, { sku: 'CC', on_hand_delta: '-3' }]);
    await assert.rejects(post('report', 'perda-1', 1), { code: 'DUPLICATE_PRODUCTION_REPORT' });
    await assert.rejects(act(manager, order.id, 'cancel'), { code: 'PRODUCTION_ALREADY_STARTED' });
    const raced = await Promise.allSettled([post('loss', 'PERDA-2', 2), post('report', 'AP-04', 2)]);
    const finished = raced.find(result => result.status === 'fulfilled').value;
    assert.equal(raced.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_INVALID_STATE');
    assert.equal(finished.status, 'COMPLETED');
    assert.equal(finished.remainingQuantity, 0);
    assert.equal(finished.producedQuantity + finished.lostQuantity, 3);
  });

  await t.test('estorno integral da produção confere lote e repõe os insumos dos movimentos originais', async () => {
    await move('BB', 12);
    await move('CC', 12);
    const order = await open(1);
    await act(manager, order.id, 'release');
    const stockBefore = await listStock(db, planner);
    const lot = { sku: 'AA', lotCode: 'ESTORNO-OUTPUT' };
    const produced = await transaction(db, client => actOnProductionOrder(client, operator, order.id, 'complete', { reason, lotCode: lot.lotCode }));
    const reportId = produced.reports[0].id;
    const preview = () => previewProductionInputCost(db, manager, order.id, { currency: 'BRL' });
    assert.deepEqual((await preview()).inputs.map(({ sku, consumedQuantity }) => [sku, consumedQuantity]),
      [['BB', '3'], ['CC', '3']]);
    const reverse = actor => transaction(db, client => actOnProductionOrder(client, actor, order.id, 'reverse-output', { reportId, reason }));
    await assert.rejects(reverse(operator), { code: 'PRODUCTION_ACCESS_DENIED' });
    await assert.rejects(reverse({ ...manager, branchId: 'other' }), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(reverse(manager), { code: 'PRODUCTION_OUTPUT_LOT_NOT_REVERSIBLE' });
    const controller = { ...manager, role: 'controller' };
    await transaction(db, client => actOnProductionLotStock(client, controller, { ...lot, action: 'initialize', quantity: 1, reason }));
    const raced = await Promise.allSettled([reverse(manager), reverse(manager)]);
    const reversed = raced.find(result => result.status === 'fulfilled').value;
    assert.equal(raced.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_OUTPUT_ALREADY_REVERSED');
    assert.equal(reversed.status, 'RELEASED');
    assert.equal(reversed.remainingQuantity, 1);
    assert.equal(reversed.producedQuantity, 0);
    const reversedYield = await readProductionOrderYield(db, planner, order.id);
    assert.deepEqual(reversedYield.output, { gross: '1', reversed: '1', net: '0', recorded: '0', difference: '0' });
    assert.equal(reversedYield.outputShareBasisPoints, null);
    const reversedDaily = await readProductionOrderYield(db, planner, order.id, { daily: '1' });
    assert.deepEqual(reversedDaily.daily, [{ date: new Date(produced.reports[0].reportedAt).toISOString().slice(0, 10),
      output: { gross: '1', reversed: '1', net: '0' }, loss: { gross: '0', reversed: '0', net: '0' } }]);
    assert.equal(reversedYield.daily, undefined);
    assert.deepEqual(await preview(), {
      orderId: order.id, currency: 'BRL', inputs: [], pricedSubtotalMinor: '0', totalMinor: '0', complete: true,
      comparison: { processedQuantity: '0', inputs: [
        { sku: 'BB', expectedQuantity: '0', consumedQuantity: '0', varianceQuantity: '0' },
        { sku: 'CC', expectedQuantity: '0', consumedQuantity: '0', varianceQuantity: '0' },
      ] },
    });
    assert.equal(reversed.reports[0].reversal.reversedBy, manager.id);
    assert.deepEqual(await listStock(db, planner), stockBefore);
    const after = await getProductionLotStock(db, controller, lot);
    assert.equal(after.quantity, '0');
    assert.equal(after.status, 'TRACKED');
    assert.deepEqual(after.outputReversal, { ...reversed.reports[0].reversal });
    const dossier = await exportProductionLotDossier(db, controller, lot);
    assert.deepEqual(dossier.lot.outputReversal, after.outputReversal);
    assert.deepEqual(dossier.stock.outputReversal, after.outputReversal);
    assert.deepEqual(await exportProductionLotDossier(db, planner, lot), { ...dossier, stock: null });
    assert.ok((await getProductionLotReversalEvidence(db, controller, lot)).blockers.includes('OUTPUT_ALREADY_REVERSED'));
    assert.ok(after.events.some(event => event.action === 'production_output_reversal' && event.quantity === '1'));
    await assert.rejects(db.query('DELETE FROM erp_production_output_reversal WHERE report_id = $1', [reportId]), { code: 'P0001' });

    const another = await open(1);
    await act(manager, another.id, 'release');
    const usedLot = { sku: 'AA', lotCode: 'ESTORNO-OUTPUT-BAIXADO' };
    const output = await transaction(db, client => actOnProductionOrder(client, operator, another.id, 'complete', { reason, lotCode: usedLot.lotCode }));
    for (const action of ['initialize', 'release']) {
      await transaction(db, client => actOnProductionLotStock(client, controller, { ...usedLot, action, quantity: 1, reason }));
    }
    const released = await getProductionLotStock(db, controller, usedLot);
    assert.equal(released.quantity, '0');
    assert.equal(released.outputReversal, null);
    const queue = reversalStatus => listProductionLotStockQueue(db, controller, { sku: 'AA', reversalStatus });
    assert.deepEqual((await queue('REVERSED')).lots.map(row => [row.lotCode, row.quantity, row.outputReversal]),
      [[lot.lotCode, '0', after.outputReversal]]);
    assert.ok((await queue('NOT_REVERSED')).lots.some(row => row.lotCode === usedLot.lotCode && row.outputReversal === null));
    assert.deepEqual(await listProductionLotStockQueue(db, { ...controller, branchId: 'other' }, { reversalStatus: 'REVERSED' }),
      { lots: [], truncated: false });
    await assert.rejects(queue('INVALID'), { code: 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_FILTER' });
    await assert.rejects(transaction(db, client => actOnProductionOrder(client, manager, another.id, 'reverse-output',
      { reportId: output.reports[0].id, reason })), { code: 'PRODUCTION_OUTPUT_LOT_NOT_REVERSIBLE' });
  });

  await t.test('estorno restaura somente os insumos da perda, reabre a ordem e protege inspeções', async () => {
    await move('BB', 12);
    await move('CC', 12);
    const order = await open(2);
    await act(manager, order.id, 'release');
    const loss = await transaction(db, client =>
      actOnProductionOrder(client, operator, order.id, 'loss', { reason, reference: 'PERDA-ESTORNO', quantity: 1 }));
    const lossId = loss.reports[0].id;
    const completed = await act(operator, order.id, 'complete');
    const completedYield = await readProductionOrderYield(db, planner, order.id);
    assert.equal(completedYield.status, 'MATCHED');
    assert.equal(completedYield.processed, '2');
    assert.equal(completedYield.pending, '0');
    assert.equal(completedYield.outputShareBasisPoints, 5000);
    assert.equal(completedYield.lossShareBasisPoints, 5000);
    await assert.rejects(readProductionOrderYield(db, { ...planner, branchId: 'other' }, order.id),
      { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(readProductionOrderYield(db, { ...planner, role: 'requester' }, order.id),
      { code: 'PRODUCTION_ACCESS_DENIED' });
    const outputId = completed.reports.find(report => report.kind === 'OUTPUT').id;
    const preview = () => previewProductionInputCost(db, manager, order.id, {
      currency: 'BRL', unitCosts: [{ sku: 'BB', unitCostMinor: 5 }, { sku: 'CC', unitCostMinor: 5 }], includeMovementTrace: true,
    });
    const completedPreview = await preview();
    assert.equal(completedPreview.totalMinor, '60');
    assert.equal(completedPreview.comparison.processedQuantity, '2');
    const reverse = (actor, reportId = lossId) => transaction(db, client =>
      actOnProductionOrder(client, actor, order.id, 'reverse-loss', { reason, reportId }));
    await assert.rejects(reverse(operator), { code: 'PRODUCTION_ACCESS_DENIED' });
    await assert.rejects(reverse({ ...manager, id: operator.id }), { code: 'PRODUCTION_SEGREGATION' });
    await assert.rejects(reverse({ ...manager, branchId: 'other' }), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(reverse(manager, outputId), { code: 'PRODUCTION_REPORT_NOT_LOSS' });
    const before = await listStock(db, planner);
    const outcomes = await Promise.allSettled([reverse(manager), reverse(manager)]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_LOSS_ALREADY_REVERSED');
    const reopened = outcomes.find(result => result.status === 'fulfilled').value;
    assert.equal(reopened.status, 'RELEASED');
    assert.equal(reopened.completedAt, null);
    assert.equal(reopened.lostQuantity, 0);
    const reopenedYield = await readProductionOrderYield(db, planner, order.id);
    assert.deepEqual(reopenedYield.loss, { gross: '1', reversed: '1', net: '0', recorded: '0', difference: '0' });
    assert.equal(reopenedYield.outputShareBasisPoints, 10000);
    const reopenedDaily = await readProductionOrderYield(db, planner, order.id, { daily: '1' });
    const lossDay = new Date(loss.reports[0].reportedAt).toISOString().slice(0, 10);
    assert.deepEqual(reopenedDaily.daily.find(row => row.date === lossDay).loss, { gross: '1', reversed: '1', net: '0' });
    assert.equal(reopenedDaily.daily.reduce((sum, day) => sum + BigInt(day.output.net), 0n), 1n);
    const lossDateYield = await readProductionOrderYield(db, planner, order.id, { daily: '1', from: lossDay, to: lossDay });
    const selectedDay = reopenedDaily.daily.find(day => day.date === lossDay);
    assert.deepEqual(lossDateYield.daily, [selectedDay]);
    assert.deepEqual(lossDateYield.period, { from: lossDay, to: lossDay, output: selectedDay.output, loss: selectedDay.loss });
    assert.deepEqual(lossDateYield.output, reopenedYield.output);
    const emptyPeriodYield = await readProductionOrderYield(db, planner, order.id, { daily: '1', to: '2000-01-01' });
    const zero = { gross: '0', reversed: '0', net: '0' };
    assert.deepEqual(emptyPeriodYield.daily, []);
    assert.deepEqual(emptyPeriodYield.period, { from: null, to: '2000-01-01', output: zero, loss: zero });
    assert.equal(emptyPeriodYield.status, reopenedYield.status);
    for (const filter of [{ from: lossDay }, { daily: '1', from: '2025-02-29' }, { daily: '1', from: lossDay, to: '2000-01-01' }]) {
      await assert.rejects(readProductionOrderYield(null, planner, order.id, filter), { code: 'INVALID_PRODUCTION_YIELD_RANGE' });
    }
    await assert.rejects(readProductionOrderYield(null, planner, order.id, { daily: '0' }), { code: 'INVALID_PRODUCTION_YIELD_DAILY' });
    const reopenedPreview = await preview();
    assert.equal(reopenedPreview.totalMinor, '30');
    assert.deepEqual(reopenedPreview.comparison, { processedQuantity: '1', inputs: [
      { sku: 'BB', expectedQuantity: '3', consumedQuantity: '3', varianceQuantity: '0' },
      { sku: 'CC', expectedQuantity: '3', consumedQuantity: '3', varianceQuantity: '0' },
    ] });
    assert.deepEqual(reopenedPreview.movementTrace.map(({ sku, origins }) => ({ sku,
      reversals: origins.filter(origin => origin.sourceType === 'production_loss_reversal'),
    })), ['BB', 'CC'].map(sku => ({ sku,
      reversals: [{ sourceType: 'production_loss_reversal', issuedQuantity: '0', returnedQuantity: '3' }],
    })));
    assert.equal(reopened.producedQuantity, 1);
    assert.equal(reopened.remainingQuantity, 1);
    const reversal = reopened.reports.find(report => report.id === lossId).reversal;
    assert.equal(reversal.reversedBy, manager.id);
    const dossier = await exportProductionReportDossier(db, planner, order.id, lossId);
    assert.equal(dossier.schemaVersion, 1);
    assert.equal(dossier.orderId, order.id);
    assert.equal(dossier.report.kind, 'LOSS');
    assert.equal(dossier.report.reversal.id, reversal.id);
    assert.deepEqual(dossier.inputLots, []);
    assert.deepEqual(dossier.movements.map(row => [row.sku, row.sourceType, row.sourceId, row.onHandDelta]), [
      ['BB', 'production_loss', lossId, '-3'], ['CC', 'production_loss', lossId, '-3'],
      ['BB', 'production_loss_reversal', reversal.id, '3'], ['CC', 'production_loss_reversal', reversal.id, '3'],
    ]);
    const reconciledDossier = await exportProductionReportDossier(db, planner, order.id, lossId, { reconciliation: '1' });
    assert.equal(reconciledDossier.reconciliation.status, 'MATCHED');
    assert.deepEqual(reconciledDossier.reconciliation.rows.map(row => [row.sku, row.phase, row.expectedOnHandDelta, row.difference]), [
      ['BB', 'ORIGINAL', '-3', '0'], ['BB', 'REVERSAL', '3', '0'], ['CC', 'ORIGINAL', '-3', '0'], ['CC', 'REVERSAL', '3', '0'],
    ]);
    const { rows: extraMoves } = await db.query(`INSERT INTO erp_stock_movement
      (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
      VALUES ('co', 'main', 'BB', 'production_loss', $1, -1, 0), ('co', 'main', 'BB', 'production_loss', $1, 1, 0) RETURNING id`, [lossId]);
    const divergentDossier = await exportProductionReportDossier(db, planner, order.id, lossId, { reconciliation: '1' });
    assert.equal(divergentDossier.reconciliation.status, 'DIVERGENT');
    assert.deepEqual(divergentDossier.reconciliation.rows[0], { ...reconciledDossier.reconciliation.rows[0], movementCount: 3, status: 'DIVERGENT' });
    await db.query('DELETE FROM erp_stock_movement WHERE id = ANY($1::bigint[])', [extraMoves.map(row => row.id)]);
    await assert.rejects(exportProductionReportDossier(db, { ...planner, branchId: 'other' }, order.id, lossId), { code: 'PRODUCTION_REPORT_NOT_FOUND' });
    await assert.rejects(exportProductionReportDossier(db, planner, randomUUID(), lossId), { code: 'PRODUCTION_REPORT_NOT_FOUND' });
    assert.deepEqual(await listStock(db, planner), before.map(position =>
      position.sku === 'AA' ? position : { ...position, onHand: position.onHand + 3 }));
    await assert.rejects(db.query('DELETE FROM erp_production_loss_reversal WHERE id = $1', [reversal.id]));
    const finished = await act(operator, order.id, 'complete');
    assert.equal(finished.producedQuantity, 2);
    assert.equal(finished.reports.filter(report => report.kind === 'OUTPUT').length, 2);
    await db.query('UPDATE erp_production_order SET produced_quantity = 1, lost_quantity = 1 WHERE id = $1', [order.id]);
    const divergentYield = await readProductionOrderYield(db, planner, order.id);
    assert.equal(divergentYield.status, 'DIVERGENT');
    assert.equal(divergentYield.output.difference, '1');
    assert.equal(divergentYield.loss.difference, '-1');
    await db.query('UPDATE erp_production_order SET produced_quantity = 2, lost_quantity = 0 WHERE id = $1', [order.id]);

    const inspectedOrder = await open(2);
    await act(manager, inspectedOrder.id, 'release');
    const inspectedLoss = await transaction(db, client =>
      actOnProductionOrder(client, operator, inspectedOrder.id, 'loss', { reason, reference: 'PERDA-INSPECAO', quantity: 1 }));
    await act(operator, inspectedOrder.id, 'complete');
    await db.query(
      `INSERT INTO erp_quality_inspection (id, company_id, branch_id, production_order_id, sku, produced_quantity,
                                           inspected_quantity, defective_quantity, inspector_id)
       VALUES ($1, 'co', 'main', $2, 'AA', 1, 1, 0, 'inspector')`, [randomUUID(), inspectedOrder.id],
    );
    await assert.rejects(transaction(db, client => actOnProductionOrder(client, manager, inspectedOrder.id, 'reverse-loss',
      { reason, reportId: inspectedLoss.reports[0].id })), { code: 'PRODUCTION_LOSS_ORDER_INSPECTED' });
  });
  await t.test('ordens congelam a sequência de etapas da revisão ativa e conservam a de ordens existentes', async () => {
    const draft = steps => transaction(db, client => createManufacturingRouting(client, planner, { sku: 'AA', steps }));
    const decide = (actor, id, action = 'activate') => transaction(db, client => actOnManufacturingRouting(client, actor, id, action, { reason }));
    const steps = [{ description: 'Preparar componentes', durationMinutes: 15 }, { description: 'Montagem', durationMinutes: 30 }];
    await assert.rejects(draft([{ ...steps[0], durationMinutes: 0 }]), { code: 'INVALID_ROUTING_STEP' });
    const firstRouting = await draft(steps);
    const obsoleteDraft = await draft(steps.slice(0, 1));
    assert.deepEqual(firstRouting.steps.map(row => row.sequence), [1, 2]);
    await assert.rejects(decide({ ...manager, id: planner.id }, firstRouting.id), { code: 'ROUTING_SEGREGATION' });
    await assert.rejects(decide({ ...manager, companyId: 'external' }, firstRouting.id), { code: 'ROUTING_NOT_FOUND' });
    await decide(manager, firstRouting.id);
    const frozen = await open(1);
    assert.deepEqual(frozen.routing, { id: firstRouting.id, revision: 1, steps: firstRouting.steps });
    const secondRouting = await draft([{ description: 'Montagem em bancada', durationMinutes: 20 }]);
    await decide(manager, secondRouting.id);
    await assert.rejects(decide(manager, obsoleteDraft.id), { code: 'ROUTING_REVISION_SUPERSEDED' });
    const next = await open(1);
    assert.equal(next.routing.id, secondRouting.id);
    const routingRegistry = await listManufacturingRoutings(db, planner, { sku: 'AA' });
    assert.equal(routingRegistry.find(row => row.id === firstRouting.id).status, 'RETIRED');
    assert.deepEqual(await exportManufacturingRoutings(db, planner, { sku: 'AA' }), {
      schemaVersion: 1, filters: { sku: 'AA' }, routings: routingRegistry,
    });
    assert.deepEqual((await exportManufacturingRoutings(db, { ...planner, companyId: 'external' }, { sku: 'AA' })).routings, []);
    await assert.rejects(exportManufacturingRoutings(db, operator), { code: 'ROUTING_ACCESS_DENIED' });
    await assert.rejects(exportManufacturingRoutings(db, planner, { sku: '' }), { code: 'INVALID_ROUTING_SKU' });
    assert.deepEqual((await listProductionOrders(db, planner)).find(row => row.id === frozen.id).routing, frozen.routing);
    await assert.rejects(db.query("UPDATE erp_production_order SET routing_snapshot = NULL WHERE id = $1", [frozen.id]));
    await assert.rejects(db.query("UPDATE erp_manufacturing_routing SET steps = '[{}]' WHERE id = $1", [secondRouting.id]));
    await decide(manager, secondRouting.id, 'retire');
    assert.equal((await open(1)).routing, null);
    await db.query(`INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co', 'HIST-ROTEIRO', 'Produto histórico', 'UN')`);
    await db.query(`INSERT INTO erp_manufacturing_routing (id, company_id, sku, revision, status, steps, created_by, created_at,
      activated_by, activated_at, activation_reason, retired_by, retired_at, retirement_reason)
      VALUES (gen_random_uuid(), 'co', 'HIST-ROTEIRO', 1, 'RETIRED', $1, 'planner', '2000-01-01T00:00:00Z',
        'manager', '2000-01-02T00:00:00Z', 'Ativação técnica', 'manager', '2000-01-03T00:00:00Z', 'Retirada técnica'),
        (gen_random_uuid(), 'co', 'HIST-ROTEIRO', 2, 'DRAFT', $1, 'planner', '2000-01-03T00:00:00Z',
          NULL, NULL, NULL, NULL, NULL, NULL)`, [JSON.stringify(firstRouting.steps)]);
    const historical = { sku: 'HIST-ROTEIRO', asOf: '2000-01-01', status: 'DRAFT' };
    const initial = await exportManufacturingRoutings(db, planner, historical);
    assert.deepEqual(initial.filters, historical);
    assert.deepEqual(initial.routings.map(row => [row.status, row.activatedBy, row.activationReason, row.retiredAt]),
      [['DRAFT', null, null, null]]);
    const activeAtCutoff = await listManufacturingRoutings(db, planner, { ...historical, asOf: '2000-01-02', status: 'ACTIVE' });
    assert.deepEqual(activeAtCutoff.map(row => [row.status, row.activatedBy, row.retirementReason]), [['ACTIVE', 'manager', null]]);
    await assert.rejects(listManufacturingRoutings(null, planner, { asOf: '2000-02-30' }), { code: 'INVALID_ROUTING_CUTOFF' });
  });

  await t.test('tempos reais usam a etapa congelada e preservam estoque e histórico paginado', async () => {
    const routing = await transaction(db, client => createManufacturingRouting(client, planner, { sku: 'AA',
      steps: [{ description: 'Montar', durationMinutes: 20 }, { description: 'Conferir', durationMinutes: 10 }],
    }));
    await transaction(db, client => actOnManufacturingRouting(client, manager, routing.id, 'activate', { reason }));
    const order = await open(1);
    const count = async () => (await db.query('SELECT count(*)::text FROM erp_stock_movement')).rows[0].count;
    const before = await count();
    const payload = { stepSequence: 1, actualMinutes: 21, reference: 'TEMPO-001', reason };
    const record = (actor, body) => transaction(db, client => recordRouteExecution(client, actor, order.id, body));
    const stepAction = (actor, sequence, action) => transaction(db, client => actOnRouteStep(client, actor, order.id, sequence, action, { reason }));
    const withActions = { stepActions: '1' };
    const allowed = { allowed: true, blocker: null };
    const denied = blocker => ({ allowed: false, blocker });
    const draftActions = await getRouteExecution(db, operator, order.id, withActions);
    assert.deepEqual(draftActions.steps[0].actions.recordTime, denied('ROUTE_EXECUTION_ORDER_NOT_RELEASED'));
    const worklist = options => listRouteExecutionWorklist(db, planner, { sku: 'AA', ...options });
    assert.ok(!(await worklist()).steps.some(step => step.orderId === order.id));
    await assert.rejects(listRouteExecutionWorklist(db, { ...planner, role: 'requester' }), { code: 'ROUTE_EXECUTION_ACCESS_DENIED' });
    await assert.rejects(worklist({ limit: 51 }), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER' });
    await assert.rejects(worklist({ status: 'IN_PROGRESS' }), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER' });
    for (const filters of [{ orderId: order.id.slice(0, 8) }, ...[0, 51, '1.5', '01', null].map(stepSequence => ({ stepSequence }))]) {
      await assert.rejects(worklist(filters), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER' });
    }
    await assert.rejects(record(operator, payload), { code: 'ROUTE_EXECUTION_ORDER_NOT_RELEASED' });
    await assert.rejects(stepAction(operator, 1, 'start'), { code: 'ROUTE_EXECUTION_ORDER_NOT_RELEASED' });
    await act(manager, order.id, 'release');
    const visible = (await worklist({ status: 'NO_RECORDED_TIME' })).steps.filter(step => step.orderId === order.id);
    assert.deepEqual(visible.map(step => [step.stepSequence, step.description, step.plannedMinutes, step.actualMinutes, step.entryCount]),
      [[1, 'Montar', 20, '0', '0'], [2, 'Conferir', 10, '0', '0']]);
    assert.equal(visible[0].routingRevision, routing.revision);
    assert.deepEqual(visible.map(({ lifecycleStatus, canStart }) => [lifecycleStatus, canStart]), [['NOT_STARTED', true], ['NOT_STARTED', false]]);
    const ready = { orderId: order.id, readiness: 'READY_TO_START', limit: 1 };
    const waiting = { ...ready, readiness: 'WAITING_FOR_PREDECESSOR' };
    const noTime = plannedMinutes => ({ timingStatus: 'NO_RECORDED_TIME', stepCount: '1', plannedMinutes, actualMinutes: '0', excessMinutes: '0' });
    const emptyTimingPage = { steps: [], truncated: false, timingSummary: [] };
    const waitingPage = { steps: [visible[1]], truncated: false, timingSummary: [noTime('10')] };
    assert.deepEqual(await worklist(ready), { steps: [visible[0]], truncated: false, timingSummary: [noTime('20')] });
    const rollbackReadyFixture = new Error('Encerrar cenário de espera da etapa');
    await assert.rejects(transaction(db, async client => {
      await client.query("UPDATE erp_production_order SET released_at = statement_timestamp() - interval '75 minutes 15 seconds' WHERE id = $1", [order.id]);
      const waitFilter = { orderId: order.id, minReadyMinutes: '75', limit: '1' };
      const aged = await listRouteExecutionWorklist(client, planner, waitFilter);
      assert.deepEqual(aged.steps.map(step => [step.stepSequence, step.readyMinutes]), [[1, '75']]);
      assert.ok(aged.steps[0].readySince);
      assert.deepEqual(aged.timingSummary, [noTime('20')]);
      assert.deepEqual(await exportRouteExecutionWorklist(client, planner, waitFilter), {
        schemaVersion: 1, filters: { sku: null, stepSequence: null, status: null, lifecycleStatus: null,
          orderId: order.id, minReadyMinutes: 75, limit: 1 }, ...aged,
      });
      assert.deepEqual(await listRouteExecutionWorklist(client, planner, { ...waitFilter, minReadyMinutes: '76' }), emptyTimingPage);
      assert.deepEqual(await listRouteExecutionWorklist(client, other, waitFilter), emptyTimingPage);
      await client.query(`INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason, occurred_at)
        VALUES ($1, 1, 'start', $2, $3, statement_timestamp() - interval '25 minutes 15 seconds')`, [order.id, operator.id, reason]);
      const runFilter = { orderId: order.id, minRunningMinutes: '25', limit: '1' };
      const running = await listRouteExecutionWorklist(client, planner, runFilter);
      assert.deepEqual(running.steps.map(step => [step.stepSequence, step.lifecycleStatus, step.runningMinutes]), [[1, 'IN_PROGRESS', '25']]);
      assert.ok(running.steps[0].startedAt);
      assert.deepEqual(running.timingSummary, [noTime('20')]);
      assert.deepEqual(await exportRouteExecutionWorklist(client, planner, runFilter), {
        schemaVersion: 1, filters: { sku: null, stepSequence: null, status: null, lifecycleStatus: null,
          orderId: order.id, minRunningMinutes: 25, limit: 1 }, ...running,
      });
      assert.deepEqual(await listRouteExecutionWorklist(client, planner, { ...runFilter, minRunningMinutes: '26' }), emptyTimingPage);
      assert.deepEqual(await listRouteExecutionWorklist(client, other, runFilter), emptyTimingPage);
      await client.query(`INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason, occurred_at)
        SELECT order_id, step_sequence, 'finish', actor_id, reason, occurred_at + interval '25 minutes 59.999999 seconds'
        FROM erp_production_route_step_event WHERE order_id = $1 AND step_sequence = 1 AND action = 'start'`, [order.id]);
      const durationFilter = { orderId: order.id, minCompletedMinutes: '25', maxCompletedMinutes: '25' };
      const completed = await listRouteExecutionWorklist(client, planner, durationFilter);
      assert.deepEqual(completed.steps.map(step => [step.stepSequence, step.lifecycleStatus, step.completedMinutes]), [[1, 'FINISHED', '25']]);
      assert.equal(completed.steps[0].startedAt, running.steps[0].startedAt);
      assert.ok(completed.steps[0].finishedAt);
      assert.deepEqual(completed.timingSummary, [noTime('20')]);
      assert.deepEqual(await listRouteExecutionWorklist(client, planner, { orderId: order.id, maxCompletedMinutes: '24' }), emptyTimingPage);
      assert.deepEqual(await listRouteExecutionWorklist(client, planner, { orderId: order.id, minCompletedMinutes: '26' }), emptyTimingPage);
      assert.deepEqual(await listRouteExecutionWorklist(client, other, durationFilter), emptyTimingPage);
      assert.deepEqual(await exportRouteExecutionWorklist(client, planner, durationFilter), {
        schemaVersion: 1, filters: { sku: null, stepSequence: null, status: null, lifecycleStatus: null, orderId: order.id,
          minCompletedMinutes: 25, maxCompletedMinutes: 25, limit: 50 }, ...completed,
      });
      const finishDay = completed.steps[0].finishedAt.slice(0, 10);
      const previousDay = new Date(Date.parse(finishDay) - 86400000).toISOString().slice(0, 10);
      const finishWindow = { finishedFrom: finishDay, finishedTo: finishDay };
      const inclusiveFinish = { ...durationFilter, ...finishWindow };
      assert.deepEqual(await listRouteExecutionWorklist(client, planner, { orderId: order.id, ...finishWindow }), completed);
      assert.deepEqual(await listRouteExecutionWorklist(client, planner, { orderId: order.id, finishedTo: previousDay }), emptyTimingPage);
      assert.deepEqual(await listRouteExecutionWorklist(client, other, inclusiveFinish), emptyTimingPage);
      assert.deepEqual(await exportRouteExecutionWorklist(client, planner, inclusiveFinish), {
        schemaVersion: 1, filters: { sku: null, stepSequence: null, status: null, lifecycleStatus: null, orderId: order.id,
          minCompletedMinutes: 25, maxCompletedMinutes: 25, limit: 50, ...finishWindow }, ...completed,
      });
      throw rollbackReadyFixture;
    }), error => error === rollbackReadyFixture);
    await assert.rejects(worklist({ minReadyMinutes: '-1' }), { code: 'INVALID_ROUTE_EXECUTION_READY_MINUTES' });
    await assert.rejects(worklist({ minRunningMinutes: '-1' }), { code: 'INVALID_ROUTE_EXECUTION_RUNNING_MINUTES' });
    await assert.rejects(worklist({ minCompletedMinutes: '2', maxCompletedMinutes: '1' }),
      { code: 'INVALID_ROUTE_EXECUTION_COMPLETED_MINUTES' });
    await assert.rejects(worklist({ finishedFrom: '2026-01-02', finishedTo: '2026-01-01' }),
      { code: 'INVALID_ROUTE_EXECUTION_FINISH_WINDOW' });
    await assert.rejects(worklist({ finishedTo: '2026-02-30' }), { code: 'INVALID_ROUTE_EXECUTION_FINISH_WINDOW' });
    assert.deepEqual(await worklist(waiting), waitingPage);
    assert.deepEqual(await exportRouteExecutionWorklist(db, planner, waiting), {
      schemaVersion: 1, filters: { sku: null, stepSequence: null, status: null, lifecycleStatus: null, ...waiting }, ...waitingPage,
    });
    assert.deepEqual(await listRouteExecutionWorklist(db, other, waiting), emptyTimingPage);
    await assert.rejects(worklist({ readiness: 'FINISHED' }), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER' });
    await assert.rejects(worklist({ timingStatus: 'WON' }), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER' });
    const selectedStep = await worklist({
      orderId: order.id.toUpperCase(), stepSequence: '2', status: 'NO_RECORDED_TIME', lifecycleStatus: 'NOT_STARTED', limit: 1,
    });
    assert.deepEqual(selectedStep, waitingPage);
    assert.deepEqual(await exportRouteExecutionWorklist(db, planner, {
      sku: 'AA', orderId: order.id.toUpperCase(), stepSequence: '2', status: 'NO_RECORDED_TIME', lifecycleStatus: 'NOT_STARTED', limit: '1',
    }), {
      schemaVersion: 1, filters: { sku: 'AA', orderId: order.id, stepSequence: 2, status: 'NO_RECORDED_TIME', lifecycleStatus: 'NOT_STARTED', limit: 1 },
      ...selectedStep,
    });
    const otherRegistry = await exportRouteExecutionWorklist(db, other);
    assert.deepEqual(otherRegistry.steps, []);
    assert.deepEqual(otherRegistry.filters, { sku: null, orderId: null, stepSequence: null, status: null, lifecycleStatus: null, limit: 50 });
    await assert.rejects(exportRouteExecutionWorklist(db, { ...planner, role: 'requester' }), { code: 'ROUTE_EXECUTION_ACCESS_DENIED' });
    await assert.rejects(exportRouteExecutionWorklist(db, planner, { limit: 51 }), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_FILTER' });
    assert.deepEqual(await worklist({ orderId: randomUUID(), stepSequence: 2 }), emptyTimingPage);
    assert.deepEqual(await listRouteExecutionWorklist(db, other, { orderId: order.id, stepSequence: 2 }), emptyTimingPage);
    const availableActions = await getRouteExecution(db, operator, order.id, withActions);
    assert.deepEqual(availableActions.steps.map(step => step.actions), [
      { start: allowed, finish: denied('ROUTE_STEP_INVALID_TRANSITION'), recordTime: allowed },
      { start: denied('ROUTE_STEP_PREDECESSOR_PENDING'), finish: denied('ROUTE_STEP_INVALID_TRANSITION'), recordTime: allowed },
    ]);
    assert.deepEqual(await exportRouteExecution(db, operator, order.id, withActions), {
      schemaVersion: 1, orderId: order.id, filters: { cursor: null, ...withActions }, ...availableActions,
    });
    assert.deepEqual((await getRouteExecution(db, manager, order.id, withActions)).steps[0].actions.start,
      denied('ROUTE_EXECUTION_ACCESS_DENIED'));
    assert.deepEqual((await getRouteExecution(db, { ...operator, id: manager.id }, order.id, withActions)).steps[0].actions.recordTime,
      denied('PRODUCTION_SEGREGATION'));
    await assert.rejects(getRouteExecution(db, other, order.id, withActions), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(getRouteExecution(db, operator, order.id, { stepActions: '0' }), { code: 'INVALID_ROUTE_STEP_ACTIONS' });
    await assert.rejects(stepAction(manager, 1, 'start'), { code: 'ROUTE_EXECUTION_ACCESS_DENIED' });
    await assert.rejects(stepAction(other, 1, 'start'), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(stepAction({ ...operator, id: manager.id }, 1, 'start'), { code: 'PRODUCTION_SEGREGATION' });
    await assert.rejects(stepAction(operator, 3, 'start'), { code: 'ROUTE_EXECUTION_STEP_UNAVAILABLE' });
    await assert.rejects(stepAction(operator, 2, 'start'), { code: 'ROUTE_STEP_PREDECESSOR_PENDING' });
    await assert.rejects(stepAction(operator, 1, 'finish'), { code: 'ROUTE_STEP_INVALID_TRANSITION' });
    const limited = await worklist({ status: 'NO_RECORDED_TIME', limit: '1' });
    assert.equal(limited.steps.length, 1);
    assert.equal(limited.truncated, true);
    const summaryCheck = await worklist({ orderId: order.id, timingStatus: 'NO_RECORDED_TIME', limit: 1 });
    assert.equal(summaryCheck.steps.length, 1);
    assert.deepEqual(summaryCheck.timingSummary, [{ ...noTime('30'), stepCount: '2' }]);
    assert.equal(summaryCheck.nextCursor, `${order.id}/1`);
    const nextFilters = { orderId: order.id, timingStatus: 'NO_RECORDED_TIME', limit: 1, cursor: summaryCheck.nextCursor };
    const nextPage = await listRouteExecutionWorklist(db, planner, nextFilters);
    assert.deepEqual(nextPage, { steps: [visible[1]], truncated: false, timingSummary: summaryCheck.timingSummary, nextCursor: null });
    assert.deepEqual(await exportRouteExecutionWorklist(db, planner, nextFilters), {
      schemaVersion: 1, filters: { sku: null, stepSequence: null, status: null, lifecycleStatus: null, ...nextFilters }, ...nextPage,
    });
    await assert.rejects(listRouteExecutionWorklist(db, other, nextFilters), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_CURSOR' });
    await assert.rejects(worklist({ cursor: `${order.id}/51` }), { code: 'INVALID_ROUTE_EXECUTION_WORKLIST_CURSOR' });
    assert.deepEqual(await exportRouteExecutionWorklist(db, planner, { sku: 'AA', status: 'NO_RECORDED_TIME', limit: '1' }), {
      schemaVersion: 1,
      filters: { sku: 'AA', orderId: null, stepSequence: null, status: 'NO_RECORDED_TIME', lifecycleStatus: null, limit: 1 },
      ...limited,
    });
    assert.deepEqual(await listRouteExecutionWorklist(db, other), emptyTimingPage);
    assert.deepEqual(await worklist({ sku: 'SEM-ORDENS' }), emptyTimingPage);
    await assert.rejects(record(other, payload), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(record(manager, payload), { code: 'ROUTE_EXECUTION_ACCESS_DENIED' });
    await assert.rejects(record({ ...operator, id: planner.id }, payload), { code: 'PRODUCTION_SEGREGATION' });
    await assert.rejects(record(operator, { ...payload, stepSequence: 3 }), { code: 'ROUTE_EXECUTION_STEP_UNAVAILABLE' });
    const duplicate = await Promise.allSettled([record(operator, payload), record(operator, { ...payload, reference: 'tempo-001' })]);
    const first = duplicate.find(result => result.status === 'fulfilled').value;
    assert.equal(duplicate.find(result => result.status === 'rejected').reason.code, 'DUPLICATE_ROUTE_EXECUTION_REFERENCE');
    const posted = (await worklist({ status: 'WITH_RECORDED_TIME' })).steps.filter(step => step.orderId === order.id);
    assert.deepEqual(posted.map(step => [step.stepSequence, step.actualMinutes, step.entryCount]), [[1, '21', '1']]);
    assert.equal(posted[0].lifecycleStatus, 'NOT_STARTED');
    assert.equal(posted[0].timingStatus, 'OVER_PLAN');
    assert.equal(posted[0].varianceMinutes, '1');
    assert.deepEqual((await worklist({ orderId: order.id, timingStatus: 'OVER_PLAN' })).timingSummary,
      [{ timingStatus: 'OVER_PLAN', stepCount: '1', plannedMinutes: '20', actualMinutes: '21', excessMinutes: '1' }]);
    const starts = await Promise.allSettled([stepAction(operator, 1, 'start'), stepAction(operator, 1, 'start')]);
    const started = starts.find(result => result.status === 'fulfilled').value;
    assert.equal(starts.find(result => result.status === 'rejected').reason.code, 'ROUTE_STEP_INVALID_TRANSITION');
    assert.equal(started.lifecycleStatus, 'IN_PROGRESS');
    assert.equal(started.startedBy, operator.id);
    assert.equal(started.startReason, reason);
    assert.deepEqual((await getRouteExecution(db, operator, order.id, withActions)).steps[0].actions.finish, allowed);
    assert.equal((await worklist({ lifecycleStatus: 'IN_PROGRESS' })).steps.find(step => step.orderId === order.id).stepSequence, 1);
    assert.equal((await worklist({ lifecycleStatus: 'NOT_STARTED' })).steps.find(step => step.orderId === order.id).canStart, false);
    assert.deepEqual(await worklist(ready), emptyTimingPage);
    const finished = await stepAction(operator, 1, 'finish');
    assert.equal(finished.lifecycleStatus, 'FINISHED');
    assert.equal(finished.startedAt, started.startedAt);
    assert.deepEqual(await worklist({ orderId: order.id, minRunningMinutes: '0' }), emptyTimingPage);
    assert.ok(finished.finishedAt >= finished.startedAt);
    assert.deepEqual((await getRouteExecution(db, operator, order.id, withActions)).steps[1].actions.start, allowed);
    assert.equal((await worklist({ lifecycleStatus: 'NOT_STARTED' })).steps.find(step => step.orderId === order.id).canStart, true);
    assert.equal((await worklist({ orderId: order.id, stepSequence: 2 })).steps[0].canStart, true);
    assert.deepEqual(await worklist(waiting), emptyTimingPage);
    assert.deepEqual((await worklist(ready)).steps.map(step => step.stepSequence), [2]);
    const secondReady = (await worklist({ ...ready, minReadyMinutes: '0' })).steps[0];
    assert.equal(secondReady.stepSequence, 2);
    assert.equal(new Date(secondReady.readySince).toISOString(), new Date(finished.finishedAt).toISOString());
    assert.equal((await stepAction(operator, 2, 'start')).lifecycleStatus, 'IN_PROGRESS');
    const audited = await getRouteExecution(db, planner, order.id);
    assert.deepEqual(audited.completionGate, { required: true, ready: false, pendingStepSequences: [2] });
    const lastUnit = { reason, quantity: 1, reference: 'ULTIMA-UNIDADE' };
    for (const action of ['complete', 'report', 'loss']) {
      await assert.rejects(transaction(db, client => actOnProductionOrder(client, operator, order.id, action, lastUnit)),
        { code: 'PRODUCTION_ROUTE_STEPS_PENDING' });
    }
    assert.equal(audited.steps[0].finishedBy, operator.id);
    assert.equal(audited.steps[0].finishedAt, finished.finishedAt);
    assert.equal(audited.steps[0].finishReason, reason);
    await assert.rejects(db.query("UPDATE erp_production_route_step_event SET reason = 'alterado' WHERE order_id = $1", [order.id]));
    await assert.rejects(db.query('DELETE FROM erp_production_route_step_event WHERE order_id = $1', [order.id]));
    assert.deepEqual((await worklist({ status: 'NO_RECORDED_TIME' })).steps.filter(step => step.orderId === order.id)
      .map(step => step.stepSequence), [2]);
    await assert.rejects(db.query('UPDATE erp_production_route_execution SET actual_minutes = 99 WHERE id = $1', [first.id]));
    await assert.rejects(db.query('DELETE FROM erp_production_route_execution WHERE id = $1', [first.id]));
    assert.equal(await count(), before);
    await record(operator, { stepSequence: 2, actualMinutes: 1, reference: 'TEMPO-PARCIAL', reason });
    const unfinished = await worklist({ orderId: order.id, timingStatus: 'UNFINISHED' });
    assert.deepEqual(unfinished.steps.map(step => [step.stepSequence, step.varianceMinutes]), [[2, null]]);
    assert.deepEqual(await worklist({ orderId: order.id, timingStatus: 'UNDER_PLAN' }), emptyTimingPage);
    await db.query(
      `INSERT INTO erp_production_route_execution (order_id, step_sequence, actual_minutes, reference, reason, recorded_by)
       SELECT $1, 2, 1, 'TEMPO-ETAPA-2-' || number, $2, $3 FROM generate_series(1, 49) AS number`, [order.id, reason, operator.id],
    );
    const recent = await getRouteExecution(db, planner, order.id);
    assert.equal(recent.routingRevision, routing.revision);
    assert.deepEqual(recent.steps.map(step => [step.actualMinutes, step.entryCount]), [['21', '1'], ['50', '50']]);
    assert.equal(recent.entries.length, 50);
    const older = await getRouteExecution(db, planner, order.id, { cursor: recent.nextCursor });
    assert.deepEqual(older.steps, recent.steps);
    assert.equal(older.entries[0].id, first.id);
    assert.equal(older.nextCursor, null);
    const firstPageExport = await exportRouteExecution(db, planner, order.id.toUpperCase());
    assert.deepEqual(JSON.parse(JSON.stringify(firstPageExport)), {
      schemaVersion: 1, orderId: order.id, filters: { cursor: null }, ...recent,
    });
    assert.equal(firstPageExport.steps[0].finishedBy, operator.id);
    assert.equal(firstPageExport.entries[0].recordedBy, operator.id);
    assert.deepEqual(await exportRouteExecution(db, planner, order.id, { cursor: recent.nextCursor }), {
      schemaVersion: 1, orderId: order.id, filters: { cursor: recent.nextCursor }, ...older,
    });
    await assert.rejects(exportRouteExecution(db, other, order.id), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(exportRouteExecution(db, { ...planner, companyId: 'other' }, order.id), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    await assert.rejects(exportRouteExecution(db, { ...planner, role: 'requester' }, order.id), { code: 'ROUTE_EXECUTION_ACCESS_DENIED' });
    await assert.rejects(exportRouteExecution(db, planner, order.id, { cursor: '0' }), { code: 'INVALID_ROUTE_EXECUTION_CURSOR' });
    const noGate = { required: false, ready: true, pendingStepSequences: [] };
    assert.deepEqual(await getRouteExecution(db, planner, legacyId), { routingRevision: null, steps: [], entries: [], nextCursor: null, completionGate: noGate });
    await stepAction(operator, 2, 'finish');
    assert.deepEqual((await getRouteExecution(db, planner, order.id)).completionGate, { ...noGate, required: true });
    for (const part of order.components) await move(part.sku, part.quantity);
    assert.equal((await act(operator, order.id, 'complete')).status, 'COMPLETED');
  });

  await t.test('lotes individuais identificam a produção efetiva e os insumos consumidos', async () => {
    const order = await open(2);
    const competingOrder = await open(1);
    await act(manager, order.id, 'release');
    await act(manager, competingOrder.id, 'release');
    await move('BB', 9);
    await move('CC', 9);
    const lotInput = { reason, reference: 'AP-LOTE', quantity: 1, lotCode: ' lote-42/a ' };
    const report = (id, action, input) => transaction(db, client => actOnProductionOrder(client, operator, id, action, input));
    await assert.rejects(report(order.id, 'loss', lotInput), { code: 'INVALID_PRODUCTION_LOT_ACTION' });
    await assert.rejects(report(order.id, 'report', { ...lotInput, lotCode: 'inválido' }), { code: 'INVALID_PRODUCTION_LOT_CODE' });
    const partial = await report(order.id, 'report', lotInput);
    assert.equal(partial.reports[0].lotCode, 'LOTE-42/A');
    const beforeDuplicate = await listStock(db, planner);
    await assert.rejects(report(competingOrder.id, 'complete', { reason, lotCode: 'lote-42/A' }), { code: 'DUPLICATE_PRODUCTION_LOT' });
    assert.deepEqual(await listStock(db, planner), beforeDuplicate);
    const complete = await report(order.id, 'complete', { reason, lotCode: 'LOTE-42/B' });
    assert.equal(complete.reports[0].lotCode, 'LOTE-42/B');
    const lot = await findProductionLot(db, planner, { sku: 'AA', lotCode: 'lote-42/a' });
    assert.equal(lot.orderId, order.id);
    assert.equal(lot.reportId, partial.reports[0].id);
    assert.equal(lot.quantity, 1);
    assert.equal(lot.routingRevision, order.routing.revision);
    assert.deepEqual(lot.components, [{ sku: 'BB', quantity: 3 }, { sku: 'CC', quantity: 3 }]);
    const lookup = { sku: lot.sku, lotCode: 'lote-42/a' };
    assert.deepEqual(await exportProductionLotDossier(db, planner, lookup), { schemaVersion: 1, lot, stock: null });
    await assert.rejects(exportProductionLotDossier(db, other, lookup), { code: 'PRODUCTION_LOT_NOT_FOUND' });
    await assert.rejects(exportProductionLotDossier(db, { ...planner, role: 'sales' }, lookup), { code: 'PRODUCTION_ACCESS_DENIED' });
    await assert.rejects(exportProductionLotDossier(db, planner, { ...lookup, lotCode: '\u0000' }), { statusCode: 400 });
    assert.deepEqual((await findProductionLot(db, planner, { sku: 'AA', lotCode: 'LOTE-42/B' })).components, lot.components);
    await assert.rejects(findProductionLot(db, other, { sku: 'AA', lotCode: lot.lotCode }), { code: 'PRODUCTION_LOT_NOT_FOUND' });
    await assert.rejects(findProductionLot(db, { ...planner, role: 'sales' }, { sku: 'AA', lotCode: lot.lotCode }), { code: 'PRODUCTION_ACCESS_DENIED' });
    await assert.rejects(db.query('UPDATE erp_production_report SET lot_code = $1 WHERE id = $2', ['OUTRO', lot.reportId]));
  });

  await t.test('saldo de lote exige reconciliação física e protege unidades dos fluxos genéricos', async () => {
    const controller = { ...planner, id: 'controller', role: 'controller' };
    const warehouse = { ...planner, id: 'warehouse', role: 'warehouse' };
    const lot = { sku: 'AA', lotCode: 'lote-42/a' };
    const second = { ...lot, lotCode: 'lote-42/b' };
    const apply = (actor, action, quantity, item = lot) => transaction(db, client =>
      actOnProductionLotStock(client, actor, { ...item, action, quantity, reason }));
    const unknown = await getProductionLotStock(db, warehouse, lot);
    assert.equal(unknown.status, 'UNVERIFIED');
    assert.equal(unknown.quantity, null);
    const unknownEvidence = await getProductionLotReversalEvidence(db, warehouse, lot);
    assert.equal(unknownEvidence.quantity, null);
    assert.equal(unknownEvidence.unreservedQuantity, null);
    assert.deepEqual(unknownEvidence.blockers, ['UNVERIFIED_STOCK']);
    assert.deepEqual(unknownEvidence.productionConsumption, { quantity: '0', reportCount: '0' });
    assert.deepEqual(unknownEvidence.movements, []);
    assert.deepEqual(await exportProductionLotReversalEvidence(db, warehouse, lot), { schemaVersion: 1, ...unknownEvidence });
    await assert.rejects(getProductionLotReversalEvidence(db, planner, lot), { statusCode: 403 });
    await assert.rejects(exportProductionLotReversalEvidence(db, planner, lot), { statusCode: 403 });
    await assert.rejects(getProductionLotReversalEvidence(db, { ...warehouse, companyId: 'other' }, lot), { statusCode: 404 });
    await assert.rejects(getProductionLotReversalEvidence(db, { ...warehouse, branchId: 'other' }, lot), { statusCode: 404 });
    await assert.rejects(exportProductionLotReversalEvidence(db, { ...warehouse, branchId: 'other' }, lot), { statusCode: 404 });
    assert.deepEqual((await exportProductionLotDossier(db, warehouse, lot)).stock, unknown);
    const queue = (filters, actor = warehouse) => listProductionLotStockQueue(db, actor, filters);
    const firstPage = await queue({ sku: lot.sku, status: 'UNVERIFIED', limit: '1' });
    assert.equal(firstPage.truncated, true);
    assert.equal(firstPage.lots.length, 1);
    assert.ok(firstPage.lots.every(row => row.quantity === null && row.lotReserved === null));
    const pageFilters = { sku: lot.sku, productionOrderId: unknown.productionOrderId, reversalStatus: 'NOT_REVERSED', limit: 1 };
    const orderFirstPage = await queue(pageFilters);
    assert.equal(orderFirstPage.lots[0].reportId, unknown.reportId);
    assert.equal(orderFirstPage.nextCursor, `0/${unknown.reportId}`);
    const nextSelection = { ...pageFilters, cursor: orderFirstPage.nextCursor };
    const orderSecondPage = await queue(nextSelection);
    assert.deepEqual(orderSecondPage.lots.map(row => row.lotCode), [second.lotCode.toUpperCase()]);
    assert.equal(orderSecondPage.truncated, false);
    assert.equal(orderSecondPage.nextCursor, null);
    assert.deepEqual(await exportProductionLotStockQueue(db, warehouse, nextSelection), {
      schemaVersion: 1, filters: { ...nextSelection, status: null }, ...orderSecondPage,
    });
    for (const actor of [{ ...warehouse, branchId: 'other' }, { ...warehouse, companyId: 'other' }]) {
      await assert.rejects(queue(nextSelection, actor), { code: 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_CURSOR' });
    }
    await assert.rejects(queue({ ...pageFilters, cursor: `2/${unknown.reportId}` }), {
      code: 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_CURSOR',
    });
    const lotSelection = { sku: lot.sku, lotCode: ` ${second.lotCode} `, productionOrderId: unknown.productionOrderId.toUpperCase(),
      status: 'UNVERIFIED', limit: 1 };
    const selectedLot = await queue(lotSelection);
    assert.deepEqual(selectedLot.lots.map(row => row.lotCode), [second.lotCode.toUpperCase()]);
    assert.equal(selectedLot.truncated, false);
    assert.deepEqual(await queue({ ...lotSelection, productionOrderId: randomUUID() }), { lots: [], truncated: false });
    assert.deepEqual(await queue(lotSelection, { ...warehouse, branchId: 'other' }), { lots: [], truncated: false });
    assert.deepEqual(await exportProductionLotStockQueue(db, warehouse, lotSelection), {
      schemaVersion: 1,
      filters: { ...lotSelection, lotCode: second.lotCode.toUpperCase(), productionOrderId: unknown.productionOrderId, reversalStatus: null },
      ...selectedLot,
    });
    const { rows: [reportDates] } = await db.query(`SELECT
      to_char(reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      to_char((reported_at AT TIME ZONE 'UTC')::date - 1, 'YYYY-MM-DD') AS previous_day,
      to_char((reported_at AT TIME ZONE 'UTC')::date + 1, 'YYYY-MM-DD') AS following_day
      FROM erp_production_report WHERE id = $1`, [selectedLot.lots[0].reportId]);
    const datedSelection = { ...lotSelection, reportedFrom: reportDates.day, reportedTo: reportDates.day };
    assert.deepEqual(await queue(datedSelection), selectedLot);
    assert.deepEqual(await exportProductionLotStockQueue(db, warehouse, datedSelection), {
      schemaVersion: 1,
      filters: { ...datedSelection, lotCode: second.lotCode.toUpperCase(), productionOrderId: unknown.productionOrderId, reversalStatus: null },
      ...selectedLot,
    });
    assert.deepEqual((await queue({ ...lotSelection, reportedTo: reportDates.previous_day })).lots, []);
    assert.deepEqual((await queue({ ...lotSelection, reportedFrom: reportDates.following_day })).lots, []);
    assert.deepEqual((await queue(datedSelection, { ...warehouse, branchId: 'other' })).lots, []);
    for (const dates of [{ reportedFrom: '2026-02-30' }, { reportedTo: '2026-12-30\n' },
      { reportedFrom: reportDates.following_day, reportedTo: reportDates.day }]) {
      await assert.rejects(queue(dates), { code: 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_REPORT_DATES' });
    }
    await assert.rejects(queue({ productionOrderId: `${unknown.productionOrderId}\n` }), { code: 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_FILTER' });
    assert.deepEqual(await exportProductionLotStockQueue(db, warehouse, {
      sku: ` ${lot.sku} `, status: 'UNVERIFIED', reversalStatus: 'NOT_REVERSED', limit: '1',
    }), {
      schemaVersion: 1,
      filters: { sku: lot.sku, status: 'UNVERIFIED', reversalStatus: 'NOT_REVERSED', limit: 1 },
      ...firstPage,
    });
    await assert.rejects(exportProductionLotStockQueue(db, planner), { statusCode: 403 });
    await assert.rejects(exportProductionLotStockQueue(db, warehouse, { reversalStatus: 'ALL' }), {
      code: 'INVALID_PRODUCTION_LOT_STOCK_QUEUE_FILTER',
    });
    assert.deepEqual(await exportProductionLotStockQueue(db, { ...warehouse, branchId: 'other' }), {
      schemaVersion: 1,
      filters: { sku: null, status: null, reversalStatus: null, limit: 100 },
      lots: [],
      truncated: false,
    });
    await assert.rejects(queue({}, planner), { statusCode: 403 });
    await assert.rejects(queue({ limit: '101' }), { statusCode: 400 });
    await assert.rejects(queue({ sku: '' }), { statusCode: 400 });
    await assert.rejects(queue({ status: 'ALL' }), { statusCode: 400 });
    assert.deepEqual(await queue({ sku: lot.sku }, { ...warehouse, branchId: 'other' }), { lots: [], truncated: false });
    assert.deepEqual(await queue({ sku: lot.sku }, { ...warehouse, companyId: 'other' }), { lots: [], truncated: false });
    const record = (actor, item, expiresOn) => transaction(db, client => recordProductionLotExpiry(client, actor, { ...item, expiresOn, reason }));
    await assert.rejects(record(warehouse, lot, unknown.businessDate), { statusCode: 403 });
    await assert.rejects(record(controller, lot, unknown.businessDate), { code: 'PRODUCTION_LOT_EXPIRY_UNTRACKED' });
    await assert.rejects(record(controller, lot, '2027-02-29'), { statusCode: 400 });
    await assert.rejects(getProductionLotStock(db, { ...warehouse, branchId: 'other' }, lot), { code: 'PRODUCTION_LOT_NOT_FOUND' });
    await assert.rejects(apply(warehouse, 'initialize', 1), { code: 'PRODUCTION_LOT_STOCK_ACCESS_DENIED' });
    await assert.rejects(apply(controller, 'initialize', 2), { code: 'PRODUCTION_LOT_STOCK_LIMIT' });
    const tracked = await apply(controller, 'initialize', 1);
    assert.deepEqual(await queue(nextSelection), orderSecondPage);
    const movedAnchorPage = await queue(pageFilters);
    assert.deepEqual(movedAnchorPage.lots.map(row => row.lotCode), [second.lotCode.toUpperCase()]);
    assert.equal((await queue({ ...pageFilters, cursor: movedAnchorPage.nextCursor })).lots[0].reportId, unknown.reportId);
    const countedEvidence = await getProductionLotReversalEvidence(db, warehouse, lot);
    assert.equal(countedEvidence.status, 'REQUIRES_REVIEW');
    assert.equal(countedEvidence.unreservedQuantity, '1');
    assert.deepEqual(countedEvidence.blockers, []);
    assert.equal(tracked.quantity, '1');
    assert.equal(tracked.onHand, unknown.onHand);
    assert.equal(BigInt(tracked.unassignedAvailable), BigInt(unknown.unassignedAvailable) - 1n);
    await assert.rejects(move('AA', 0, Number(unknown.unassignedAvailable)), { code: 'TRACKED_LOT_STOCK_CONFLICT' });
    await assert.rejects(move('AA', -Number(unknown.unassignedAvailable)), { code: 'TRACKED_LOT_STOCK_CONFLICT' });

    const issued = await Promise.allSettled([apply(warehouse, 'issue', 1), apply(warehouse, 'issue', 1)]);
    assert.equal(issued.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(issued.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_LOT_STOCK_INSUFFICIENT');
    const afterIssue = await getProductionLotStock(db, controller, lot);
    assert.equal(afterIssue.quantity, '0');
    const issuedEvidence = await getProductionLotReversalEvidence(db, controller, lot);
    assert.equal(issuedEvidence.status, 'BLOCKING_EVIDENCE');
    assert.ok(issuedEvidence.blockers.includes('INSUFFICIENT_LOCAL_UNRESERVED'));
    assert.deepEqual(issuedEvidence.movements.find(row => row.action === 'issue'), { action: 'issue', quantity: '1', count: '1' });
    assert.deepEqual(await exportProductionLotReversalEvidence(db, controller, lot), { schemaVersion: 1, ...issuedEvidence });
    assert.equal(BigInt(afterIssue.onHand), BigInt(unknown.onHand) - 1n);
    assert.equal(afterIssue.reserved, unknown.reserved);
    assert.equal(afterIssue.events[0].action, 'issue');
    assert.deepEqual((await exportProductionLotDossier(db, controller, lot)).stock, afterIssue);
    const { lots: trackedLots } = await queue({ sku: lot.sku, status: 'TRACKED' }, controller);
    const zeroLot = trackedLots.find(row => row.reportId === afterIssue.reportId);
    assert.equal(zeroLot.status, 'TRACKED');
    assert.equal(zeroLot.quantity, '0');
    assert.equal(zeroLot.lotReserved, '0');
    const { lots: unverifiedLots } = await queue({ sku: lot.sku, status: 'UNVERIFIED' });
    assert.ok(unverifiedLots.some(row => row.lotCode === 'LOTE-42/B' && row.quantity === null));
    assert.ok(!unverifiedLots.some(row => row.reportId === zeroLot.reportId));
    assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_stock_movement WHERE source_type = $1 AND source_id = $2',
      ['production_lot_issue', afterIssue.events[0].id])).rows[0].count, 1);
    await assert.rejects(db.query('DELETE FROM erp_production_lot_stock_event WHERE id = $1', [afterIssue.events[0].id]));
    await apply(controller, 'initialize', 1, second);
    const currentDate = (await getProductionLotStock(db, controller, second)).businessDate;
    const inclusive = await record(controller, second, currentDate);
    assert.equal(inclusive.expired, false);
    assert.equal(inclusive.expiresOn, currentDate);
    assert.equal(inclusive.lotAvailable, '1');
    assert.equal(inclusive.expiryEvidence.recordedBy, controller.id);
    const afterRelease = await apply(controller, 'release', 1, second);
    assert.equal(afterRelease.quantity, '0');
    assert.equal(afterRelease.onHand, afterIssue.onHand);
    assert.equal(afterRelease.unassignedAvailable, afterIssue.unassignedAvailable);
    await assert.rejects(apply(controller, 'initialize', 1, second), { code: 'PRODUCTION_LOT_STOCK_ALREADY_TRACKED' });
  });

  await t.test('vendas concorrem pelo lote reconciliado, liberam reservas e expedem o lote sem misturar saldos', async () => {
    const warehouse = { ...planner, id: 'warehouse', role: 'warehouse' };
    const controller = { ...planner, id: 'controller', role: 'controller' };
    const remote = { ...warehouse, branchId: 'other' };
    const lot = { sku: 'AA', lotCode: 'LOTE-VENDA' };
    const line = { sku: lot.sku, positionId: 'principal' };
    const production = await open(2);
    await act(manager, production.id, 'release');
    await move('BB', 10);
    await move('CC', 10);
    await transaction(db, client => actOnProductionOrder(client, operator, production.id, 'complete', { ...lot, reason }));
    const lotStock = () => getProductionLotStock(db, warehouse, lot);
    const warehouseAction = (actor, action, quantity) => transaction(db, client =>
      actOnProductionLotStock(client, actor, { ...lot, action, quantity, reason }));
    const store = createSalesStore(db);
    const mutate = (actor, order, action, payload, key = randomUUID()) => store.mutate({ actor, id: order?.id, action, payload, key });
    async function confirmedSale(quantity, actor = warehouse) {
      const order = await mutate({ ...actor, role: 'sales', id: 'sales' }, null, 'create', {
        customer: 'Indústria compradora', items: [{ sku: lot.sku, quantity, unitPriceMinor: 200 }],
      });
      return mutate({ ...actor, role: 'sales_manager', id: 'sales-manager' }, order, 'confirm', {});
    }
    const reserve = (order, allocationId, quantity, actor = warehouse, key) => mutate(actor, order, 'allocate', {
      allocationId, items: [{ ...line, lotCode: ' lote-venda ', quantity }],
    }, key);
    const first = await confirmedSale(2);
    const second = await confirmedSale(2);
    await assert.rejects(reserve(first, 'A', 1), { code: 'SALES_LOT_STOCK_UNAVAILABLE' });
    const before = await warehouseAction(controller, 'initialize', 2);
    await assert.rejects(reserve(await confirmedSale(1, remote), 'A', 1, remote), { code: 'SALES_LOT_STOCK_UNAVAILABLE' });
    const generic = await confirmedSale(Number(before.unassignedAvailable) + 1);
    await assert.rejects(mutate(warehouse, generic, 'allocate', {
      allocationId: 'G', items: [{ ...line, quantity: Number(before.unassignedAvailable) + 1, availableQuantity: 999999 }],
    }), { statusCode: 409 });

    const competing = await Promise.allSettled([reserve(first, 'A', 2), reserve(second, 'A', 2)]);
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(competing.find(result => result.status === 'rejected').reason.statusCode, 409);
    const winner = competing.find(result => result.status === 'fulfilled').value;
    const pending = winner.id === first.id ? second : first;
    assert.equal(winner.allocations[0].items[0].lotCode, lot.lotCode);
    const reserved = await lotStock();
    assert.equal(reserved.lotReserved, '2');
    const reservedEvidence = await getProductionLotReversalEvidence(db, warehouse, lot);
    assert.equal(reservedEvidence.lotReserved, '2');
    assert.equal(reservedEvidence.unreservedQuantity, '0');
    assert.ok(reservedEvidence.blockers.includes('RESERVED_QUANTITY'));
    assert.equal(reserved.lotAvailable, '0');
    assert.equal(reserved.unassignedAvailable, before.unassignedAvailable);
    assert.equal((await listStock(db, warehouse, { includeLotStock: true })).find(({ sku }) => sku === lot.sku).lotTracked, undefined);
    await assert.rejects(move(lot.sku, 0, -Number(reserved.reserved)), { code: 'TRACKED_LOT_STOCK_CONFLICT' });
    await assert.rejects(warehouseAction(warehouse, 'issue', 1), { code: 'PRODUCTION_LOT_STOCK_INSUFFICIENT' });
    await assert.rejects(warehouseAction(controller, 'release', 1), { code: 'PRODUCTION_LOT_STOCK_INSUFFICIENT' });

    const shipmentLine = { ...line, allocationId: 'A', quantity: 1, lotCode: 'IGNORADO' };
    const inspector = { ...planner, id: 'inspector', role: 'quality_inspector' };
    const qualityManager = { ...planner, id: 'quality-manager', role: 'quality_manager' };
    const quality = (actor, action, input = {}) => transaction(db, client =>
      actOnProductionLotQuality(client, actor, { ...lot, action, reason, ...input }));
    await assert.rejects(quality(warehouse, 'hold'), { statusCode: 403 });
    await assert.rejects(quality(inspector, 'hold', { inspectionId: randomUUID() }), { code: 'PRODUCTION_LOT_INSPECTION_NOT_FOUND' });
    const inspectionId = randomUUID();
    await db.query(`INSERT INTO erp_quality_inspection (id, company_id, branch_id, production_order_id, sku, produced_quantity,
      inspected_quantity, defective_quantity, inspector_id) VALUES ($1,'co','main',$2,'AA',2,2,1,$3)`, [inspectionId, production.id, inspector.id]);
    await db.query(`INSERT INTO erp_quality_treatment (inspection_id, status) VALUES ($1, 'OPEN')`, [inspectionId]);
    const holds = await Promise.allSettled([quality(inspector, 'hold', { inspectionId }), quality(inspector, 'hold', { inspectionId })]);
    assert.equal(holds.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(holds.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_LOT_ALREADY_HELD');
    const holdId = holds.find(result => result.status === 'fulfilled').value.lot.qualityHold.id;
    assert.equal((await lotStock()).lotReserved, '2');
    assert.equal((await lotStock()).lotAvailable, '0');
    await assert.rejects(mutate(warehouse, winner, 'ship', { shipmentId: 'BLOQUEADA', items: [shipmentLine] }),
      { code: 'PRODUCTION_LOT_QUALITY_HELD' });
    await assert.rejects(warehouseAction(warehouse, 'issue', 1), { code: 'PRODUCTION_LOT_QUALITY_HELD' });
    await assert.rejects(warehouseAction(controller, 'release', 1), { code: 'PRODUCTION_LOT_QUALITY_HELD' });
    await assert.rejects(quality({ ...qualityManager, id: inspector.id }, 'release', { holdId }), { statusCode: 403 });
    await assert.rejects(quality(qualityManager, 'release', { holdId: randomUUID() }), { code: 'PRODUCTION_LOT_HOLD_CHANGED' });
    await assert.rejects(getProductionLotQuality(db, { ...inspector, branchId: 'other' }, lot), { statusCode: 404 });
    const released = await mutate(warehouse, winner, 'release', { releaseId: 'R', reason, items: [shipmentLine] });
    assert.equal(released.releases[0].items[0].lotCode, lot.lotCode);
    assert.equal((await lotStock()).lotAvailable, '0');
    await assert.rejects(reserve(pending, 'A', 1), { code: 'PRODUCTION_LOT_QUALITY_HELD' });
    await assert.rejects(quality(qualityManager, 'release', { holdId }), { code: 'PRODUCTION_LOT_TREATMENT_PENDING' });
    await db.query(`UPDATE erp_quality_treatment SET status = 'RESOLVED', owner_id = 'operator', action_plan = 'Inspecionar unidades',
      assigned_by = 'quality-manager', assigned_at = clock_timestamp(), resolution = 'Unidades inspecionadas',
      resolved_by = 'operator', resolved_at = clock_timestamp() WHERE inspection_id = $1`, [inspectionId]);
    const releaseReview = await quality(qualityManager, 'release', { holdId });
    assert.equal(releaseReview.lot.qualityHold, null);
    assert.equal(releaseReview.lot.lotAvailable, '1');
    assert.equal(releaseReview.holds[0].inspectionId, inspectionId);
    assert.equal(releaseReview.holds[0].releasedBy, qualityManager.id);
    await assert.rejects(db.query('DELETE FROM erp_production_lot_quality_release WHERE hold_id = $1', [holdId]));
    await assert.rejects(db.query('DELETE FROM erp_production_lot_quality_hold WHERE id = $1', [holdId]));
    const retryKey = randomUUID();
    const queued = await reserve(pending, 'A', 1, warehouse, retryKey);
    assert.deepEqual(await reserve(pending, 'A', 1, warehouse, retryKey), queued);
    const cancelled = await mutate({ ...warehouse, role: 'sales_manager' }, queued, 'cancel', { reason });
    assert.equal(cancelled.releases[0].items[0].lotCode, lot.lotCode);
    assert.equal((await lotStock()).lotReserved, '1');

    const shipment = { shipmentId: 'S', items: [shipmentLine] };
    const prepare = (reference, actor = warehouse) => transaction(db, client =>
      createDispatchPacking(client, actor, released.id, { ...shipment, reason, reference }));
    await assert.rejects(prepare('CONF-01', { ...warehouse, branchId: 'other' }), { code: 'DISPATCH_PACKING_SALE_NOT_FOUND' });
    const concurrentPlans = await Promise.allSettled([prepare('CONF-01'), prepare('CONF-02')]);
    assert.equal(concurrentPlans.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(concurrentPlans.find(result => result.status === 'rejected').reason.code, 'DISPATCH_PACKING_DUPLICATE');
    const initialPlan = concurrentPlans.find(result => result.status === 'fulfilled').value;
    assert.equal(initialPlan.items[0].lotCode, lot.lotCode);
    await assert.rejects(matchDispatchPacking(db, warehouse, released.id, { id: 'S', items: [shipmentLine] }), { code: 'DISPATCH_PACKING_MISMATCH' });
    await transaction(db, client => cancelDispatchPacking(client, warehouse, released.id, initialPlan.id, { reason }));
    await assert.rejects(mutate(warehouse, released, 'ship', shipment), { code: 'DISPATCH_PACKING_REVERIFY_REQUIRED' });
    const activePlan = await prepare('CONF-03');
    const packingKey = randomUUID();
    const shipped = await mutate(warehouse, released, 'ship', shipment, packingKey);
    assert.deepEqual(await mutate(warehouse, released, 'ship', shipment, packingKey), shipped);
    assert.equal(shipped.status, 'PARTIALLY_SHIPPED');
    assert.equal(shipped.shipments[0].dispatchPackingId, activePlan.id);
    assert.equal(shipped.shipments[0].items[0].lotCode, lot.lotCode);
    await assert.rejects(transaction(db, client => cancelDispatchPacking(client, warehouse, released.id, activePlan.id, { reason })), { code: 'DISPATCH_PACKING_CLOSED' });
    const packingRegistry = await listDispatchPacking(db, warehouse, released.id);
    assert.deepEqual(packingRegistry.plans.map(plan => plan.status), ['SHIPPED', 'CANCELLED']);
    assert.deepEqual(await exportDispatchPacking(db, warehouse, released.id.toUpperCase()),
      { schemaVersion: 1, saleId: released.id, ...packingRegistry });
    await assert.rejects(exportDispatchPacking(db, { ...warehouse, branchId: 'other' }, released.id),
      { code: 'DISPATCH_PACKING_SALE_NOT_FOUND' });
    await assert.rejects(exportDispatchPacking(db, { ...warehouse, role: 'requester' }, released.id),
      { code: 'DISPATCH_PACKING_ACCESS_DENIED' });
    await assert.rejects(exportDispatchPacking(db, warehouse, 'invalida'), { code: 'INVALID_DISPATCH_PACKING_ID' });
    await db.query(`INSERT INTO erp_dispatch_packing (id, company_id, branch_id, sale_id, shipment_id, reference, items, reason, created_by, created_at)
      SELECT sample.id, packing.company_id, packing.branch_id, packing.sale_id, 'HIST-' || sample.ordinal, 'CONF-HIST-' || sample.ordinal,
        packing.items, packing.reason, packing.created_by, packing.created_at - interval '1 day'
      FROM erp_dispatch_packing packing CROSS JOIN unnest($2::uuid[]) WITH ORDINALITY AS sample(id, ordinal)
      WHERE packing.id = $1`, [activePlan.id, Array.from({ length: 99 }, () => randomUUID())]);
    const truncatedPacking = await exportDispatchPacking(db, warehouse, released.id);
    assert.equal(truncatedPacking.truncated, true);
    assert.equal(truncatedPacking.plans.length, 100);
    assert.deepEqual(truncatedPacking, { schemaVersion: 1, saleId: released.id, ...await listDispatchPacking(db, warehouse, released.id) });
    await assert.rejects(db.query('DELETE FROM erp_dispatch_packing WHERE id = $1', [activePlan.id]), { code: 'P8301' });
    const after = await lotStock();
    assert.equal(after.quantity, '1');
    assert.equal(after.lotReserved, '0');
    assert.equal(after.lotAvailable, '1');
    assert.equal(BigInt(after.onHand), BigInt(before.onHand) - 1n);
    assert.equal(after.reserved, before.reserved);
    assert.equal(after.unassignedAvailable, before.unassignedAvailable);
    assert.deepEqual(after.events.map(event => event.action), ['sale_ship', 'sale_release', 'sale_reserve', 'sale_release', 'sale_reserve', 'initialize']);
    assert.equal(after.events[0].saleOrderId, winner.id);
    assert.equal(after.events[0].saleStockEffectId, shipped.stockEffects.at(-1).id);

    for (const file of ['../platform/003-sales-references.sql', '../accounting/009-chart-of-accounts.sql',
      '../accounting/194-sales-revenue-rules.sql', '../accounting/196-sales-return-accounts.sql',
      '../accounting/197-sales-collection-accounts.sql', '../accounting/198-sales-refund-accounts.sql']) {
      await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await db.query("INSERT INTO erp_accounting_policy (company_id, time_zone) VALUES ('co', 'America/Sao_Paulo')");
    const billedLine = { sku: line.sku, shipmentId: 'S', quantity: 1 };
    const billed = await mutate({ ...warehouse, role: 'billing' }, shipped, 'invoice', { invoiceId: 'I', items: [billedLine] });
    const item = { ...billedLine, positionId: line.positionId };
    const payload = { returnId: 'D', invoiceId: 'I', reason, items: [item] };
    await assert.rejects(mutate(warehouse, billed, 'return', payload), { code: 'SALES_RETURN_LOT_REQUIRED' });
    const tracked = { ...payload, items: [{ ...item, lotCode: ' lote-venda ' }] };
    await assert.rejects(mutate(warehouse, billed, 'return', tracked), { statusCode: 400 });
    const inspected = { ...tracked, lotInspectionReference: 'CONFERENCIA-D' };
    await assert.rejects(mutate(warehouse, billed, 'return', {
      ...inspected, items: [{ ...item, lotCode: 'LOTE-DIFERENTE' }],
    }), { code: 'SALES_RETURN_LOT_QUANTITY' });
    await assert.rejects(mutate(remote, billed, 'return', inspected), { code: 'SALES_ORDER_NOT_FOUND' });
    assert.deepEqual(await lotStock(), after);
    assert.deepEqual((await store.get(warehouse, billed.id)).returns, []);

    const expiring = await reserve(await confirmedSale(1), 'A', 1);
    const { rows: [{ yesterday }] } = await db.query(`SELECT to_char(erp_lot_business_date('co','main') - 1, 'YYYY-MM-DD') AS yesterday`);
    const setExpired = () => transaction(db, client => recordProductionLotExpiry(client, controller, { ...lot, expiresOn: yesterday, reason }));
    const expiry = await Promise.allSettled([setExpired(), setExpired()]);
    assert.equal(expiry.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(expiry.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_LOT_EXPIRY_RECORDED');
    assert.equal((await lotStock()).expired, true);
    assert.equal((await lotStock()).lotAvailable, '0');
    await assert.rejects(mutate(warehouse, expiring, 'ship', { shipmentId: 'VENCIDO', items: [shipmentLine] }), { code: 'PRODUCTION_LOT_EXPIRED' });
    await mutate(warehouse, expiring, 'release', { releaseId: 'VENCIDO', reason, items: [shipmentLine] });
    await assert.rejects(reserve(await confirmedSale(1), 'A', 1), { code: 'PRODUCTION_LOT_EXPIRED' });
    await assert.rejects(warehouseAction(controller, 'release', 1), { code: 'PRODUCTION_LOT_EXPIRED' });

    const returnKey = randomUUID();
    const competingKey = randomUUID();
    const competingReturn = { ...inspected, returnId: 'D-REPETIDA' };
    const returndocs = await Promise.allSettled([
      mutate(warehouse, billed, 'return', inspected, returnKey),
      mutate(warehouse, billed, 'return', competingReturn, competingKey),
    ]);
    assert.equal(returndocs.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(returndocs.find(result => result.status === 'rejected').reason.statusCode, 409);
    const returned = returndocs.find(result => result.status === 'fulfilled').value;
    const returnRecord = returned.returns[0];
    assert.equal(returnRecord.lotInspectionReference, 'CONFERENCIA-D');
    assert.equal(returnRecord.items[0].lotCode, lot.lotCode);
    assert.equal(returned.invoices[0].status, 'RETURNED');
    const restored = await lotStock();
    assert.equal(restored.quantity, before.quantity);
    assert.equal(restored.onHand, before.onHand);
    assert.equal(restored.unassignedAvailable, before.unassignedAvailable);
    assert.equal(restored.events[0].action, 'sale_return');
    assert.equal(restored.events[0].saleStockEffectId, returned.stockEffects.at(-1).id);
    const [retriedPayload, retriedKey] = returnRecord.id === inspected.returnId ? [inspected, returnKey] : [competingReturn, competingKey];
    assert.deepEqual(await mutate(warehouse, billed, 'return', retriedPayload, retriedKey), returned);
    assert.deepEqual(await lotStock(), restored);
    const disposed = await warehouseAction(warehouse, 'issue', 2);
    assert.equal(disposed.quantity, '0');
    assert.equal(disposed.expired, true);
    await assert.rejects(db.query('DELETE FROM erp_production_lot_expiry WHERE report_id = $1', [disposed.reportId]));
  });

  await t.test('transfere lote identificado com recepção parcial, sem liberar saldo genérico no destino', async () => {
    const origin = { ...planner, id: 'warehouse-origin', role: 'warehouse' };
    const receiver = { ...origin, branchId: 'other', id: 'warehouse-destination' };
    const controller = { ...origin, id: 'controller', role: 'controller' };
    const inspector = { ...origin, id: 'inspector', role: 'quality_inspector' };
    const quality = { ...origin, id: 'quality-manager', role: 'quality_manager' };
    const lot = { sku: 'AA', lotCode: 'LOTE-TRANSFERENCIA' };
    const order = await open(2);
    await act(manager, order.id, 'release');
    await move('BB', 10);
    await move('CC', 10);
    await transaction(db, client => actOnProductionOrder(client, operator, order.id, 'complete', { ...lot, reason }));
    const counted = await transaction(db, client => actOnProductionLotStock(client, controller, { ...lot, action: 'initialize', quantity: 2, reason }));
    await transaction(db, client => recordProductionLotExpiry(client, controller, { ...lot, expiresOn: '2099-01-01', reason }));
    const held = await transaction(db, client => actOnProductionLotQuality(client, inspector, { ...lot, action: 'hold', reason }));
    const create = reference => transaction(db, client => createStockTransfer(client, origin, {
      destinationBranchId: receiver.branchId, reference, reason, items: [{ ...lot, lotCode: lot.lotCode.toLowerCase(), quantity: 2 }],
    }));
    const command = (actor, id, action, fields = {}) => transaction(db, client => actOnStockTransfer(client, actor, id, { action, reason, ...fields }));
    const first = await create('TRANSFERENCIA-LOTE-1');
    await assert.rejects(command(origin, first.id, 'dispatch'), { code: 'PRODUCTION_LOT_QUALITY_HELD' });
    await transaction(db, client => actOnProductionLotQuality(client, quality, { ...lot, action: 'release', holdId: held.lot.qualityHold.id, reason }));
    const second = await create('TRANSFERENCIA-LOTE-2');
    const contest = await Promise.allSettled([first, second].map(row => command(origin, row.id, 'dispatch')));
    assert.equal(contest.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(contest.find(result => result.status === 'rejected').reason.code, 'STOCK_TRANSFER_LOT_UNAVAILABLE');
    const transfer = contest.find(result => result.status === 'fulfilled').value;
    const reduced = await getProductionLotStock(db, origin, lot);
    assert.equal(reduced.quantity, '0');
    assert.equal(reduced.events[0].transferId, transfer.id);
    await assert.rejects(command(receiver, transfer.id, 'receive', { items: [{ sku: lot.sku, quantity: 1 }], receiptReference: 'R-INVALIDO' }),
      { code: 'STOCK_TRANSFER_RECEIPT_EXCEEDS_REMAINDER' });
    const partial = await command(receiver, transfer.id, 'receive', { items: [{ ...lot, quantity: 1 }], receiptReference: 'R-1' });
    assert.deepEqual(partial.remainingItems, [{ ...lot, quantity: 1 }]);
    assert.equal(partial.status, 'IN_TRANSIT');
    const { lots: [partialTrace] } = await getTransferredLotTrace(db, receiver, lot);
    assert.equal(partialTrace.reportId, counted.reportId);
    assert.equal(partialTrace.productionOrderId, order.id);
    assert.deepEqual([partialTrace.dispatchedQuantity, partialTrace.inTransitQuantity, partialTrace.receivedQuantity, partialTrace.protectedQuantity],
      ['2', '1', '1', '1']);
    assert.equal(partialTrace.receipts[0].receiptReference, 'R-1');
    assert.equal(partialTrace.receipts[0].transferId, transfer.id);
    assert.equal(partialTrace.expiresOn, '2099-01-01');
    const received = await command(receiver, transfer.id, 'receive');
    assert.equal(received.status, 'RECEIVED');
    assert.deepEqual(received.receivedItems, [{ ...lot, quantity: 2 }]);
    const custody = await listTransferredLotCustody(db, receiver);
    assert.deepEqual(custody.lots,
      [{ ...lot, originBranchId: origin.branchId, reportId: counted.reportId, quantity: '2', expiresOn: '2099-01-01',
        expiredAtDestination: false, qualityHeld: false }]);
    assert.deepEqual(await listTransferredLotCustody(db, receiver, { sku: ` ${lot.sku.toLowerCase()} ` }), custody);
    assert.deepEqual(await listTransferredLotCustody(db, receiver, { sku: 'SKU-SEM-CUSTODIA' }), { lots: [], truncated: false });
    assert.deepEqual(await listTransferredLotCustody(db, origin, { sku: lot.sku }), { lots: [], truncated: false });
    await assert.rejects(listTransferredLotCustody(db, receiver, { sku: '%' }), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_SKU' });
    await assert.rejects(listTransferredLotCustody(db, { ...receiver, role: 'requester' }, { sku: lot.sku }), { code: 'STOCK_TRANSFER_ACCESS_DENIED' });
    assert.deepEqual((await listTransferredLotCustody(db, origin)).lots, []);
    assert.equal((await listStock(db, receiver, { includeLotStock: true })).find(row => row.sku === lot.sku).lotTracked, 2);
    await assert.rejects(transaction(db, client => moveStock(client, receiver, 'fixture', randomUUID(),
      new Map([[lot.sku, { onHand: -1, reserved: 0 }]]))), { code: 'TRACKED_LOT_STOCK_CONFLICT' });
    await assert.rejects(transaction(db, client => createCustodyRelease(client, receiver, {
      reportId: counted.reportId, quantity: '1', evidenceReference: 'SEM-DISPENSA-FUTURA', reason,
    })), { code: 'CUSTODY_RELEASE_RESTRICTED' });
  });

  await t.test('liberação de custódia não altera saldo físico e preserva cada comprovante de origem', async () => {
    const origin = { ...planner, id: 'warehouse-origin', role: 'warehouse' };
    const receiver = { ...origin, branchId: 'other', id: 'warehouse-destination' };
    const controller = { ...origin, id: 'controller-origin', role: 'controller' };
    const reviewer = { ...receiver, id: 'controller-destination', role: 'controller' };
    const inspector = { ...origin, id: 'custody-inspector', role: 'quality_inspector' };
    const quality = { ...origin, id: 'custody-quality', role: 'quality_manager' };
    const lot = { sku: 'AA', lotCode: 'LOTE-CUSTODIA-REVISADA' };
    const order = await open(2);
    await act(manager, order.id, 'release');
    await move('BB', 10);
    await move('CC', 10);
    await transaction(db, client => actOnProductionOrder(client, operator, order.id, 'complete', { ...lot, reason }));
    const counted = await transaction(db, client => actOnProductionLotStock(client, controller, { ...lot, action: 'initialize', quantity: 2, reason }));
    const transfer = await transaction(db, client => createStockTransfer(client, origin, {
      destinationBranchId: receiver.branchId, reference: 'TRANSFERENCIA-REVISAO-CUSTODIA', reason, items: [{ ...lot, quantity: 2 }],
    }));
    await transaction(db, client => actOnStockTransfer(client, origin, transfer.id, { action: 'dispatch', reason }));
    for (const receiptReference of ['CONFERENCIA-1', 'CONFERENCIA-2']) {
      await transaction(db, client => actOnStockTransfer(client, receiver, transfer.id, {
        action: 'receive', reason, receiptReference, items: [{ ...lot, quantity: 1 }],
      }));
    }
    const requestInput = { reportId: counted.reportId, quantity: '2', evidenceReference: 'CONFERENCIA-SEM-VALIDADE', reason };
    const create = actor => transaction(db, client => createCustodyRelease(client, actor, requestInput));
    await assert.rejects(create(origin), { code: 'CUSTODY_LOT_NOT_FOUND' });
    const requests = await Promise.allSettled([create(receiver), create(receiver)]);
    assert.equal(requests.filter(record => record.status === 'fulfilled').length, 1);
    assert.equal(requests.find(record => record.status === 'rejected').reason.code, 'CUSTODY_RELEASE_PENDING');
    const record = requests.find(item => item.status === 'fulfilled').value;
    assert.equal(record.status, 'PENDING');
    const review = actor => transaction(db, client => reviewCustodyRelease(client, actor, record.id, { decision: 'approve', reason }));
    await assert.rejects(review(controller), { code: 'CUSTODY_RELEASE_NOT_FOUND' });
    await assert.rejects(review({ ...receiver, role: 'controller' }), { code: 'CUSTODY_RELEASE_SEGREGATION' });
    const onHand = async () => (await listStock(db, receiver, { includeLotStock: true })).find(row => row.sku === lot.sku);
    const before = await onHand();
    const held = await transaction(db, client => actOnProductionLotQuality(client, inspector, { ...lot, action: 'hold', reason }));
    assert.equal((await listTransferredLotCustody(db, receiver)).lots.find(row => row.reportId === counted.reportId).qualityHeld, true);
    await assert.rejects(review(reviewer), { code: 'CUSTODY_RELEASE_RESTRICTED' });
    await transaction(db, client => actOnProductionLotQuality(client, quality, { ...lot, action: 'release', holdId: held.lot.qualityHold.id, reason }));
    const decisions = await Promise.allSettled([review(reviewer), review(reviewer)]);
    assert.equal(decisions.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(item => item.status === 'rejected').reason.code, 'CUSTODY_RELEASE_ALREADY_REVIEWED');
    assert.deepEqual(await onHand(), { ...before, lotTracked: before.lotTracked - 2 });
    assert.ok(!(await listTransferredLotCustody(db, receiver)).lots.some(row => row.reportId === counted.reportId));
    assert.equal((await listCustodyReleases(db, receiver)).releases[0].status, 'APPROVED');
    assert.deepEqual((await listCustodyReleases(db, origin, { status: 'APPROVED' })).releases, []);
    await assert.rejects(listCustodyReleases(db, receiver, { status: '' }), { code: 'INVALID_CUSTODY_RELEASE_STATUS' });
    assert.deepEqual(await exportCustodyReleases(db, origin, { status: 'APPROVED' }),
      { schemaVersion: 1, filters: { status: 'APPROVED' }, releases: [], truncated: false });
    await assert.rejects(exportCustodyReleases(db, { ...receiver, role: 'requester' }), { code: 'CUSTODY_RELEASE_ACCESS_DENIED' });
    await assert.rejects(exportCustodyReleases(db, receiver, { status: '' }), { code: 'INVALID_CUSTODY_RELEASE_STATUS' });
    const discardReleaseQueue = new Error('Descartar liberações sintéticas');
    await assert.rejects(transaction(db, async client => {
      const laterReleaseIds = Array.from({ length: 101 }, () => randomUUID());
      await client.query(`INSERT INTO erp_transferred_lot_release
        (id, company_id, branch_id, report_id, quantity, evidence_reference, reason, created_by, purpose, created_at)
        SELECT id, $1, $2, $3, 1, 'FILA-LIBERACAO-TESTE', $4, $5, 'RELEASE', clock_timestamp() + interval '1 day'
        FROM unnest($6::uuid[]) AS later(id)`,
      [receiver.companyId, receiver.branchId, counted.reportId, reason, receiver.id, laterReleaseIds]);
      const unfiltered = await listCustodyReleases(client, reviewer);
      assert.equal(unfiltered.truncated, true);
      assert.ok(!unfiltered.releases.some(row => row.id === record.id));
      assert.deepEqual(await exportCustodyReleases(client, reviewer), { schemaVersion: 1, filters: { status: null }, ...unfiltered });
      const approved = await listCustodyReleases(client, reviewer, { status: 'APPROVED' });
      assert.ok(approved.releases.some(row => row.id === record.id));
      assert.ok(approved.releases.every(row => row.status === 'APPROVED'));
      assert.deepEqual(await exportCustodyReleases(client, reviewer, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approved });
      assert.deepEqual(await listCustodyReleases(client, reviewer, { status: 'REJECTED' }), { releases: [], truncated: false });
      throw discardReleaseQueue;
    }), discardReleaseQueue);
    const lookup = await getTransferredLotTrace(db, receiver, { sku: 'aa', lotCode: lot.lotCode.toLowerCase() });
    assert.equal(lookup.lots.length, 1);
    const [trace] = lookup.lots;
    assert.equal(trace.originBranchId, origin.branchId);
    assert.deepEqual([trace.receivedQuantity, trace.releasedQuantity, trace.protectedQuantity], ['2', '2', '0']);
    assert.deepEqual(trace.receipts.map(row => row.receiptReference).sort(), ['CONFERENCIA-1', 'CONFERENCIA-2']);
    assert.deepEqual(trace.receipts.map(row => row.protectedQuantity), ['0', '0']);
    assert.deepEqual(trace.releases.map(row => [row.id, row.status, row.reviewedBy]), [[record.id, 'APPROVED', reviewer.id]]);
    const traceExport = await exportTransferredLotTrace(db, receiver, { sku: ' aa ', lotCode: lot.lotCode.toLowerCase() });
    assert.deepEqual(JSON.parse(JSON.stringify(traceExport)), JSON.parse(JSON.stringify({ schemaVersion: 1, ...lookup })));
    const traceSelection = { sku: lookup.sku, lotCode: lookup.lotCode, originBranchId: ` ${origin.branchId} `, reportId: trace.reportId.toUpperCase() };
    const scopedTrace = await getTransferredLotTrace(db, receiver, traceSelection);
    assert.deepEqual(scopedTrace, { ...lookup, filters: { originBranchId: origin.branchId, reportId: trace.reportId } });
    assert.deepEqual(await exportTransferredLotTrace(db, receiver, traceSelection), { schemaVersion: 1, ...scopedTrace });
    assert.deepEqual((await getTransferredLotTrace(db, receiver, { ...traceSelection, originBranchId: receiver.branchId })).lots, []);
    assert.deepEqual((await getTransferredLotTrace(db, receiver, { ...traceSelection, reportId: randomUUID() })).lots, []);
    assert.deepEqual((await getTransferredLotTrace(db, origin, traceSelection)).lots, []);
    await assert.rejects(getTransferredLotTrace(db, receiver, { ...traceSelection, reportId: `${trace.reportId}\n` }), { code: 'INVALID_CUSTODY_TRACE_REPORT' });
    await assert.rejects(getTransferredLotTrace(db, receiver, { ...traceSelection, originBranchId: 'inválida\0' }), { code: 'INVALID_CUSTODY_TRACE_ORIGIN' });
    assert.deepEqual(await exportTransferredLotTrace(db, origin, lot), { schemaVersion: 1, sku: lot.sku,
      lotCode: lot.lotCode, lots: [], truncated: false });
    assert.deepEqual((await exportTransferredLotTrace(db, { ...receiver, companyId: 'external' }, lot)).lots, []);
    await assert.rejects(exportTransferredLotTrace(db, inspector, lot), { code: 'CUSTODY_TRACE_ACCESS_DENIED' });
    await assert.rejects(exportTransferredLotTrace(db, receiver, { sku: 'AA' }), { code: 'INVALID_CUSTODY_TRACE_FILTER' });
    assert.deepEqual((await getTransferredLotTrace(db, origin, lot)).lots, []);
    assert.deepEqual((await getTransferredLotTrace(db, { ...receiver, companyId: 'external' }, lot)).lots, []);
    await assert.rejects(getTransferredLotTrace(db, inspector, lot), { code: 'CUSTODY_TRACE_ACCESS_DENIED' });
    await assert.rejects(getTransferredLotTrace(db, receiver, { sku: 'AA' }), { code: 'INVALID_CUSTODY_TRACE_FILTER' });
    const traces = await db.query('SELECT quantity::text FROM erp_transferred_lot_release_allocation WHERE release_id = $1', [record.id]);
    assert.deepEqual(traces.rows, [{ quantity: '1' }, { quantity: '1' }]);
    await assert.rejects(db.query('DELETE FROM erp_transferred_lot_release WHERE id = $1', [record.id]));
  });

  await t.test('baixa identificada reduz custódia e físico uma vez e revalida qualidade e validade', async () => {
    const origin = { ...planner, id: 'issue-origin', role: 'warehouse' };
    const receiver = { ...origin, branchId: 'other', id: 'issue-receiver' };
    const controller = { ...origin, id: 'issue-origin-controller', role: 'controller' };
    const reviewer = { ...receiver, id: 'issue-reviewer', role: 'controller' };
    const inspector = { ...origin, id: 'issue-inspector', role: 'quality_inspector' };
    const quality = { ...origin, id: 'issue-quality', role: 'quality_manager' };
    const lot = { sku: 'AA', lotCode: 'LOTE-BAIXA-IDENTIFICADA' };
    const order = await open(2);
    await act(manager, order.id, 'release');
    await move('BB', 10);
    await move('CC', 10);
    await transaction(db, client => actOnProductionOrder(client, operator, order.id, 'complete', { ...lot, reason }));
    const counted = await transaction(db, client => actOnProductionLotStock(client, controller, { ...lot, action: 'initialize', quantity: 2, reason }));
    const items = [{ ...lot, quantity: 2 }];
    const transfer = await transaction(db, client => createStockTransfer(client, origin, {
      destinationBranchId: receiver.branchId, reference: 'TRANSFERENCIA-BAIXA-CUSTODIA', reason, items,
    }));
    await transaction(db, client => actOnStockTransfer(client, origin, transfer.id, { action: 'dispatch', reason }));
    for (const receiptReference of ['REC-BAIXA-1', 'REC-BAIXA-2']) {
      await transaction(db, client => actOnStockTransfer(client, receiver, transfer.id, { action: 'receive', reason,
        receiptReference, items: [{ ...lot, quantity: 1 }] }));
    }

    const input = { reportId: counted.reportId, quantity: '2', evidenceReference: 'CONFERIDA-BAIXA', reason };
    const create = (actor, quantity = '2') => transaction(db, client => createCustodyIssue(client, actor, { ...input, quantity }));
    const review = (id, actor = reviewer) => transaction(db, client => reviewCustodyIssue(client, actor, id, { decision: 'approve', reason }));
    const position = async () => (await listStock(db, receiver, { includeLotStock: true })).find(row => row.sku === lot.sku);
    const before = await position();
    await assert.rejects(create(origin), { code: 'CUSTODY_LOT_NOT_FOUND' });
    const issue = await create(receiver, '1');
    assert.deepEqual(await position(), before);
    await assert.rejects(transaction(db, client => createCustodyRelease(client, receiver, input)), { code: 'CUSTODY_RELEASE_PENDING' });
    await assert.rejects(transaction(db, client => reviewCustodyRelease(client, reviewer, issue.id, { decision: 'approve', reason })),
      { code: 'CUSTODY_RELEASE_NOT_FOUND' });
    await assert.rejects(review(issue.id, { ...reviewer, id: receiver.id }), { code: 'CUSTODY_RELEASE_SEGREGATION' });
    const held = await transaction(db, client => actOnProductionLotQuality(client, inspector, { ...lot, action: 'hold', reason }));
    await assert.rejects(review(issue.id), { code: 'CUSTODY_ISSUE_RESTRICTED' });
    await transaction(db, client => actOnProductionLotQuality(client, quality, { ...lot, action: 'release', holdId: held.lot.qualityHold.id, reason }));
    const decisions = await Promise.allSettled([review(issue.id), review(issue.id)]);
    assert.equal(decisions.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(decisions.find(item => item.status === 'rejected').reason.code, 'CUSTODY_RELEASE_ALREADY_REVIEWED');
    assert.deepEqual(await position(), { ...before, onHand: before.onHand - 1, lotTracked: before.lotTracked - 1 });
    await assert.rejects(create(receiver), { code: 'CUSTODY_RELEASE_INSUFFICIENT' });
    const remaining = await create(receiver, '1');
    const { rows: [{ yesterday }] } = await db.query(`SELECT to_char(erp_lot_business_date('co','other') - 1, 'YYYY-MM-DD') AS yesterday`);
    await transaction(db, client => recordProductionLotExpiry(client, controller, { ...lot, expiresOn: yesterday, reason }));
    await assert.rejects(review(remaining.id), { code: 'CUSTODY_ISSUE_RESTRICTED' });
    assert.equal((await listTransferredLotCustody(db, receiver)).lots.find(row => row.reportId === counted.reportId).expiredAtDestination, true);
    assert.equal((await listCustodyIssues(db, receiver)).issues.find(row => row.id === remaining.id).status, 'PENDING');
    assert.ok((await listCustodyIssues(db, receiver, { status: 'PENDING' })).issues.some(row => row.id === remaining.id));
    assert.ok(!(await listCustodyIssues(db, receiver, { status: 'REJECTED' })).issues.some(row => row.id === issue.id));
    assert.ok(!(await listCustodyIssues(db, origin, { status: 'APPROVED' })).issues.some(row => row.id === issue.id));
    await assert.rejects(listCustodyIssues(db, receiver, { status: '' }), { code: 'INVALID_CUSTODY_ISSUE_STATUS' });
    assert.ok(!(await listCustodyReleases(db, receiver)).releases.some(row => row.id === issue.id));
    const { lots: [trace] } = await getTransferredLotTrace(db, receiver, lot);
    assert.deepEqual([trace.receivedQuantity, trace.releasedQuantity, trace.issuedQuantity, trace.protectedQuantity], ['2', '0', '1', '1']);
    assert.equal(trace.issues.find(row => row.id === issue.id).status, 'APPROVED');
    const { rows: movements } = await db.query(`SELECT on_hand_delta::text AS delta FROM erp_stock_movement
      WHERE company_id = $1 AND branch_id = $2 AND source_type = 'custody_lot_issue' AND source_id = $3`,
    [receiver.companyId, receiver.branchId, issue.id]);
    assert.deepEqual(movements, [{ delta: '-1' }]);

    const returnInput = { issueId: issue.id, evidenceReference: 'RETORNO-CONFERIDO', reason };
    const requestReturn = (actor = receiver, payload = returnInput) => transaction(db, client => createCustodyIssueReversal(client, actor, payload));
    const decideReturn = (id, decision, actor = reviewer) => transaction(db, client => reviewCustodyIssueReversal(client, actor, id, { decision, reason }));
    await assert.rejects(requestReturn(origin), { code: 'CUSTODY_ISSUE_NOT_FOUND' });
    await assert.rejects(requestReturn(receiver, { ...returnInput, issueId: remaining.id }), { code: 'CUSTODY_ISSUE_NOT_FOUND' });
    assert.ok((await listCustodyIssueReversals(db, receiver, { status: 'APPROVED' })).eligibleIssues.some(row => row.issueId === issue.id));
    const rejected = await requestReturn();
    const pendingDossier = await exportCustodyIssueReversalDossier(db, receiver, rejected.id);
    assert.equal(pendingDossier.reversal.status, 'PENDING');
    assert.deepEqual(pendingDossier.movements.map(row => [row.type, row.onHandDelta]), [['custody_lot_issue', '-1']]);
    await assert.rejects(decideReturn(rejected.id, 'approve', { ...reviewer, id: receiver.id }), { code: 'CUSTODY_ISSUE_REVERSAL_SEGREGATION' });
    await decideReturn(rejected.id, 'reject');
    assert.equal((await position()).onHand, before.onHand - 1);

    const submissions = await Promise.allSettled([requestReturn(), requestReturn()]);
    const approvedCandidate = submissions.find(row => row.status === 'fulfilled').value;
    assert.equal(submissions.find(row => row.status === 'rejected').reason.code, 'CUSTODY_ISSUE_REVERSAL_CONFLICT');
    const approvals = await Promise.allSettled([decideReturn(approvedCandidate.id, 'approve'), decideReturn(approvedCandidate.id, 'approve')]);
    assert.equal(approvals.find(row => row.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(approvals.find(row => row.status === 'rejected').reason.code, 'CUSTODY_ISSUE_REVERSAL_ALREADY_REVIEWED');
    await assert.rejects(requestReturn(), { code: 'CUSTODY_ISSUE_REVERSAL_CONFLICT' });
    assert.deepEqual(await position(), before);
    const { lots: [returnedTrace] } = await getTransferredLotTrace(db, receiver, lot);
    assert.deepEqual([returnedTrace.receivedQuantity, returnedTrace.releasedQuantity, returnedTrace.issuedQuantity,
      returnedTrace.reversedQuantity, returnedTrace.protectedQuantity], ['2', '0', '0', '1', '2']);
    assert.deepEqual(returnedTrace.receipts.map(row => [row.receiptReference, row.protectedQuantity]).sort(),
      [['REC-BAIXA-1', '1'], ['REC-BAIXA-2', '1']]);
    assert.equal(returnedTrace.reversals.find(row => row.id === approvedCandidate.id).issueId, issue.id);
    assert.ok(!(await listCustodyIssueReversals(db, receiver)).eligibleIssues.some(row => row.issueId === issue.id));
    await assert.rejects(db.query('DELETE FROM erp_custody_issue_reversal WHERE id = $1', [approvedCandidate.id]), { code: 'P0001' });
    const { rows: restoration } = await db.query(`SELECT on_hand_delta::text AS delta FROM erp_stock_movement
      WHERE source_type = 'custody_lot_issue_reversal' AND source_id = $1`, [approvedCandidate.id]);
    assert.deepEqual(restoration, [{ delta: '1' }]);
    const dossier = await exportCustodyIssueReversalDossier(db, reviewer, approvedCandidate.id.toUpperCase());
    assert.equal(dossier.issue.id, issue.id);
    assert.equal(dossier.issue.reviewedBy, reviewer.id);
    assert.equal(dossier.reversal.status, 'APPROVED');
    assert.deepEqual(dossier.allocations.map(row => [row.receiptReference, row.quantity]), [['REC-BAIXA-1', '1']]);
    assert.deepEqual(dossier.movements.map(row => [row.sourceId, row.onHandDelta, row.reservedDelta]),
      [[issue.id, '-1', '0'], [approvedCandidate.id, '1', '0']]);
    assert.equal(dossier.truncated, false);
    await assert.rejects(exportCustodyIssueReversalDossier(db, origin, approvedCandidate.id), { code: 'CUSTODY_ISSUE_REVERSAL_NOT_FOUND' });
    const discardQueue = new Error('Descartar a fila sintética de solicitações');
    await assert.rejects(transaction(db, async client => {
      await client.query(`INSERT INTO erp_custody_issue_reversal
        (id, company_id, branch_id, issue_id, evidence_reference, reason, created_by, created_at)
        SELECT id, $1, $2, $3, 'FILA-SINTETICA', $4, $5, clock_timestamp() + interval '1 hour'
        FROM unnest($6::uuid[]) AS id`,
      [receiver.companyId, receiver.branchId, issue.id, reason, receiver.id, Array.from({ length: 101 }, () => randomUUID())]);
      const general = await listCustodyIssueReversals(client, receiver);
      assert.equal(general.truncated, true);
      assert.ok(general.reversals.every(row => row.status === 'PENDING'));
      assert.equal((await exportCustodyIssueReversalDossier(client, receiver, approvedCandidate.id)).reversal.status, 'APPROVED');
      const list = status => listCustodyIssueReversals(client, receiver, { status });
      const approved = await list('APPROVED');
      assert.deepEqual(approved.reversals.map(row => row.id), [approvedCandidate.id]);
      assert.deepEqual((await list('REJECTED')).reversals.map(row => row.id), [rejected.id]);
      assert.deepEqual(approved.eligibleIssues, general.eligibleIssues);
      assert.deepEqual(await exportCustodyIssueReversals(client, receiver, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approved });
      assert.deepEqual(await exportCustodyIssueReversals(client, receiver),
        { schemaVersion: 1, filters: { status: null }, ...general });
      assert.deepEqual((await exportCustodyIssueReversals(client, { ...receiver, branchId: 'outside' })).reversals, []);
      await assert.rejects(exportCustodyIssueReversals(client, { ...receiver, role: 'requester' }),
        { code: 'CUSTODY_ISSUE_REVERSAL_ACCESS_DENIED' });
      assert.deepEqual((await listCustodyIssueReversals(client, { ...receiver, branchId: 'outside' }, { status: 'APPROVED' })).reversals, []);
      await assert.rejects(list(''), { code: 'INVALID_CUSTODY_ISSUE_REVERSAL_STATUS' });
      throw discardQueue;
    }), error => error === discardQueue);
    const reconcile = (actor = reviewer, options = { sku: lot.sku }) => listCustodyReconciliation(db, actor, options);
    const [balancedCustody] = (await reconcile()).rows;
    assert.deepEqual([balancedCustody.sku, balancedCustody.issuedQuantity, balancedCustody.reversedQuantity, balancedCustody.issues],
      [lot.sku, '0', '1', []]);
    assert.deepEqual((await reconcile({ ...reviewer, branchId: 'outside' })).rows, []);
    assert.deepEqual((await reconcile(reviewer, { sku: lot.sku, status: 'MATCHED' })).rows, [balancedCustody]);
    assert.deepEqual((await reconcile(reviewer, { sku: lot.sku, status: 'DIVERGENT' })).rows, []);
    await assert.rejects(reconcile({ ...reviewer, role: 'sales' }), { statusCode: 403 });
    await assert.rejects(reconcile(reviewer, { limit: 0 }), { statusCode: 400 });
    const filters = { sku: ` ${lot.sku.toLowerCase()} `, limit: '1' };
    const exportReport = await exportCustodyReconciliation(db, reviewer, filters);
    assert.deepEqual(JSON.parse(JSON.stringify(exportReport)), {
      schemaVersion: 1, ...await reconcile(reviewer, filters), filters: { sku: lot.sku, limit: 1 },
    });
    assert.deepEqual(await exportCustodyReconciliation(db, { ...reviewer, branchId: 'outside' }), {
      schemaVersion: 1, rows: [], truncated: false, filters: { sku: null, limit: 50 },
    });
    await assert.rejects(exportCustodyReconciliation(db, { ...reviewer, role: 'sales' }), { statusCode: 403 });
    await assert.rejects(exportCustodyReconciliation(db, reviewer, { limit: 0 }), { statusCode: 400 });
    await assert.rejects(exportCustodyReconciliation(db, reviewer, { issue: 'UNKNOWN' }), { code: 'INVALID_CUSTODY_RECONCILIATION_ISSUE_FILTER' });

    const rollback = new Error('Descartar divergências sintéticas');
    await assert.rejects(transaction(db, async client => {
      const extraMovement = randomUUID();
      await client.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
        VALUES ($1,$2,$3,'custody_lot_issue_reversal',$4,1,0)`, [receiver.companyId, receiver.branchId, lot.sku, extraMovement]);
      const { rows: [extraReceipt] } = await client.query(`INSERT INTO erp_stock_transfer_receipt (transfer_id, reference, items, reason, actor_id)
        VALUES ($1,'DIVERGENCIA-TESTE',$2,$3,$4) RETURNING id`,
      [transfer.id, JSON.stringify([{ ...lot, quantity: 1 }]), reason, receiver.id]);
      const [{ issues }] = (await listCustodyReconciliation(client, reviewer, { sku: lot.sku })).rows;
      assert.deepEqual(issues, ['RECEIPT_MISMATCH', 'MOVEMENT_MISMATCH']);
      const divergentExport = await exportCustodyReconciliation(client, reviewer, { sku: lot.sku });
      assert.deepEqual(divergentExport.rows[0].issues, issues);
      const discrepancy = { sku: lot.sku, status: 'DIVERGENT', issue: 'MOVEMENT_MISMATCH' };
      assert.deepEqual(await exportCustodyReconciliation(client, reviewer, discrepancy), {
        ...divergentExport, filters: { ...discrepancy, limit: 50 },
      });
      assert.deepEqual((await listCustodyReconciliation(client, reviewer, { ...discrepancy, issue: 'RECEIPT_OVERDRAWN' })).rows, []);
      const details = await listCustodyReconciliation(client, reviewer, { sku: lot.sku, details: '1' });
      assert.deepEqual(details.evidence, {
        receipts: { entries: [{ receiptId: extraReceipt.id, lotCode: lot.lotCode, expectedQuantity: '1',
          recordedQuantity: null, availableQuantity: null, quantityMismatch: true }], truncated: false },
        allocations: { entries: [], truncated: false },
        movements: { entries: [{ sourceId: extraMovement, sourceType: 'custody_lot_issue_reversal',
          expectedDelta: null, recordedDelta: '1', entryCount: '1', stockOnly: true }], truncated: false },
      });
      assert.deepEqual(await exportCustodyReconciliation(client, reviewer, { sku: lot.sku, details: '1' }),
        { schemaVersion: 1, ...details, filters: { sku: lot.sku, limit: 50, details: '1' } });
      assert.deepEqual(await listCustodyReconciliation(client, { ...reviewer, branchId: 'outside' }, { sku: lot.sku, details: '1' }),
        { rows: [], truncated: false });
      const laterIssueIds = Array.from({ length: 101 }, () => randomUUID());
      await client.query(`INSERT INTO erp_transferred_lot_release
        (id, company_id, branch_id, report_id, quantity, evidence_reference, reason, created_by, purpose, created_at)
        SELECT id, $1, $2, $3, 1, 'FILA-SINTETICA', $4, $5, 'ISSUE', clock_timestamp() + interval '1 day'
        FROM unnest($6::uuid[]) AS later(id)`,
      [receiver.companyId, receiver.branchId, counted.reportId, reason, receiver.id, laterIssueIds]);
      const unfiltered = await listCustodyIssues(client, reviewer);
      assert.equal(unfiltered.truncated, true);
      assert.ok(!unfiltered.issues.some(row => row.id === issue.id));
      const approvedIssues = await listCustodyIssues(client, reviewer, { status: 'APPROVED' });
      assert.ok(approvedIssues.issues.some(row => row.id === issue.id));
      assert.ok(approvedIssues.issues.every(row => row.status === 'APPROVED'));
      assert.deepEqual(await exportCustodyIssues(client, reviewer, { status: 'APPROVED' }),
        { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedIssues });
      assert.deepEqual(await exportCustodyIssues(client, reviewer),
        { schemaVersion: 1, filters: { status: null }, ...unfiltered });
      assert.ok(!(await exportCustodyIssues(client, origin, { status: 'APPROVED' })).issues.some(row => row.id === issue.id));
      await assert.rejects(exportCustodyIssues(client, reviewer, { status: '' }), { code: 'INVALID_CUSTODY_ISSUE_STATUS' });
      throw rollback;
    }), rollback);
  });

  await t.test('consome lotes de insumos sem duplicar a baixa e preserva a ligação nos dois sentidos', async () => {
    const controller = { ...planner, role: 'controller' };
    const inspector = { ...planner, id: 'trace-inspector', role: 'quality_inspector' };
    const quality = { ...planner, id: 'trace-manager', role: 'quality_manager' };
    const source = { sku: 'AA', lotCode: 'ORIGEM-INSUMO' };
    const { id: sourceOrderId } = await open(3);
    await act(manager, sourceOrderId, 'release');
    await move('BB', 30);
    await move('CC', 30);
    await transaction(db, client => actOnProductionOrder(client, operator, sourceOrderId, 'complete', { reason, lotCode: source.lotCode }));
    const counted = await transaction(db, client => actOnProductionLotStock(client, controller, { ...source, action: 'initialize', quantity: 3, reason }));
    await transaction(db, async client => {
      const draft = await createBillOfMaterials(client, planner, { sku: 'LEG', components: [{ sku: 'AA', quantity: 2 }] });
      await actOnBillOfMaterials(client, manager, draft.id, 'activate', { reason });
    });
    const openFinal = async () => {
      const order = await transaction(db, client => createProductionOrder(client, planner, { sku: 'LEG', quantity: 1 }));
      await act(manager, order.id, 'release');
      return order;
    };
    const first = await openFinal();
    const second = await openFinal();
    const finish = (order, lotCode, quantity) => transaction(db, client => actOnProductionOrder(client, operator, order.id, 'complete', {
      reason, lotCode, inputLots: [{ ...source, lotCode: source.lotCode.toLowerCase(), quantity }],
    }));
    await assert.rejects(finish(first, undefined, 1), { code: 'INVALID_PRODUCTION_INPUT_LOTS' });
    await assert.rejects(finish(first, 'DESTINO-1', 3), { code: 'PRODUCTION_INPUT_LOT_QUANTITY' });
    const held = await transaction(db, client => actOnProductionLotQuality(client, inspector, { ...source, action: 'hold', reason }));
    await assert.rejects(finish(first, 'DESTINO-1', 2), { code: 'PRODUCTION_INPUT_LOT_UNAVAILABLE' });
    await transaction(db, client => actOnProductionLotQuality(client, quality, { ...source, action: 'release', holdId: held.lot.qualityHold.id, reason }));
    const results = await Promise.allSettled([finish(first, 'DESTINO-1', 2), finish(second, 'DESTINO-2', 2)]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(results.find(item => item.status === 'rejected').reason.code, 'PRODUCTION_INPUT_LOT_UNAVAILABLE');
    const { lotCode } = results.find(item => item.status === 'fulfilled').value.reports[0];
    const destination = await findProductionLot(db, planner, { sku: 'LEG', lotCode });
    assert.deepEqual(destination.inputLots, [{ ...source, quantity: 2, reportId: counted.reportId }]);
    const lotTraceOptions = { currency: 'BRL', includeLotTrace: true };
    const identified = await previewProductionInputCost(db, planner, destination.orderId, lotTraceOptions);
    assert.deepEqual(identified.lotTrace, [{ sku: 'AA', physicalIssued: '2', physicalReturned: '0',
      lotIssued: '2', lotReturned: '0', untrackedIssued: '0', untrackedReturned: '0', status: 'MATCHED' }]);
    const generic = await previewProductionInputCost(db, planner, sourceOrderId, lotTraceOptions);
    assert.ok(generic.lotTrace.length > 0);
    assert.ok(generic.lotTrace.every(row => row.lotIssued === '0' && row.untrackedIssued === row.physicalIssued));
    await assert.rejects(previewProductionInputCost(db, { ...planner, branchId: 'horizonte-mg' }, destination.orderId, lotTraceOptions),
      { code: 'PRODUCTION_ORDER_NOT_FOUND' });
    assert.deepEqual((await exportProductionReportDossier(db, planner, destination.orderId, destination.reportId)).inputLots, destination.inputLots);
    assert.deepEqual((await exportProductionLotDossier(db, planner, { sku: 'LEG', lotCode })).lot.inputLots, destination.inputLots);
    assert.deepEqual(destination.components, [{ sku: 'AA', quantity: 2 }]);
    const afterProduction = await getProductionLotStock(db, controller, source);
    assert.equal(afterProduction.quantity, '1');
    const consumedEvidence = await getProductionLotReversalEvidence(db, controller, source);
    assert.deepEqual(consumedEvidence.productionConsumption, { quantity: '2', reportCount: '1' });
    assert.ok(consumedEvidence.blockers.includes('PRODUCTION_CONSUMPTION_RECORDED'));
    assert.equal(afterProduction.onHand, String(Number(counted.onHand) - 2));
    const event = afterProduction.events.find(item => item.action === 'production_consume');
    assert.equal(event.productionOutputReportId, destination.reportId);
    assert.equal(event.quantity, '2');
    assert.deepEqual((await findProductionLot(db, planner, source)).usedIn,
      [{ sku: 'LEG', lotCode, quantity: 2, reportId: destination.reportId }]);
    const dossier = await transaction(db, client => exportProductionLotDossier(client, controller, source), { consistentSnapshot: true });
    assert.deepEqual(dossier.lot.usedIn, [{ sku: 'LEG', lotCode, quantity: 2, reportId: destination.reportId }]);
    assert.deepEqual(dossier.stock, afterProduction);
    await assert.rejects(db.query('DELETE FROM erp_production_input_lot WHERE output_report_id = $1', [destination.reportId]));

    const store = createSalesStore(db);
    const sale = (role, id, action, payload) => store.mutate({ actor: { ...planner, id: role, role }, id, action, payload, key: randomUUID() });
    const demand = await sale('sales', undefined, 'create', { customer: 'Ville', items: [{ sku: 'AA', quantity: 1, unitPriceMinor: 1 }] });
    await sale('sales_manager', demand.id, 'confirm', {});
    const competingOrder = await openFinal();
    const competing = await Promise.allSettled([
      sale('warehouse', demand.id, 'allocate', { allocationId: 'RES-INSUMO', items: [{ ...source, positionId: 'principal', quantity: 1 }] }),
      finish(competingOrder, 'DESTINO-FINAL', 1),
    ]);
    assert.equal(competing.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(competing.find(item => item.status === 'rejected').reason.statusCode, 409);
    assert.equal((await getProductionLotStock(db, controller, source)).lotAvailable, '0');

    const finishedLot = { sku: 'LEG', lotCode };
    await transaction(db, client => actOnProductionLotStock(client, controller, {
      ...finishedLot, action: 'initialize', quantity: 1, reason,
    }));
    const reverseSource = () => transaction(db, client => actOnProductionOrder(client, manager, sourceOrderId, 'reverse-output', {
      reportId: counted.reportId, reason,
    }));
    await assert.rejects(reverseSource(), { code: 'PRODUCTION_OUTPUT_LOT_NOT_REVERSIBLE' });
    const reverseFinished = () => transaction(db, client => actOnProductionOrder(client, manager, destination.orderId, 'reverse-output', {
      reportId: destination.reportId, reason,
    }));
    const attempts = await Promise.allSettled([reverseFinished(), reverseFinished()]);
    const reversed = attempts.find(item => item.status === 'fulfilled').value;
    assert.equal(reversed.status, 'RELEASED');
    assert.equal(reversed.remainingQuantity, 1);
    assert.equal(attempts.find(item => item.status === 'rejected').reason.code, 'PRODUCTION_OUTPUT_ALREADY_REVERSED');
    const sourceAfterReversal = await getProductionLotStock(db, controller, source);
    assert.equal(sourceAfterReversal.lotAvailable, '2');
    assert.equal((await getProductionLotStock(db, controller, finishedLot)).quantity, '0');
    const returned = sourceAfterReversal.events.filter(item => item.action === 'production_input_return');
    assert.equal(returned.length, 1);
    assert.equal(returned[0].id, reversed.reports[0].reversal.id);
    assert.equal(returned[0].productionOutputReportId, destination.reportId);
    assert.equal(returned[0].quantity, '2');
    assert.equal(returned[0].actorId, manager.id);
    const reversedPreview = await previewProductionInputCost(db, planner, destination.orderId, lotTraceOptions);
    assert.deepEqual(reversedPreview.lotTrace, [{ ...identified.lotTrace[0], physicalReturned: '2', lotReturned: '2' }]);
    assert.deepEqual(reversedPreview.inputs, []);
    assert.deepEqual(await exportProductionInputCostPreview(db, planner, destination.orderId, lotTraceOptions), {
      schemaVersion: 1, assumptions: { ...lotTraceOptions, unitCosts: [] }, preview: reversedPreview,
    });
    const rollbackTrace = new Error('Desfazer divergência sintética dos movimentos');
    await assert.rejects(transaction(db, async client => {
      const { rowCount } = await client.query(`UPDATE erp_stock_movement SET on_hand_delta = sign(on_hand_delta)
        WHERE company_id = $1 AND branch_id = $2 AND sku = 'AA' AND source_id IN ($3, $4)`,
      [planner.companyId, planner.branchId, destination.reportId, reversed.reports[0].reversal.id]);
      assert.equal(rowCount, 2);
      const mismatch = await previewProductionInputCost(client, planner, destination.orderId, lotTraceOptions);
      assert.deepEqual(mismatch.lotTrace, [{ ...reversedPreview.lotTrace[0], physicalIssued: '1', physicalReturned: '1',
        untrackedIssued: '-1', untrackedReturned: '-1', status: 'DIVERGENT' }]);
      throw rollbackTrace;
    }), rollbackTrace);
    const returnEvidence = await getProductionLotReversalEvidence(db, controller, source);
    assert.ok(returnEvidence.movements.some(row => row.action === 'production_input_return' && row.quantity === '2' && row.count === '1'));
    assert.deepEqual((await exportProductionReportDossier(db, planner, destination.orderId, destination.reportId)).inputLots, destination.inputLots);
  });

  await t.test('rendimento por data de evento separa o apontamento original do estorno posterior', async () => {
    const order = await open(4);
    const output = randomUUID();
    const loss = randomUUID();
    await db.query(`INSERT INTO erp_production_report
      (id, company_id, order_id, reference, quantity, reported_by, reported_at, reason, kind)
      VALUES ($1, $3, $4, 'PRODUCAO-EVENTO', 2, 'operator', '2026-12-31T23:59:59Z', 'Ensaio', 'OUTPUT'),
             ($2, $3, $4, 'PERDA-EVENTO', 1, 'operator', '2026-12-31T23:59:59Z', 'Ensaio', 'LOSS')`,
    [output, loss, planner.companyId, order.id]);
    await db.query(`INSERT INTO erp_production_output_reversal (id, report_id, reversed_by, reversed_at, reason)
      VALUES ($1, $2, 'manager', '2027-01-01T00:00:00Z', 'Ensaio')`, [randomUUID(), output]);
    await db.query(`INSERT INTO erp_production_loss_reversal (id, report_id, reversed_by, reversed_at, reason)
      VALUES ($1, $2, 'manager', '2027-01-01T00:00:00Z', 'Ensaio')`, [randomUUID(), loss]);
    const selection = { daily: '1', from: '2027-01-01', to: '2027-01-01' };
    const original = await readProductionOrderYield(db, planner, order.id, selection);
    assert.deepEqual(original.daily, []);
    const events = await readProductionOrderYield(db, planner, order.id, { ...selection, dateBasis: 'EVENT_DATE' });
    assert.equal(events.dateBasis, 'EVENT_DATE');
    assert.deepEqual(events.daily, [{ date: '2027-01-01',
      output: { gross: '0', reversed: '2', net: '-2' }, loss: { gross: '0', reversed: '1', net: '-1' } }]);
    assert.deepEqual(events.period.output, events.daily[0].output);
    assert.deepEqual(events.period.loss, events.daily[0].loss);
    assert.deepEqual(events.output, original.output);
    assert.deepEqual(events.loss, original.loss);
    const complete = await readProductionOrderYield(db, planner, order.id, { daily: '1', dateBasis: 'EVENT_DATE' });
    assert.deepEqual(complete.daily[0], { date: '2026-12-31',
      output: { gross: '2', reversed: '0', net: '2' }, loss: { gross: '1', reversed: '0', net: '1' } });
    await assert.rejects(readProductionOrderYield(null, planner, order.id, { dateBasis: 'EVENT_DATE' }),
      { code: 'INVALID_PRODUCTION_YIELD_DATE_BASIS' });
  });
});
