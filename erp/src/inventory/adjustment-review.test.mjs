import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { exportInventoryAdjustmentReview, listInventoryAdjustmentReview, previewInventoryAdjustmentValuation } from './adjustment-review.mjs';

const actor = { companyId: 'test', branchId: 'main', role: 'controller' };
const url = process.env.ERP_TEST_DATABASE_URL;

test('conferência de ajustes valida acesso e recorte antes da consulta', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  await assert.rejects(listInventoryAdjustmentReview(db, { ...actor, role: 'warehouse' }), { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  await assert.rejects(exportInventoryAdjustmentReview(db, { ...actor, role: 'warehouse' }), { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  for (const filters of [{ from: '2026-02-30' }, { from: '2026-12-20', to: '2026-12-19' }, { sku: '\0SKU' }, { limit: '101' }, { status: 'INVALID' }]) {
    await assert.rejects(listInventoryAdjustmentReview(db, actor, filters), { code: 'INVALID_INVENTORY_ADJUSTMENT_FILTERS' });
    await assert.rejects(exportInventoryAdjustmentReview(db, actor, filters), { code: 'INVALID_INVENTORY_ADJUSTMENT_FILTERS' });
  }
});

test('prévia de valoração valida acesso, contagem e premissas antes da consulta', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  const id = randomUUID();
  const input = { currency: 'BRL', unitCostMinor: '1' };
  await assert.rejects(previewInventoryAdjustmentValuation(db, { ...actor, role: 'warehouse' }, id, input),
    { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  await assert.rejects(previewInventoryAdjustmentValuation(db, actor, 'contagem', input),
    { code: 'INVALID_INVENTORY_ADJUSTMENT_ID' });
  for (const assumptions of [null, { ...input, currency: 'BRL1' }, ...['-1', '1.5', '0'.repeat(30), 9007199254740992]
    .map(unitCostMinor => ({ ...input, unitCostMinor }))]) {
    await assert.rejects(previewInventoryAdjustmentValuation(db, actor, id, assumptions),
      { code: 'INVALID_INVENTORY_ADJUSTMENT_VALUATION' });
  }
});

test('conferência de ajustes distingue movimento ausente, divergente, confirmado e saldo sem diferença', { skip: !url }, async t => {
  const schema = `erp_inventory_review_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    './007-inventory-counts.sql', './112-inventory-adjustment-review.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('test', 'Empresa'), ('foreign', 'Outra empresa');
    INSERT INTO erp_branch VALUES ('test', 'main', 'Matriz', 'BR-SP'), ('test', 'other', 'Filial', 'PT'), ('foreign', 'main', 'Externa', 'BR-SP');
    INSERT INTO erp_accounting_policy VALUES ('test', 'America/Sao_Paulo');
    INSERT INTO erp_accounting_period VALUES ('test', '2026-12-01', 'OPEN'), ('test', '2026-11-01', 'CLOSED');
    INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES
      ('test', 'main', 'ABC-01'), ('test', 'main', 'XYZ-02'), ('test', 'other', 'ABC-01'), ('foreign', 'main', 'ABC-01');`);
  async function count(decisionAt, counted, moveDeltas = [], { companyId, branchId } = actor, sku = 'ABC-01', status = 'APPROVED') {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_inventory_count (id, company_id, branch_id, sku, expected_on_hand, expected_reserved,
        counted_quantity, status, opened_by, counted_by, counted_at, decided_by, decided_at, reason)
      VALUES ($1,$2,$3,$4,10,0,$5,$6,'warehouse','actor-count',$7,'controller',$7,'Contagem revisada')`,
    [id, companyId, branchId, sku, counted, status, decisionAt]);
    for (const [moveId, delta, reserved = 0, movementSku = sku, scope = { companyId, branchId }] of moveDeltas) {
      await db.query(`INSERT INTO erp_stock_movement (id, company_id, branch_id, sku, source_id, source_type, occurred_at, on_hand_delta, reserved_delta)
          OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,$4,$5,'inventory_count',$6,$7,$8)`,
      [moveId, scope.companyId, scope.branchId, movementSku, id, decisionAt, delta, reserved]);
    }
    return id;
  }
  await count('2026-12-20T02:59:59Z', 13, [['9007199254740995', 3]]);
  const trace = await count('2026-12-20T03:00:00Z', 8, [['9007199254740996', -2], ['9007199254740997', 7, 0, 'ABC-01', { ...actor, branchId: 'other' }]]);
  const noDifference = await count('2026-12-20T08:00:00Z', 10);
  const missing = await count('2026-12-20T09:00:00Z', 12);
  const diverging = await count('2026-12-20T10:00:00Z', 11, [['9007199254740998', 1, 0, 'XYZ-02']]);
  await count('2026-12-21T03:00:00Z', 10);
  await count('2026-12-20T14:00:00Z', 13, [], { ...actor, companyId: 'foreign' });
  await count('2026-12-20T15:00:00Z', 13, [], actor, 'ABC-01', 'REJECTED');

  const filters = { from: '2026-12-20', to: '2026-12-20' };
  const report = await listInventoryAdjustmentReview(db, { ...actor, role: 'accounting_manager' }, filters);
  assert.equal(report.timeZone, 'America/Sao_Paulo');
  assert.deepEqual(report.adjustments.map(row => [row.countId, row.status, row.valuationStatus, row.expectedDelta]), [
    [diverging, 'DIVERGENT', 'PENDING_COST_BASIS', '1'], [missing, 'MISSING_MOVEMENT', 'PENDING_COST_BASIS', '2'],
    [noDifference, 'ZERO_DIFFERENCE', 'NOT_REQUIRED', '0'], [trace, 'TRACE_CONFIRMED', 'PENDING_COST_BASIS', '-2'],
  ]);
  assert.deepEqual(report.adjustments.at(-1).movements.map(row => [row.id, row.onHandDelta]), [['9007199254740996', '-2']]);
  assert.equal(report.adjustments.at(-1).movementCount, '1');
  assert.deepEqual(report.adjustments.at(-1).postingReadiness, {
    status: 'BLOCKED', period: '2026-12', periodStatus: 'OPEN', blockers: ['STOCK_VALUATION_REQUIRED', 'POSTING_RULE_REQUIRED'],
  });
  const assumptions = { currency: ' brl ', unitCostMinor: '9007199254740993' };
  assert.deepEqual(await previewInventoryAdjustmentValuation(db, actor, trace, assumptions), {
    schemaVersion: 1, mode: 'SCENARIO', currency: 'BRL', unitCostMinor: '9007199254740993', quantityDelta: '-2',
    valueDeltaMinor: '-18014398509481986', adjustment: report.adjustments.at(-1),
  });
  assert.equal((await previewInventoryAdjustmentValuation(db, actor, trace, { ...assumptions, unitCostMinor: 0 })).valueDeltaMinor, '0');
  await assert.rejects(previewInventoryAdjustmentValuation(db, { ...actor, branchId: 'other' }, trace, assumptions),
    { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
  await assert.rejects(previewInventoryAdjustmentValuation(db, { ...actor, companyId: 'foreign' }, trace, assumptions),
    { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
  for (const id of [noDifference, missing, diverging]) {
    await assert.rejects(previewInventoryAdjustmentValuation(db, actor, id, assumptions), { code: 'INVENTORY_ADJUSTMENT_TRACE_REQUIRED' });
  }
  assert.deepEqual(report.adjustments.find(row => row.countId === noDifference).postingReadiness, {
    status: 'NOT_REQUIRED', period: '2026-12', periodStatus: 'OPEN', blockers: [],
  });
  for (const row of report.adjustments.filter(row => [missing, diverging].includes(row.countId))) {
    assert.deepEqual(row.postingReadiness.blockers, ['PHYSICAL_TRACE_UNCONFIRMED', 'STOCK_VALUATION_REQUIRED', 'POSTING_RULE_REQUIRED']);
  }
  const page = await listInventoryAdjustmentReview(db, actor, { ...filters, sku: 'ABC-01', limit: '1' });
  assert.equal(page.truncated, true);
  assert.deepEqual(page.adjustments.map(row => row.countId), [diverging]);
  assert.deepEqual(page.summary, { total: '4', zeroDifference: '1', missingMovement: '1', traceConfirmed: '1', divergent: '1' });
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, { ...filters, sku: 'ABC-01', limit: '1' }), { schemaVersion: 1, ...page });
  for (const [status, id, key] of [['MISSING_MOVEMENT', missing, 'missingMovement'], ['DIVERGENT', diverging, 'divergent'],
    ['TRACE_CONFIRMED', trace, 'traceConfirmed'], ['ZERO_DIFFERENCE', noDifference, 'zeroDifference']]) {
    const selected = await listInventoryAdjustmentReview(db, actor, { ...filters, status, limit: '1' });
    assert.equal(selected.truncated, false);
    assert.deepEqual(selected.adjustments.map(row => row.countId), [id]);
    assert.deepEqual(selected.summary, { total: '1', zeroDifference: '0', missingMovement: '0', traceConfirmed: '0', divergent: '0', [key]: '1' });
    assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, { ...filters, status, limit: '1' }), { schemaVersion: 1, ...selected });
  }
  const other = await listInventoryAdjustmentReview(db, { ...actor, branchId: 'other' }, filters);
  assert.equal(other.timeZone, 'Europe/Lisbon');
  assert.deepEqual(other.adjustments, []);
  assert.equal(other.summary.total, '0');
  assert.deepEqual(await exportInventoryAdjustmentReview(db, { ...actor, branchId: 'other' }, filters), { schemaVersion: 1, ...other });

  const lisbon = { ...actor, branchId: 'other' };
  await count('2026-12-01T01:00:00Z', 13, [['9007199254740999', 3]], lisbon);
  const { adjustments: [closed] } = await listInventoryAdjustmentReview(db, lisbon, { from: '2026-12-01', to: '2026-12-01' });
  assert.equal(closed.approvedOn, '2026-12-01');
  assert.deepEqual(closed.postingReadiness, {
    status: 'BLOCKED', period: '2026-11', periodStatus: 'CLOSED',
    blockers: ['ACCOUNTING_PERIOD_CLOSED', 'STOCK_VALUATION_REQUIRED', 'POSTING_RULE_REQUIRED'],
  });
  const pastPreview = await previewInventoryAdjustmentValuation(db, lisbon, closed.countId, { currency: 'EUR', unitCostMinor: '199' });
  assert.equal(pastPreview.valueDeltaMinor, '597');
  assert.deepEqual(pastPreview.adjustment.postingReadiness, closed.postingReadiness);
  await count('2026-10-14T01:00:00Z', 12, [['9007199254741000', 2]]);
  const { adjustments: [unregistered] } = await listInventoryAdjustmentReview(db, actor, { from: '2026-10-13', to: '2026-10-14' });
  assert.equal(unregistered.postingReadiness.period, '2026-10');
  assert.equal(unregistered.postingReadiness.periodStatus, 'PERIOD_MISSING');
  assert.ok(unregistered.postingReadiness.blockers.includes('ACCOUNTING_PERIOD_MISSING'));

  const external = { ...actor, companyId: 'foreign' };
  const { adjustments: [withoutPolicy] } = await listInventoryAdjustmentReview(db, external, filters);
  assert.equal(withoutPolicy.postingReadiness.period, null);
  assert.equal(withoutPolicy.postingReadiness.periodStatus, 'POLICY_MISSING');
  assert.ok(withoutPolicy.postingReadiness.blockers.includes('ACCOUNTING_POLICY_MISSING'));
});
