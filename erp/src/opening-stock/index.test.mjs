import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { listStock, moveStock, stockPosition } from '../platform/stock.mjs';
import { actOnOpeningStockBatch, createOpeningStockBatch, exportOpeningStockBatches, listOpeningStockBatches, previewOpeningStock } from './index.mjs';
import { compareOpeningStockReconciliation, createOpeningStockReconciliation, exportOpeningStockReconciliationQueue, exportOpeningStockReconciliations, listOpeningStockReconciliations,
  readOpeningStockCoverage, readOpeningStockCurrentEvidence, reviewOpeningStockReconciliation } from './reconciliation.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('saldo inicial usa aprovação segregada e bloqueia posição com histórico mesmo que retornasse a zero', { skip: !url }, async t => {
  const schema = `erp_opening_stock_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', './030-opening-stock.sql', './103-opening-stock-reconciliation.sql', './193-opening-stock-evidence-digest.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');
    INSERT INTO erp_product (company_id, sku, name, unit)
    SELECT 'co', sku, sku, 'UN' FROM unnest(ARRAY['A','B','C','ZERO','OLD','INACTIVE']) AS sku;
    UPDATE erp_product SET active = false WHERE sku = 'INACTIVE';`);
  const warehouse = { companyId: 'co', branchId: 'main', id: 'warehouse', role: 'warehouse' };
  const controller = { ...warehouse, id: 'controller', role: 'controller' };
  const external = { ...controller, companyId: 'other' };
  const remote = { ...controller, branchId: 'other' };
  const payload = (reference, entries) => ({ reference, cutoffDate: '2026-12-20', entries });
  const line = (sku, quantity = 6) => ({ sku, quantity });
  const draft = (actor, fields) => transaction(db, client => createOpeningStockBatch(client, actor, fields));
  const decide = (actor, id, action = 'apply') => transaction(db, client =>
    actOnOpeningStockBatch(client, actor, id, action, { reason: 'Saldo físico conferido' }));
  const move = amount => transaction(db, client => moveStock(client, warehouse, 'fixture', randomUUID(),
    new Map([['OLD', { onHand: amount, reserved: 0 }]])));
  await move(1);
  await move(-1);
  await transaction(db, client => stockPosition(client, warehouse, 'ZERO'));

  const bad = payload('REPROVADO', [line('OLD'), line('INACTIVE'), line('A'), line('A'), line('B', 1.2)]);
  const report = await previewOpeningStock(db, warehouse, bad);
  assert.equal(report.ready, false);
  assert.deepEqual(report.rows.map(row => row.issues[0].code), [
    'OPENING_STOCK_ALREADY_EXISTS', 'OPENING_STOCK_PRODUCT_UNAVAILABLE', 'DUPLICATE_OPENING_STOCK_SKU',
    'DUPLICATE_OPENING_STOCK_SKU', 'INVALID_OPENING_STOCK_LINE',
  ]);
  await assert.rejects(draft(warehouse, bad), { code: 'OPENING_STOCK_ROWS_INVALID' });
  assert.deepEqual(await listOpeningStockBatches(db, warehouse), []);
  assert.deepEqual((await listStock(db, warehouse)).map(row => row.sku), ['OLD', 'ZERO']);
  const first = await draft(warehouse, payload('ORIGEM-A', [line('A'), line('ZERO')]));
  const second = await draft(warehouse, payload('ORIGEM-B', [line('B'), line('A')]));
  assert.deepEqual(await listOpeningStockBatches(db, remote), []);
  assert.deepEqual(await listOpeningStockBatches(db, external), []);
  await assert.rejects(decide(remote, first.id), { code: 'OPENING_STOCK_BATCH_NOT_FOUND' });
  await assert.rejects(decide({ ...warehouse, role: 'controller' }, first.id), { code: 'OPENING_STOCK_SEGREGATION' });
  const duplicate = await previewOpeningStock(db, controller, payload('origem-a', [line('C')]));
  assert.equal(duplicate.referenceConflict, true);
  assert.equal(duplicate.ready, false);
  await assert.rejects(draft(warehouse, payload('origem-a', [line('C')])), { code: 'DUPLICATE_OPENING_STOCK_REFERENCE' });
  const decisions = await Promise.allSettled([decide(controller, first.id), decide(controller, second.id)]);
  assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'OPENING_STOCK_ALREADY_EXISTS');
  const applied = decisions.find(result => result.status === 'fulfilled').value;
  const skipped = [first, second].find(batch => batch.id !== applied.id);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.cutoffDate, '2026-12-20');
  assert.equal((await decide(controller, skipped.id, 'reject')).status, 'REJECTED');
  const { rows } = await db.query("SELECT source_id, sku, on_hand_delta FROM erp_stock_movement WHERE source_type = 'opening_stock' ORDER BY sku");
  assert.deepEqual(rows, [...applied.entries].sort((a, b) => a.sku.localeCompare(b.sku))
    .map(entry => ({ source_id: applied.id, sku: entry.sku, on_hand_delta: String(entry.quantity) })));
  const rolledBack = (await listStock(db, warehouse)).find(row => row.sku === skipped.entries.find(entry => entry.sku !== 'A').sku);
  assert.equal(rolledBack?.onHand ?? 0, 0);

  await t.test('exporta os lotes da filial com situação, autoria e quantidades exatas', async () => {
    const pending = await draft(warehouse, payload('ABERTURA-PENDENTE', [line('C', Number.MAX_SAFE_INTEGER)]));
    const report = await exportOpeningStockBatches(db, controller);
    assert.deepEqual(report, { schemaVersion: 1, batches: await listOpeningStockBatches(db, warehouse) });
    const byId = new Map(report.batches.map(batch => [batch.id, batch]));
    assert.equal(byId.get(pending.id).status, 'DRAFT');
    assert.equal(byId.get(pending.id).createdBy, warehouse.id);
    assert.equal(byId.get(pending.id).entries[0].quantity, Number.MAX_SAFE_INTEGER);
    assert.equal(byId.get(applied.id).status, 'APPLIED');
    assert.equal(byId.get(applied.id).decidedBy, controller.id);
    assert.equal(byId.get(skipped.id).status, 'REJECTED');
    assert.deepEqual(await exportOpeningStockBatches(db, remote), { schemaVersion: 1, batches: [] });
    assert.deepEqual(await exportOpeningStockBatches(db, external), { schemaVersion: 1, batches: [] });
    await assert.rejects(exportOpeningStockBatches(db, { ...controller, role: 'requester' }), { code: 'OPENING_STOCK_ACCESS_DENIED' });
  });

  await t.test('filtra a situação antes do limite na consulta e no download', async () => {
    const recentIds = Array.from({ length: 101 }, () => randomUUID());
    await db.query(`WITH recent AS (
      INSERT INTO erp_opening_stock_batch (id, company_id, branch_id, reference, cutoff_date, status, created_by, created_at)
      SELECT fixture.id, 'co', 'main', 'RECENTE-' || fixture.sequence, '2026-12-20', 'DRAFT', 'warehouse', clock_timestamp() + interval '1 day'
      FROM unnest($1::uuid[]) WITH ORDINALITY AS fixture(id, sequence)
      RETURNING id
    ) INSERT INTO erp_opening_stock_line (company_id, branch_id, batch_id, line, sku, quantity)
      SELECT 'co', 'main', id, 1, 'C', 1 FROM recent`, [recentIds]);
    const newest = await listOpeningStockBatches(db, warehouse);
    assert.equal(newest.length, 100);
    assert.ok(newest.every(row => row.status === 'DRAFT'));
    const appliedOnly = { status: 'APPLIED' };
    assert.deepEqual(await listOpeningStockBatches(db, controller, appliedOnly), [applied]);
    assert.deepEqual(await exportOpeningStockBatches(db, warehouse, appliedOnly), { schemaVersion: 1, batches: [applied] });
    assert.deepEqual(await listOpeningStockBatches(db, controller, { status: 'REJECTED' }).then(batches => batches.map(row => row.id)), [skipped.id]);
    assert.deepEqual(await listOpeningStockBatches(db, remote, appliedOnly), []);
    assert.deepEqual(await listOpeningStockBatches(db, external, appliedOnly), []);
    await assert.rejects(listOpeningStockBatches(db, controller, { status: '' }), { code: 'INVALID_OPENING_STOCK_STATUS' });
    const search = { status: 'APPLIED', q: ' origem ' };
    assert.deepEqual(new Set((await listOpeningStockBatches(db, controller, { q: 'origem' })).map(row => row.id)), new Set([first.id, second.id]));
    assert.deepEqual(await listOpeningStockBatches(db, controller, search), [applied]);
    assert.deepEqual(await exportOpeningStockBatches(db, warehouse, search), {
      schemaVersion: 1, filters: { status: 'APPLIED', q: 'origem' }, batches: [applied],
    });
    assert.deepEqual(await listOpeningStockBatches(db, controller, { q: 'ORIGEM-%' }), []);
    assert.deepEqual(await listOpeningStockBatches(db, remote, search), []);
    assert.deepEqual(await listOpeningStockBatches(db, external, search), []);
    await assert.rejects(exportOpeningStockBatches(db, controller, { q: 'x'.repeat(101) }), { code: 'INVALID_OPENING_STOCK_SEARCH' });
  });

  await t.test('concilia a origem do lote e protege a evidência da revisão independente', async () => {
    const checker = { ...controller, id: 'accounting', role: 'accounting_manager' };
    const request = (batchId, actor = warehouse) => transaction(db, client => createOpeningStockReconciliation(client, actor, batchId,
      { evidenceReference: 'CONTAGEM-PILOTO', reason: 'Comparar carga de corte com os movimentos de origem' }));
    const review = (batchId, id, decision, actor = checker) => transaction(db, client => reviewOpeningStockReconciliation(
      client, actor, batchId, id, { decision, reason: 'Conferência independente documentada' }));
    await assert.rejects(request(skipped.id), { code: 'OPENING_STOCK_RECONCILIATION_NOT_APPLIED' });
    await assert.rejects(request(applied.id, { ...warehouse, branchId: 'other' }), { code: 'OPENING_STOCK_BATCH_NOT_FOUND' });
    await assert.rejects(listOpeningStockReconciliations(db, warehouse), { code: 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED' });
    await assert.rejects(exportOpeningStockReconciliations(db, checker), { code: 'INVALID_OPENING_STOCK_RECONCILIATION_ID' });
    await assert.rejects(exportOpeningStockReconciliations(db, { ...checker, role: 'requester' }, applied.id),
      { code: 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED' });
    await assert.rejects(exportOpeningStockReconciliations(db, { ...checker, branchId: 'other' }, applied.id),
      { code: 'OPENING_STOCK_BATCH_NOT_FOUND' });
    await assert.rejects(exportOpeningStockReconciliations(db, checker, skipped.id), { code: 'OPENING_STOCK_RECONCILIATION_NOT_APPLIED' });
    assert.deepEqual(await exportOpeningStockReconciliations(db, warehouse, applied.id),
      { schemaVersion: 1, batchId: applied.id, reconciliations: [], truncated: false });
    await transaction(db, client => moveStock(client, warehouse, 'fixture', randomUUID(), new Map([['A', { onHand: -1, reserved: 0 }]])));
    const proposed = await Promise.allSettled([request(applied.id), request(applied.id)]);
    const captured = proposed.find(result => result.status === 'fulfilled').value;
    assert.equal(proposed.find(result => result.status === 'rejected').reason.code, 'OPENING_STOCK_RECONCILIATION_DUPLICATE');
    assert.equal(captured.differenceCount, 0);
    assert.ok(captured.rows.every(row => row.result === 'MATCHED' && row.expectedQuantity === '6' && row.actualQuantity === '6' &&
      row.movementCount === '1' && /^\d+$/.test(row.movementId)));
    await assert.rejects(review(applied.id, captured.id, 'approve', { ...checker, id: controller.id }),
      { code: 'OPENING_STOCK_RECONCILIATION_SEGREGATION' });
    await assert.rejects(review(applied.id, captured.id, 'approve', { ...checker, id: warehouse.id }),
      { code: 'OPENING_STOCK_RECONCILIATION_SEGREGATION' });
    const reviews = await Promise.allSettled([review(applied.id, captured.id, 'approve'), review(applied.id, captured.id, 'approve')]);
    assert.equal(reviews.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'OPENING_STOCK_RECONCILIATION_ALREADY_REVIEWED');
    assert.deepEqual((await listOpeningStockReconciliations(db, checker)).reconciliations[0].rows, captured.rows);
    const historyForBatch = await listOpeningStockReconciliations(db, checker, applied.id);
    const exported = await exportOpeningStockReconciliations(db, checker, applied.id.toUpperCase());
    assert.deepEqual(exported, { schemaVersion: 1, batchId: applied.id, ...historyForBatch });
    const archived = JSON.parse(JSON.stringify(exported)).reconciliations[0];
    assert.equal(archived.status, 'APPROVED');
    assert.equal(archived.reviewedBy, checker.id);
    assert.equal(archived.rowsTruncated, false);
    assert.deepEqual(archived.rows, captured.rows);
    const matched = await compareOpeningStockReconciliation(db, warehouse, applied.id, captured.id);
    assert.equal(matched.reconciliationStatus, 'APPROVED');
    assert.equal(matched.comparisonStatus, 'MATCHED');
    assert.deepEqual(matched.recorded, matched.current);
    assert.deepEqual(matched.changes, []);
    await assert.rejects(compareOpeningStockReconciliation(db, { ...checker, branchId: 'other' }, applied.id, captured.id),
      { code: 'OPENING_STOCK_BATCH_NOT_FOUND' });
    await assert.rejects(compareOpeningStockReconciliation(db, checker, applied.id, randomUUID()),
      { code: 'OPENING_STOCK_RECONCILIATION_NOT_FOUND' });
    assert.deepEqual((await listOpeningStockReconciliations(db, { ...checker, branchId: 'other' })).reconciliations, []);
    await assert.rejects(db.query('UPDATE erp_opening_stock_reconciliation SET reason = $2 WHERE id = $1', [captured.id, 'Tentativa']),
      /immutable/);
    await assert.rejects(db.query('DELETE FROM erp_opening_stock_reconciliation_review WHERE reconciliation_id = $1', [captured.id]),
      /immutable/);

    const divergent = await draft(warehouse, payload('DIVERGENTE', [line('C')]));
    await decide(controller, divergent.id);
    const beforeTamper = await request(divergent.id);
    await transaction(db, client => moveStock(client, warehouse, 'opening_stock', divergent.id, new Map([['C', { onHand: 1, reserved: 0 }]])));
    const changed = await compareOpeningStockReconciliation(db, checker, divergent.id, beforeTamper.id);
    assert.equal(changed.reconciliationStatus, 'PENDING');
    assert.equal(changed.comparisonStatus, 'CHANGED');
    assert.equal(changed.recorded.differenceCount, 0);
    assert.equal(changed.current.differenceCount, 1);
    assert.deepEqual(changed.changes.map(({ sku, recorded, current }) =>
      [sku, recorded.actualQuantity, current.actualQuantity, current.movementCount, current.result]),
    [['C', '6', '7', '2', 'MISMATCHED']]);
    const liveCoverage = await readOpeningStockCoverage(db, warehouse, { liveStatus: 'DIVERGENT' });
    assert.equal(liveCoverage.matchingCount, '1');
    assert.equal(liveCoverage.liveSummary.divergent, '1');
    assert.deepEqual(liveCoverage.batches.map(row => [row.batchId, row.status, row.differenceCount, row.liveStatus, row.liveDifferenceCount]),
      [[divergent.id, 'PENDING', 0, 'DIVERGENT', '1']]);
    const trendCoverage = await readOpeningStockCoverage(db, warehouse, { differenceTrend: 'INCREASED', liveCauses: '1' });
    assert.deepEqual(trendCoverage.batches.map(row => [row.batchId, row.differenceTrend, row.differenceDelta]),
      [[divergent.id, 'INCREASED', '1']]);
    assert.equal(trendCoverage.differenceTrendSummary.INCREASED, '1');
    assert.equal(trendCoverage.differenceTrendSummary.SAME_COUNT, '1');
    const equalCounts = await readOpeningStockCoverage(db, checker, { differenceTrend: 'SAME_COUNT' });
    assert.deepEqual(equalCounts.batches.map(row => [row.batchId, row.differenceDelta]), [[applied.id, '0']]);
    assert.deepEqual(equalCounts.differenceTrendSummary, trendCoverage.differenceTrendSummary);
    assert.deepEqual((await readOpeningStockCoverage(db, checker, { differenceTrend: 'DECREASED' })).batches, []);
    assert.deepEqual((await readOpeningStockCoverage(db, { ...checker, branchId: 'other' }, { differenceTrend: 'ALL' })).differenceTrendSummary, {});
    await assert.rejects(readOpeningStockCoverage(db, checker, { differenceTrend: 'INVALID' }),
      { code: 'INVALID_OPENING_STOCK_DIFFERENCE_TREND' });
    const causeCoverage = await readOpeningStockCoverage(db, warehouse, { liveCause: 'QUANTITY_MISMATCH' });
    assert.equal(causeCoverage.matchingCount, '1');
    assert.equal(causeCoverage.batches[0].batchId, divergent.id);
    assert.deepEqual(causeCoverage.batches[0].liveCauseCounts, { MULTIPLE_MOVEMENTS: '1', QUANTITY_MISMATCH: '1' });
    assert.deepEqual(causeCoverage.liveCauseSummary, {
      MULTIPLE_MOVEMENTS: { batches: '1', skuOccurrences: '1' },
      QUANTITY_MISMATCH: { batches: '1', skuOccurrences: '1' },
    });
    const absentCause = await readOpeningStockCoverage(db, warehouse, { liveCause: 'RESERVATION_MISMATCH' });
    assert.equal(absentCause.matchingCount, '0');
    assert.deepEqual(absentCause.batches, []);
    assert.deepEqual(absentCause.liveCauseSummary, causeCoverage.liveCauseSummary);
    assert.deepEqual((await readOpeningStockCoverage(db, { ...checker, branchId: 'other' }, { liveCauses: '1' })).liveCauseSummary, {});
    await assert.rejects(readOpeningStockCoverage(db, checker, { liveCause: 'INVALID' }),
      { code: 'INVALID_OPENING_STOCK_COVERAGE_FILTER' });
    const liveMatched = await readOpeningStockCoverage(db, checker, { liveStatus: 'MATCHED', status: 'APPROVED' });
    assert.deepEqual(liveMatched.liveSummary, liveCoverage.liveSummary);
    assert.deepEqual(liveMatched.batches.map(row => [row.batchId, row.liveStatus, row.liveDifferenceCount]),
      [[applied.id, 'MATCHED', '0']]);
    assert.deepEqual((await readOpeningStockCoverage(db, { ...checker, branchId: 'other' }, { live: '1' })).liveSummary,
      { matched: '0', divergent: '0', empty: '0' });
    await assert.rejects(readOpeningStockCoverage(db, checker, { liveStatus: 'INVALID' }), { code: 'INVALID_OPENING_STOCK_COVERAGE_FILTER' });
    await assert.rejects(review(divergent.id, beforeTamper.id, 'approve'), { code: 'OPENING_STOCK_RECONCILIATION_CHANGED' });
    assert.equal((await review(divergent.id, beforeTamper.id, 'reject')).status, 'REJECTED');
    const difference = await request(divergent.id);
    assert.equal(difference.differenceCount, 1);
    assert.equal(difference.rows[0].result, 'MISMATCHED');
    assert.equal(difference.rows[0].expectedQuantity, '6');
    assert.equal(difference.rows[0].actualQuantity, '7');
    await assert.rejects(review(divergent.id, difference.id, 'approve'), { code: 'OPENING_STOCK_RECONCILIATION_HAS_DIFFERENCES' });
    assert.equal((await review(divergent.id, difference.id, 'reject')).status, 'REJECTED');

    const coverage = await readOpeningStockCoverage(db, checker);
    const approvedCoverage = coverage.batches.find(row => row.batchId === applied.id);
    assert.equal(approvedCoverage.status, 'APPROVED');
    assert.equal(approvedCoverage.reconciliationId, captured.id);
    const rejectedCoverage = coverage.batches.find(row => row.batchId === divergent.id);
    assert.equal(rejectedCoverage.status, 'REJECTED');
    assert.equal(rejectedCoverage.reconciliationId, difference.id);
    assert.equal(rejectedCoverage.differenceCount, 1);
    assert.ok(!coverage.batches.some(row => row.batchId === skipped.id));
    const rejectedOnly = await readOpeningStockCoverage(db, warehouse, { status: 'REJECTED' });
    assert.deepEqual(rejectedOnly.summary, coverage.summary);
    assert.deepEqual(rejectedOnly.batches, [rejectedCoverage]);
    const withDifferences = await readOpeningStockCoverage(db, checker, { status: 'REJECTED', differences: 'WITH_DIFFERENCES' });
    assert.deepEqual(withDifferences.batches, [rejectedCoverage]);
    assert.equal(withDifferences.filters.differences, 'WITH_DIFFERENCES');
    assert.equal(withDifferences.matchingCount, '1');
    assert.deepEqual(withDifferences.summary, coverage.summary);
    const reviewedDay = rejectedCoverage.reviewedAt.toISOString().slice(0, 10);
    const reviewedFilter = { status: 'REJECTED', reviewedFrom: reviewedDay, reviewedTo: reviewedDay };
    const reviewedCoverage = await readOpeningStockCoverage(db, checker, reviewedFilter);
    assert.deepEqual(reviewedCoverage.batches, [rejectedCoverage]);
    assert.equal(reviewedCoverage.matchingCount, '1');
    assert.deepEqual(reviewedCoverage.summary, coverage.summary);
    assert.deepEqual(reviewedCoverage.filters, { from: null, to: null, cursor: null, ...reviewedFilter });
    const nextDay = new Date(Date.parse(reviewedDay) + 86_400_000).toISOString().slice(0, 10);
    const laterCoverage = await readOpeningStockCoverage(db, checker, { reviewedFrom: nextDay });
    assert.equal(laterCoverage.matchingCount, '0');
    assert.deepEqual(laterCoverage.summary, coverage.summary);
    await assert.rejects(readOpeningStockCoverage(db, checker, { reviewedFrom: nextDay, reviewedTo: reviewedDay }),
      { code: 'INVALID_OPENING_STOCK_COVERAGE_FILTER' });
    const withoutDifferences = await readOpeningStockCoverage(db, checker, { differences: 'WITHOUT_DIFFERENCES' });
    assert.ok(withoutDifferences.batches.some(row => row.batchId === applied.id));
    assert.ok(withoutDifferences.batches.every(row => row.differenceCount === 0));
    assert.equal(withoutDifferences.matchingCount, String(withoutDifferences.batches.length));
    await assert.rejects(readOpeningStockCoverage(db, checker, { differences: 'all' }),
      { code: 'INVALID_OPENING_STOCK_COVERAGE_FILTER' });
    await assert.rejects(readOpeningStockCoverage(db, { ...checker, role: 'requester' }), { code: 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED' });
    await assert.rejects(readOpeningStockCoverage(db, checker, { from: '2030-01-02', to: '2030-01-01' }),
      { code: 'INVALID_OPENING_STOCK_COVERAGE_FILTER' });
    await assert.rejects(readOpeningStockCoverage(db, checker, { cursor: '2030-01-01/invalid' }),
      { code: 'INVALID_OPENING_STOCK_COVERAGE_CURSOR' });
    await db.query(`INSERT INTO erp_opening_stock_batch
      (id, company_id, branch_id, reference, cutoff_date, status, created_by, decided_by, decided_at, reason)
      SELECT gen_random_uuid(), 'co', 'main', 'COBERTURA-' || n, '2030-01-01', 'APPLIED', 'warehouse', 'controller',
        statement_timestamp(), 'Paginação do recorte' FROM generate_series(1, 51) n`);
    const coverageSelection = { from: '2030-01-01', to: '2030-01-01', status: 'UNCHECKED' };
    const firstPage = await readOpeningStockCoverage(db, checker, coverageSelection);
    assert.deepEqual(firstPage.summary, { applied: '51', unchecked: '51', pending: '0', approved: '0', rejected: '0' });
    assert.equal(firstPage.batches.length, 50);
    assert.equal(firstPage.matchingCount, '51');
    assert.equal(firstPage.truncated, true);
    const secondPage = await readOpeningStockCoverage(db, checker, { ...coverageSelection, cursor: firstPage.nextCursor });
    assert.deepEqual(secondPage.summary, firstPage.summary);
    assert.equal(secondPage.matchingCount, firstPage.matchingCount);
    assert.equal(secondPage.batches.length, 1);
    assert.equal(secondPage.truncated, false);
    assert.ok(firstPage.batches.every(row => row.batchId !== secondPage.batches[0].batchId));
    const liveEmptySelection = { ...coverageSelection, liveStatus: 'EMPTY' };
    const liveEmpty = await readOpeningStockCoverage(db, checker, liveEmptySelection);
    assert.deepEqual(liveEmpty.liveSummary, { matched: '0', divergent: '0', empty: '51' });
    assert.equal(liveEmpty.matchingCount, '51');
    assert.ok(liveEmpty.batches.every(row => row.liveStatus === 'EMPTY' && row.liveDifferenceCount === '0'));
    const liveEmptyTail = await readOpeningStockCoverage(db, checker, { ...liveEmptySelection, cursor: liveEmpty.nextCursor });
    assert.deepEqual(liveEmptyTail.liveSummary, liveEmpty.liveSummary);
    assert.equal(liveEmptyTail.batches.length, 1);
    const uncheckedTrend = await readOpeningStockCoverage(db, checker, { ...coverageSelection, differenceTrend: 'UNCHECKED' });
    assert.deepEqual(uncheckedTrend.differenceTrendSummary, { UNCHECKED: '51' });
    assert.ok(uncheckedTrend.batches.every(row => row.differenceTrend === 'UNCHECKED' && row.differenceDelta === null));
    const trendTail = await readOpeningStockCoverage(db, checker, {
      ...coverageSelection, differenceTrend: 'UNCHECKED', cursor: uncheckedTrend.nextCursor,
    });
    assert.deepEqual(trendTail.differenceTrendSummary, uncheckedTrend.differenceTrendSummary);
    assert.equal(trendTail.batches.length, 1);
    assert.deepEqual((await readOpeningStockCoverage(db, { ...checker, branchId: 'other' }, coverageSelection)).batches, []);
    const uncheckedWithFilter = await readOpeningStockCoverage(db, checker, { ...coverageSelection, differences: 'WITHOUT_DIFFERENCES' });
    assert.equal(uncheckedWithFilter.matchingCount, '0');
    assert.deepEqual(uncheckedWithFilter.batches, []);
    assert.deepEqual(uncheckedWithFilter.summary, firstPage.summary);
    const tailId = secondPage.batches[0].batchId;
    await transaction(db, client => moveStock(client, warehouse, 'opening_stock', tailId, new Map([['C', { onHand: 1, reserved: 0 }]])));
    const causeSelection = { ...coverageSelection, liveCauses: '1' };
    const causePage = await readOpeningStockCoverage(db, checker, causeSelection);
    const causeTail = await readOpeningStockCoverage(db, checker, { ...causeSelection, cursor: causePage.nextCursor });
    assert.ok(causePage.batches.every(row => Object.keys(row.liveCauseCounts).length === 0));
    assert.deepEqual(causePage.liveCauseSummary, { UNEXPECTED_MOVEMENT: { batches: '1', skuOccurrences: '1' } });
    assert.deepEqual(causeTail.liveCauseSummary, causePage.liveCauseSummary);
    assert.deepEqual(causeTail.batches.map(row => [row.batchId, row.liveCauseCounts]), [[tailId, { UNEXPECTED_MOVEMENT: '1' }]]);

    const recentIds = Array.from({ length: 101 }, () => randomUUID());
    await db.query(`INSERT INTO erp_opening_stock_reconciliation
      (id, company_id, branch_id, batch_id, reference, cutoff_date, rows, difference_count,
       rows_truncated, evidence_reference, reason, created_by)
      SELECT id, 'co', 'main', $2, 'CONFERENCIA-TESTE', '2026-12-20', $3, 0,
        false, 'CONTAGEM-TESTE', 'Verificar limite do recorte', 'warehouse'
      FROM unnest($1::uuid[]) AS recent(id)`, [recentIds, applied.id, JSON.stringify(captured.rows)]);
    const queue = await listOpeningStockReconciliations(db, checker);
    assert.equal(queue.truncated, true);
    assert.equal(queue.reconciliations.length, 100);
    assert.ok(queue.reconciliations.every(row => row.status === 'PENDING'));
    assert.deepEqual(await listOpeningStockReconciliations(db, checker, undefined, { status: 'PENDING' }), queue);
    const datedQueue = { status: 'PENDING', cutoffFrom: '2026-12-20', cutoffTo: '2026-12-20', limit: '1' };
    const firstDatedQueue = await listOpeningStockReconciliations(db, checker, undefined, datedQueue);
    assert.equal(firstDatedQueue.total, String(recentIds.length));
    assert.equal(firstDatedQueue.reconciliations.length, 1);
    assert.equal(firstDatedQueue.nextCursor, firstDatedQueue.reconciliations[0].id);
    const secondDatedQueue = await exportOpeningStockReconciliationQueue(db, checker, { ...datedQueue, cursor: firstDatedQueue.nextCursor });
    assert.equal(secondDatedQueue.total, firstDatedQueue.total);
    assert.equal(secondDatedQueue.filters.cutoffFrom, datedQueue.cutoffFrom);
    assert.equal(secondDatedQueue.reconciliations[0].cutoffDate, datedQueue.cutoffFrom);
    assert.notEqual(secondDatedQueue.reconciliations[0].id, firstDatedQueue.nextCursor);
    await assert.rejects(exportOpeningStockReconciliationQueue(db, { ...checker, branchId: 'other' }, { ...datedQueue, cursor: firstDatedQueue.nextCursor }),
      { code: 'INVALID_OPENING_STOCK_RECONCILIATION_CURSOR' });
    await assert.rejects(listOpeningStockReconciliations(null, checker, undefined, { cutoffTo: '2026-02-30' }),
      { code: 'INVALID_OPENING_STOCK_RECONCILIATION_CUTOFF' });
    const approved = await listOpeningStockReconciliations(db, checker, undefined, { status: 'APPROVED' });
    assert.deepEqual(approved.reconciliations.map(row => row.id), [captured.id]);
    assert.equal(approved.truncated, false);
    const filteredExport = await exportOpeningStockReconciliationQueue(db, checker, { status: 'APPROVED' });
    assert.deepEqual(filteredExport, {
      schemaVersion: 1, filters: { status: 'APPROVED' }, truncated: false,
      reconciliations: approved.reconciliations.map(({ id, batchId, cutoffDate, differenceCount, status, createdAt, reviewedAt }) =>
        ({ id, batchId, cutoffDate, differenceCount, status, createdAt, reviewedAt })),
    });
    const queueExport = await exportOpeningStockReconciliationQueue(db, checker);
    assert.equal(queueExport.filters.status, null);
    assert.equal(queueExport.truncated, true);
    assert.deepEqual(queueExport.reconciliations.map(row => row.id), queue.reconciliations.map(row => row.id));
    assert.deepEqual((await exportOpeningStockReconciliationQueue(db, { ...checker, branchId: 'other' })).reconciliations, []);
    await assert.rejects(exportOpeningStockReconciliationQueue(db, warehouse), { code: 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED' });
    await assert.rejects(exportOpeningStockReconciliationQueue(db, checker, { status: '' }),
      { code: 'INVALID_OPENING_STOCK_RECONCILIATION_STATUS' });
    const rejected = await listOpeningStockReconciliations(db, checker, undefined, { status: 'REJECTED' });
    assert.deepEqual(rejected.reconciliations.map(row => row.id).sort(), [beforeTamper.id, difference.id].sort());
    const divergentFilters = { status: 'REJECTED', batchId: divergent.id.toUpperCase(), differences: 'WITH_DIFFERENCES' };
    const divergentQueue = await listOpeningStockReconciliations(db, checker, undefined, divergentFilters);
    assert.deepEqual(divergentQueue.reconciliations.map(row => row.id), [difference.id]);
    assert.equal(divergentQueue.truncated, false);
    const cleanQueue = await listOpeningStockReconciliations(db, checker, undefined, { ...divergentFilters, differences: 'WITHOUT_DIFFERENCES' });
    assert.deepEqual(cleanQueue.reconciliations.map(row => row.id), [beforeTamper.id]);
    const divergentExport = await exportOpeningStockReconciliationQueue(db, checker, divergentFilters);
    assert.deepEqual(divergentExport, {
      schemaVersion: 1, filters: { ...divergentFilters, batchId: divergent.id }, truncated: false,
      reconciliations: divergentQueue.reconciliations.map(({ id, batchId, cutoffDate, differenceCount, status, createdAt, reviewedAt }) =>
        ({ id, batchId, cutoffDate, differenceCount, status, createdAt, reviewedAt })),
    });
    assert.deepEqual((await exportOpeningStockReconciliationQueue(db, { ...checker, branchId: 'other' }, divergentFilters)).reconciliations, []);
    await assert.rejects(exportOpeningStockReconciliationQueue(db, checker, { differences: 'INVALID' }),
      { code: 'INVALID_OPENING_STOCK_RECONCILIATION_DIFFERENCES' });
    assert.deepEqual(await listOpeningStockReconciliations(db, { ...checker, branchId: 'other' }, undefined, { status: 'APPROVED' }),
      { reconciliations: [], truncated: false });
    await assert.rejects(listOpeningStockReconciliations(db, checker, undefined, { status: '' }),
      { code: 'INVALID_OPENING_STOCK_RECONCILIATION_STATUS' });
    await assert.rejects(listOpeningStockReconciliations(db, warehouse, undefined, { status: 'APPROVED' }),
      { code: 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED' });

    await db.query(`WITH positions AS (
      INSERT INTO erp_stock_position (company_id, branch_id, sku)
      SELECT 'co', 'main', 'EXTRA-' || line FROM generate_series(1, 250) AS line RETURNING sku
    )
    INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
    SELECT 'co', 'main', sku, 'opening_stock', $1, 1, 0 FROM positions`, [divergent.id]);
    const limited = await request(divergent.id);
    const pendingCoverage = await readOpeningStockCoverage(db, checker, { status: 'PENDING' });
    assert.ok(pendingCoverage.batches.some(row => row.batchId === divergent.id && row.reconciliationId === limited.id));
    const previouslyReviewed = await readOpeningStockCoverage(db, checker, { reviewedFrom: '2000-01-01' });
    assert.ok(!previouslyReviewed.batches.some(row => row.batchId === divergent.id));
    assert.deepEqual(previouslyReviewed.summary, pendingCoverage.summary);
    const complete = await compareOpeningStockReconciliation(db, checker, divergent.id, limited.id);
    assert.equal(complete.comparisonStatus, 'MATCHED');
    assert.equal(complete.completeComparison, true);
    assert.equal(complete.recorded.rowsTruncated, true);
    assert.equal(complete.current.differenceCount, 251);
    assert.deepEqual(complete.changes, []);
    const oldId = randomUUID();
    await db.query(`INSERT INTO erp_opening_stock_reconciliation
      (company_id, branch_id, batch_id, id, reference, cutoff_date, rows, difference_count, rows_truncated, evidence_reference, reason, created_by)
      SELECT company_id, branch_id, batch_id, $2, reference, cutoff_date, rows, difference_count, rows_truncated, evidence_reference, reason, created_by
      FROM erp_opening_stock_reconciliation WHERE id = $1`, [limited.id, oldId]);
    assert.equal((await compareOpeningStockReconciliation(db, checker, divergent.id, oldId)).comparisonStatus, 'PARTIAL');
    const changeOutsidePreview = await db.query(`UPDATE erp_stock_movement SET on_hand_delta = 2
      WHERE source_type = 'opening_stock' AND source_id = $1 AND NOT (sku = ANY($2::text[]))`,
    [divergent.id, limited.rows.map(row => row.sku)]);
    assert.equal(changeOutsidePreview.rowCount, 1);
    const changedOutsidePreview = await compareOpeningStockReconciliation(db, checker, divergent.id, limited.id);
    assert.equal(changedOutsidePreview.comparisonStatus, 'CHANGED');
    assert.equal(changedOutsidePreview.completeComparison, true);
    assert.deepEqual(changedOutsidePreview.changes, []);
    assert.deepEqual(changedOutsidePreview.recorded, changedOutsidePreview.current);

    const selection = { result: 'UNEXPECTED', limit: '100' };
    const firstEvidencePage = await readOpeningStockCurrentEvidence(db, checker, divergent.id, selection);
    assert.deepEqual(firstEvidencePage.summary, { total: '251', matched: '0', missing: '0', mismatched: '1',
      unexpected: '250', filteredCount: '250' });
    const secondEvidencePage = await readOpeningStockCurrentEvidence(db, checker, divergent.id, { ...selection, cursor: firstEvidencePage.nextCursor });
    const lastEvidencePage = await readOpeningStockCurrentEvidence(db, checker, divergent.id, { ...selection, cursor: secondEvidencePage.nextCursor });
    assert.deepEqual([firstEvidencePage.rows.length, secondEvidencePage.rows.length, lastEvidencePage.rows.length], [100, 100, 50]);
    assert.equal(lastEvidencePage.nextCursor, null);
    assert.equal(new Set([...firstEvidencePage.rows, ...secondEvidencePage.rows, ...lastEvidencePage.rows].map(row => row.sku)).size, 250);
    assert.deepEqual(lastEvidencePage.summary, firstEvidencePage.summary);
    const exact = await readOpeningStockCurrentEvidence(db, warehouse, divergent.id, { sku: 'C' });
    assert.deepEqual(exact.rows.map(row => [row.sku, row.expectedQuantity, row.actualQuantity, row.result]), [['C', '6', '7', 'MISMATCHED']]);
    assert.equal(exact.summary.filteredCount, '1');
    assert.equal(exact.causeCounts, undefined);
    assert.equal(exact.rows[0].causes, undefined);
    const diagnosed = await readOpeningStockCurrentEvidence(db, checker, divergent.id,
      { diagnostics: '1', result: 'MISMATCHED', cause: 'MULTIPLE_MOVEMENTS', limit: '1' });
    assert.deepEqual(diagnosed.causeCounts, { MULTIPLE_MOVEMENTS: '1', QUANTITY_MISMATCH: '1', UNEXPECTED_MOVEMENT: '250' });
    assert.equal(diagnosed.summary.filteredCount, '1');
    assert.equal(diagnosed.filters.cause, 'MULTIPLE_MOVEMENTS');
    assert.deepEqual(diagnosed.rows.map(row => [row.sku, row.causes]), [['C', ['MULTIPLE_MOVEMENTS', 'QUANTITY_MISMATCH']]]);
    const excess = await readOpeningStockCurrentEvidence(db, checker, divergent.id, { direction: 'EXCESS', limit: '1' });
    assert.equal(excess.filters.direction, 'EXCESS');
    assert.deepEqual(excess.directionCounts, { shortage: '0', excess: '251', balanced: '0' });
    assert.equal(excess.summary.filteredCount, '251');
    assert.deepEqual(excess.rows.map(row => [row.sku, row.quantityDelta, row.direction]), [['C', '1', 'EXCESS']]);
    const nextExcess = await readOpeningStockCurrentEvidence(db, checker, divergent.id,
      { direction: 'EXCESS', limit: '1', cursor: excess.nextCursor });
    assert.deepEqual(nextExcess.directionCounts, excess.directionCounts);
    assert.equal(nextExcess.rows[0].expectedQuantity, null);
    assert.equal(nextExcess.rows[0].quantityDelta, nextExcess.rows[0].actualQuantity);
    const noMatches = await readOpeningStockCurrentEvidence(db, checker, divergent.id, { sku: 'C', cause: 'UNEXPECTED_MOVEMENT' });
    assert.deepEqual(noMatches.rows, []);
    assert.deepEqual(noMatches.causeCounts, diagnosed.causeCounts);
    await assert.rejects(readOpeningStockCurrentEvidence(db, checker, divergent.id, { cause: 'INVALID' }),
      { code: 'INVALID_OPENING_STOCK_EVIDENCE_CAUSE' });
    await assert.rejects(readOpeningStockCurrentEvidence(db, checker, divergent.id, { direction: 'INVALID' }),
      { code: 'INVALID_OPENING_STOCK_EVIDENCE_DIRECTION' });
    await assert.rejects(readOpeningStockCurrentEvidence(db, { ...checker, branchId: 'other' }, divergent.id),
      { code: 'OPENING_STOCK_BATCH_NOT_FOUND' });
    await assert.rejects(readOpeningStockCurrentEvidence(db, { ...checker, role: 'requester' }, divergent.id),
      { code: 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED' });
    await assert.rejects(readOpeningStockCurrentEvidence(db, checker, divergent.id, { limit: '101' }),
      { code: 'INVALID_OPENING_STOCK_EVIDENCE_LIMIT' });
    await db.query(`UPDATE erp_stock_movement SET reserved_delta = 1
      WHERE company_id = 'co' AND branch_id = 'main' AND source_type = 'opening_stock' AND source_id = $1 AND sku = 'C'`, [divergent.id]);
    const reserved = await readOpeningStockCurrentEvidence(db, checker, divergent.id, { cause: 'RESERVATION_MISMATCH' });
    assert.deepEqual(reserved.rows.map(row => [row.sku, row.reservedDelta, row.causes]),
      [['C', '2', ['MULTIPLE_MOVEMENTS', 'QUANTITY_MISMATCH', 'RESERVATION_MISMATCH']]]);
    await db.query(`UPDATE erp_stock_movement SET on_hand_delta = 3
      WHERE company_id = 'co' AND branch_id = 'main' AND source_type = 'opening_stock' AND source_id = $1 AND sku = 'C'`, [divergent.id]);
    const balanced = await readOpeningStockCurrentEvidence(db, checker, divergent.id,
      { direction: 'BALANCED', cause: 'RESERVATION_MISMATCH' });
    assert.deepEqual(balanced.rows.map(row => [row.sku, row.result, row.quantityDelta]), [['C', 'MISMATCHED', '0']]);
    await db.query(`DELETE FROM erp_stock_movement
      WHERE company_id = 'co' AND branch_id = 'main' AND source_type = 'opening_stock' AND source_id = $1 AND sku = 'C'`, [divergent.id]);
    const missing = await readOpeningStockCurrentEvidence(db, checker, divergent.id,
      { cause: 'MISSING_MOVEMENT', direction: 'SHORTAGE' });
    assert.deepEqual(missing.rows.map(row => [row.sku, row.result, row.quantityDelta, row.causes]),
      [['C', 'MISSING', '-6', ['MISSING_MOVEMENT']]]);

    const [oldest, latest, future] = Array.from({ length: 3 }, () => randomUUID());
    await transaction(db, async client => {
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      await client.query(`INSERT INTO erp_opening_stock_reconciliation
        (id, company_id, branch_id, batch_id, reference, cutoff_date, rows, difference_count,
          rows_truncated, evidence_reference, reason, created_by, created_at)
        SELECT fixture.id, 'co', 'main', $4, 'RECORTE', '2000-01-01', $5, 0,
          false, 'CONTAGEM-RECORTE', 'Conferência registrada', 'warehouse', fixture.created_at
        FROM (VALUES ($1::uuid, TIMESTAMPTZ '2000-01-01 00:00:00+00'),
          ($2::uuid, TIMESTAMPTZ '2000-01-01 23:59:59.999999+00'),
          ($3::uuid, TIMESTAMPTZ '2000-01-02 00:00:00+00')) fixture(id, created_at)`,
      [oldest, latest, future, applied.id, JSON.stringify(captured.rows)]);
      await client.query(`INSERT INTO erp_opening_stock_reconciliation_review
        (reconciliation_id, created_by, status, review_reason, reviewed_by, reviewed_at)
        VALUES ($1, 'warehouse', 'APPROVED', 'Parecer posterior ao corte', 'checker', '2000-01-02T00:00:00Z')`, [latest]);

      const selection = { asOf: '2000-01-01', status: 'PENDING', limit: '1' };
      const first = await listOpeningStockReconciliations(client, checker, undefined, selection);
      assert.equal(first.total, '2');
      assert.deepEqual(first.reconciliations.map(item => [item.id, item.status, item.reviewedAt, item.reviewedBy, item.reviewReason]),
        [[latest, 'PENDING', null, null, null]]);
      const second = await exportOpeningStockReconciliationQueue(client, checker, { ...selection, cursor: first.nextCursor });
      assert.deepEqual(second.filters, { ...selection, limit: 1, cursor: latest });
      assert.equal(second.total, '2');
      assert.deepEqual(second.reconciliations.map(item => item.id), [oldest]);
      assert.equal(second.nextCursor, null);
      const approvedAtCut = await listOpeningStockReconciliations(client, checker, undefined,
        { ...selection, asOf: '2000-01-02', status: 'APPROVED' });
      assert.equal(approvedAtCut.total, '1');
      assert.equal(approvedAtCut.reconciliations[0].reviewReason, 'Parecer posterior ao corte');
      await assert.rejects(listOpeningStockReconciliations(client, checker, undefined, { ...selection, cursor: future }),
        { code: 'INVALID_OPENING_STOCK_RECONCILIATION_CURSOR' });
      assert.equal((await listOpeningStockReconciliations(client, { ...checker, branchId: 'other' }, undefined, selection)).total, '0');
      await assert.rejects(listOpeningStockReconciliations(client, checker, undefined, { asOf: '2000-02-30' }),
        { code: 'INVALID_OPENING_STOCK_RECONCILIATION_AS_OF' });
    });
  });
});
