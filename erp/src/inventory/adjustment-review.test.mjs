import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { readInventoryAdjustmentCostSources } from './adjustment-cost-sources.mjs';
import { inspectInventoryAdjustmentAccountingCycle, inspectInventoryAdjustmentPostingEvidence, inspectInventoryAdjustmentValuationReadiness,
  listInventoryPostingDrafts, reverseInventoryAdjustmentPosting } from './adjustment-posting-evidence.mjs';
import { createInventoryAdjustmentPostingRule, listInventoryAdjustmentPostingRules,
  reviewInventoryAdjustmentPostingRule } from './adjustment-posting-rules.mjs';
import { exportInventoryAdjustmentDossier, exportInventoryAdjustmentReview, listInventoryAdjustmentReview,
  previewInventoryAdjustmentPosting, previewInventoryAdjustmentValuation } from './adjustment-review.mjs';
import { createInventoryAdjustmentBasisWithdrawal, createInventoryAdjustmentValuationBasis, exportInventoryAdjustmentValuationBasis,
  listInventoryAdjustmentValuationBases, reviewInventoryAdjustmentBasisWithdrawal,
  reviewInventoryAdjustmentValuationBasis } from './adjustment-valuation-basis.mjs';
import { createInventoryAdjustmentValuationReconciliation, exportInventoryAdjustmentValuationReconciliationQueue,
  getInventoryAdjustmentValuationReconciliationDossier, listInventoryAdjustmentValuationReconciliationQueue, listInventoryAdjustmentValuationReconciliations,
  reviewInventoryAdjustmentValuationReconciliation } from './adjustment-valuation-reconciliation.mjs';

const actor = { companyId: 'test', branchId: 'main', role: 'controller' };
const url = process.env.ERP_TEST_DATABASE_URL;

test('conferência de ajustes valida acesso e recorte antes da consulta', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  await assert.rejects(listInventoryAdjustmentReview(db, { ...actor, role: 'warehouse' }), { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  await assert.rejects(exportInventoryAdjustmentReview(db, { ...actor, role: 'warehouse' }), { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  await assert.rejects(exportInventoryAdjustmentDossier(db, { ...actor, role: 'warehouse' }, 'invalido'), { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  await assert.rejects(exportInventoryAdjustmentDossier(db, actor, 'invalido'), { code: 'INVALID_INVENTORY_ADJUSTMENT_ID' });
  await assert.rejects(listInventoryPostingDrafts(db, actor, { currency: 'brl' }), { code: 'INVALID_INVENTORY_POSTING_DRAFT_CURRENCY' });
  for (const filters of [{ minAmountMinor: '1' }, { currency: 'BRL', minAmountMinor: 1 },
    { currency: 'BRL', maxAmountMinor: '0\n' }, { currency: 'BRL', minAmountMinor: '2', maxAmountMinor: '1' }]) {
    await assert.rejects(listInventoryPostingDrafts(db, actor, filters), { code: 'INVALID_INVENTORY_POSTING_DRAFT_AMOUNT_RANGE' });
  }
  for (const filters of [{ reviewedFrom: '2025-02-29' }, { reviewedTo: ['2025-12-02'] },
    { reviewedFrom: '2025-12-02', reviewedTo: '2025-12-01' }, { reviewedTo: '2025-12-02', decision: 'PENDING' },
    { reviewedFrom: '2025-12-02', minPendingDays: '0' }]) {
    await assert.rejects(listInventoryPostingDrafts(db, actor, filters), { code: 'INVALID_INVENTORY_POSTING_DRAFT_REVIEW_WINDOW' });
  }
  for (const filters of [{ from: '2026-02-30' }, { from: '2026-12-20', to: '2026-12-19' }, { sku: '\0SKU' }, { limit: '101' }, { status: 'INVALID' }]) {
    await assert.rejects(listInventoryAdjustmentReview(db, actor, filters), { code: 'INVALID_INVENTORY_ADJUSTMENT_FILTERS' });
    await assert.rejects(exportInventoryAdjustmentReview(db, actor, filters), { code: 'INVALID_INVENTORY_ADJUSTMENT_FILTERS' });
  }
  const reviewer = { ...actor, id: 'reviewer' };
  const denied = { ...reviewer, role: 'warehouse' };
  await assert.rejects(listInventoryAdjustmentValuationReconciliationQueue(db, denied), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_DENIED' });
  await assert.rejects(exportInventoryAdjustmentValuationReconciliationQueue(db, denied), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_DENIED' });
  for (const [filters, suffix] of [
    [{ status: 'INVALID' }, 'STATUS'], [{ sku: '\0SKU' }, 'SKU'], [{ limit: '101' }, 'LIMIT'],
    [{ cursor: '9223372036854775808' }, 'CURSOR'], [{ cursor: ['1'] }, 'CURSOR'], [{ comparison: ['MATCHED'] }, 'COMPARISON'],
    [{ mismatch: ['AMOUNT'] }, 'MISMATCH'], [{ mismatch: 'constructor' }, 'MISMATCH'], [{ trace: 'INVALID' }, 'TRACE'],
    [{ direction: ['SHORTAGE'] }, 'DIRECTION'], [{ direction: 'INVALID' }, 'DIRECTION'],
    [{ currency: ['BRL'] }, 'CURRENCY'], [{ currency: 'BR12' }, 'CURRENCY'],
    [{ minVarianceMinor: '1' }, 'VARIANCE_RANGE'],
    [{ currency: 'BRL', minVarianceMinor: '-1' }, 'VARIANCE_RANGE'],
    [{ currency: 'BRL', maxVarianceMinor: ['0'] }, 'VARIANCE_RANGE'],
    [{ currency: 'BRL', minVarianceMinor: '9007199254740992', maxVarianceMinor: '9007199254740991' }, 'VARIANCE_RANGE'],
    [{ createdFrom: '2025-02-29' }, 'DATES'], [{ createdTo: ['2025-12-02'] }, 'DATES'],
    [{ createdFrom: '2025-12-02', createdTo: '2025-12-01' }, 'DATES'],
    [{ reviewedFrom: '2025-02-29' }, 'REVIEW_DATES'], [{ reviewedTo: ['2025-12-02'] }, 'REVIEW_DATES'],
    [{ reviewedFrom: '2025-12-02', reviewedTo: '2025-12-01' }, 'REVIEW_DATES'],
    [{ reviewAsOf: ['2025-12-02'] }, 'REVIEW_DATE'], [{ reviewAsOf: '2025-02-29' }, 'REVIEW_DATE'],
    [{ reviewAgeBand: 'INVALID' }, 'REVIEW_AGE_BAND'], [{ reviewAgeBand: ['DAYS_0_TO_2'] }, 'REVIEW_AGE_BAND'],
  ]) {
    await assert.rejects(listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, filters),
      { code: `INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_${suffix}` });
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
  await assert.rejects(previewInventoryAdjustmentPosting(db, { ...actor, role: 'warehouse' }, id),
    { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
  await assert.rejects(previewInventoryAdjustmentPosting(db, actor, 'contagem'),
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
    '../fiscal/006-incoming-nfe.sql',
    '../accounting/009-chart-of-accounts.sql', './007-inventory-counts.sql', './112-inventory-adjustment-review.sql',
    './179-inventory-adjustment-posting-rules.sql', './180-inventory-adjustment-valuation-basis.sql',
    './182-inventory-adjustment-valuation-reconciliations.sql', './184-inventory-adjustment-valuation-reconciliation-queue.sql',
    './211-inventory-valuation-resubmission.sql', './212-inventory-basis-receipt-source.sql', './216-inventory-valuation-basis-withdrawal.sql',
    './221-inventory-posting-evidence-records.sql', './227-inventory-posting-evidence-review.sql',
    './232-inventory-adjustment-official-valuation.sql', './233-inventory-adjustment-postings.sql',
    './234-inventory-adjustment-posting-reversals.sql']) {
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
  const surplusTrace = await count('2026-12-20T02:59:59Z', 13, [['9007199254740995', 3]]);
  const trace = await count('2026-12-20T03:00:00Z', 8, [['9007199254740996', -2], ['9007199254740997', 7, 0, 'ABC-01', { ...actor, branchId: 'other' }]]);
  await t.test('fila de minutas usa os limites UTC e respeita o corte e a seleção da última versão', async () => {
    async function draft(countId, recordedAt, reviewedAt, decision) {
      const id = randomUUID();
      const report = { countId, status: 'DOCUMENTARY_READY', officialValuation: 'PENDING',
        postingDraft: { period: '2004-01', currency: 'BRL', amountMinor: '100' } };
      await db.query(`INSERT INTO erp_inventory_posting_evidence_record (id, count_id, report, reason, recorded_by, recorded_at)
        VALUES ($1, $2, $3, 'Minuta de teste', 'author', $4)`, [id, countId, report, recordedAt]);
      await db.query(`INSERT INTO erp_inventory_posting_evidence_review (evidence_id, decision, reason, reviewed_by, reviewed_at)
        VALUES ($1, $2, 'Parecer de teste', 'reviewer', $3)`, [id, decision, reviewedAt]);
      return id;
    }
    const approved = await draft(trace, '2004-01-02T00:00:00Z', '2004-01-03T00:00:00Z', 'APPROVED');
    const rejected = await draft(surplusTrace, '2004-01-02T01:00:00Z', '2004-01-03T23:59:59.999999Z', 'REJECTED');
    const nextApproved = await draft(trace, '2004-01-03T12:00:00Z', '2004-01-04T00:00:00Z', 'APPROVED');
    const window = { reviewedFrom: '2004-01-03', reviewedTo: '2004-01-03', amountSummary: '1', limit: 1 };
    const first = await listInventoryPostingDrafts(db, actor, window);
    assert.deepEqual(first.records.map(row => row.id), [rejected]);
    assert.deepEqual(first.summary, { pending: '0', approved: '1', rejected: '1' });
    assert.equal(first.draftAmountTotals.length, 2);
    const next = await listInventoryPostingDrafts(db, actor, { ...window, cursor: first.nextCursor });
    assert.deepEqual(next.records.map(row => row.id), [approved]);
    assert.deepEqual(next.summary, first.summary);
    assert.deepEqual(next.draftAmountTotals, first.draftAmountTotals);
    const latest = await listInventoryPostingDrafts(db, actor, { ...window, latest: '1', asOf: '2004-01-03' });
    assert.deepEqual(latest.records.map(row => row.id), [rejected]);
    assert.deepEqual(latest.summary, { pending: '0', approved: '0', rejected: '1' });
    assert.deepEqual((await listInventoryPostingDrafts(db, actor, { ...window, asOf: '2004-01-02' })).records, []);
    const approvalCutoff = await listInventoryPostingDrafts(db, actor, { ...window, latest: 'APPROVED', asOf: '2004-01-03' });
    assert.deepEqual(approvalCutoff.records.map(row => row.id), [approved]);
    assert.deepEqual(approvalCutoff.draftAmountTotals, [{ currency: 'BRL', decision: 'APPROVED', draftCount: '1', amountMinor: '100' }]);
    const currentApproval = await listInventoryPostingDrafts(db, actor, {
      latest: 'APPROVED', period: '2004-01', validity: '1', draftValidity: 'OUTDATED',
    });
    assert.deepEqual(currentApproval.records.map(row => row.id), [nextApproved]);
    assert.deepEqual(currentApproval.validitySummary, { current: 0, outdated: 1, matched: 1 });
    const filteredPage = await listInventoryPostingDrafts(db, actor, { ...window, validity: '1', draftValidity: 'CURRENT' });
    assert.deepEqual(filteredPage.records, []);
    assert.deepEqual(filteredPage.validitySummary, { current: 0, outdated: 1, matched: 0 });
    assert.equal(filteredPage.nextCursor, rejected);
    assert.deepEqual((await listInventoryPostingDrafts(db, actor, { ...window, validity: '1', draftValidity: 'CURRENT',
      cursor: filteredPage.nextCursor })).validitySummary, filteredPage.validitySummary);
    await assert.rejects(listInventoryPostingDrafts(db, actor, { latest: 'APPROVED', decision: 'REJECTED' }),
      { code: 'INVALID_INVENTORY_POSTING_DRAFT_DECISION' });
    await assert.rejects(listInventoryPostingDrafts(db, actor, { draftValidity: 'CURRENT' }),
      { code: 'INVALID_INVENTORY_POSTING_DRAFT_VALIDITY_FILTER' });
  });
  await t.test('referências de custo conferem recebimento e razão no corte da contagem', async () => {
    const purchaseId = randomUUID();
    const remotePurchaseId = randomUUID();
    const line = { sku: 'ABC-01', quantity: 3, unitPriceMinor: 120, totalMinor: 360 };
    const receipt = (id, occurredAt, item = line, status = 'RECORDED') => ({
      id, status, occurredAt, items: [item], totalMinor: 360, journalId: `J-${id}`,
    });
    const confirmed = receipt('R-1', '2026-12-20T03:00:00Z');
    const missing = receipt('R-2', '2026-12-20T02:30:00Z');
    const divergent = receipt('R-3', '2026-12-20T02:00:00Z');
    const incomplete = receipt('R-4', '2026-12-20T01:30:00Z', { ...line, unitPriceMinor: undefined });
    const future = receipt('R-5', '2026-12-20T03:00:00.001Z');
    const reversed = receipt('R-6', '2026-12-20T03:00:00Z', line, 'REVERSED');
    const differentSku = receipt('R-7', '2026-12-20T03:00:00Z', { ...line, sku: 'XYZ-02' });
    await db.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
      VALUES ($1, 'test', 'main', $2), ($3, 'test', 'other', $4)`,
    [purchaseId, { currency: 'BRL', receipts: [future, confirmed, missing, divergent, incomplete, reversed, differentSku] },
      remotePurchaseId, { currency: 'BRL', receipts: [confirmed] }]);
    async function post(receipt, amount) {
      const { rows: [journal] } = await db.query(`INSERT INTO erp_ledger_entry
        (company_id, branch_id, period, module, document_id, source_entry_id, source_type, source_reference, currency, occurred_at)
        VALUES ('test', 'main', '2026-12-01', 'purchase', $1, $2, 'receipt', $3, 'BRL', $4) RETURNING id::text`,
      [purchaseId, receipt.journalId, receipt.id, receipt.occurredAt]);
      await db.query(`INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
        VALUES ($1, 1, 'INVENTORY', $2, 0), ($1, 2, 'RECEIPT_CLEARING', 0, $2)`, [journal.id, amount]);
      return journal.id;
    }
    const entryId = await post(confirmed, 360);
    const divergentId = await post(divergent, 359);
    const report = await readInventoryAdjustmentCostSources(db, actor, trace);
    assert.equal(report.mode, 'PURCHASE_RECEIPT_REFERENCE');
    assert.equal(report.quantityDelta, '-2');
    assert.equal(report.truncated, false);
    assert.deepEqual(report.references.map(row => [row.receiptId, row.entryId, row.status, row.indicativeValueMinor]), [
      ['R-1', entryId, 'CONFIRMED_REFERENCE', '-240'], ['R-2', null, 'MISSING_LEDGER', null],
      ['R-3', divergentId, 'LEDGER_MISMATCH', null], ['R-4', null, 'INCOMPLETE_RECEIPT', null],
    ]);
    assert.deepEqual(report.references[0], { purchaseId, receiptId: 'R-1', occurredAt: confirmed.occurredAt,
      currency: 'BRL', entryId, status: 'CONFIRMED_REFERENCE', receivedQuantity: '3', unitPriceMinor: '120',
      receiptLineTotalMinor: '360', indicativeValueMinor: '-240' });
    assert.deepEqual((await readInventoryAdjustmentCostSources(db, actor, trace, { purchaseId })).references, report.references);
    assert.deepEqual((await readInventoryAdjustmentCostSources(db, actor, trace, { purchaseId: remotePurchaseId })).references, []);
    const history = await readInventoryAdjustmentCostSources(db, actor, trace, { purchaseId, currency: 'BRL', includeReversed: '1' });
    assert.equal(history.currency, 'BRL');
    assert.equal(history.includeReversed, true);
    assert.deepEqual(history.references.map(row => [row.receiptId, row.status, row.indicativeValueMinor]), [
      ['R-1', 'CONFIRMED_REFERENCE', '-240'], ['R-6', 'REVERSED_REFERENCE', null], ['R-2', 'MISSING_LEDGER', null],
      ['R-3', 'LEDGER_MISMATCH', null], ['R-4', 'INCOMPLETE_RECEIPT', null],
    ]);
    assert.deepEqual((await readInventoryAdjustmentCostSources(db, actor, trace, { purchaseId, currency: 'USD' })).references, []);
    const selection = { purchaseId, receiptId: 'R-4', receivedFrom: '2026-12-20', receivedTo: '2026-12-20' };
    const selected = await readInventoryAdjustmentCostSources(db, actor, trace, selection);
    assert.deepEqual(selected.references, report.references.filter(row => row.receiptId === selection.receiptId));
    assert.deepEqual(Object.fromEntries(Object.keys(selection).map(key => [key, selected[key]])), selection);
    assert.deepEqual((await readInventoryAdjustmentCostSources(db, actor, trace, { ...selection, receivedFrom: undefined,
      receivedTo: '2026-12-19' })).references, []);
    assert.deepEqual((await readInventoryAdjustmentCostSources(db, actor, trace, { ...selection, receiptId: 'R-5' })).references, []);
    await assert.rejects(readInventoryAdjustmentCostSources(db, actor, trace, { receiptId: ' R-4' }),
      { code: 'INVALID_INVENTORY_COST_SOURCE_RECEIPT' });
    await assert.rejects(readInventoryAdjustmentCostSources(db, actor, trace, { ...selection, receivedFrom: '2026-12-21' }),
      { code: 'INVALID_INVENTORY_COST_SOURCE_DATE_RANGE' });
    await assert.rejects(readInventoryAdjustmentCostSources(db, actor, trace, { currency: 'brl' }),
      { code: 'INVALID_INVENTORY_COST_SOURCE_CURRENCY' });
    await assert.rejects(readInventoryAdjustmentCostSources(db, actor, trace, { includeReversed: '0' }),
      { code: 'INVALID_INVENTORY_COST_SOURCE_HISTORY' });
    await assert.rejects(readInventoryAdjustmentCostSources(db, { ...actor, role: 'warehouse' }, trace),
      { code: 'INVENTORY_ADJUSTMENT_ACCESS_DENIED' });
    const rollbackFixture = new Error('Encerrar cenário de referência sem alterar as demais bases da contagem');
    await assert.rejects(transaction(db, async client => {
      const manager = { ...actor, role: 'accounting_manager', id: 'cost-manager' };
      const reviewer = { ...actor, id: 'cost-reviewer' };
      const propose = (receiptId, sourcePurchaseId = purchaseId, overrides = {}) =>
        createInventoryAdjustmentValuationBasis(client, manager, trace, {
          receiptSource: { purchaseId: sourcePurchaseId, receiptId }, reason: 'Origem de custo conferida', ...overrides,
        });
      for (const receiptId of ['R-2', 'R-3', 'R-4', 'R-5', 'R-6', 'R-7']) {
        await assert.rejects(propose(receiptId), { code: 'INVENTORY_COST_SOURCE_NOT_CONFIRMED' });
      }
      await assert.rejects(propose('R-1', remotePurchaseId), { code: 'INVENTORY_COST_SOURCE_NOT_CONFIRMED' });
      await assert.rejects(propose('R-1', purchaseId, { unitCostMinor: '121' }), { code: 'INVENTORY_ADJUSTMENT_BASIS_MIXED_SOURCE' });
      const basis = await propose('R-1');
      assert.deepEqual(basis.receiptSource, { purchaseId, receiptId: 'R-1', entryId });
      assert.equal(basis.unitCostMinor, '120');
      assert.equal(basis.valueDeltaMinor, '-240');
      await client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1',
        [purchaseId, { currency: 'BRL', receipts: [{ ...confirmed, status: 'REVERSED' }] }]);
      const decide = decision => reviewInventoryAdjustmentValuationBasis(client, reviewer, trace, basis.id,
        { decision, reason: 'Recebimento posteriormente estornado' });
      await assert.rejects(decide('approve'), { code: 'INVENTORY_COST_SOURCE_NOT_CONFIRMED' });
      assert.equal((await decide('reject')).status, 'REJECTED');
      const historical = await exportInventoryAdjustmentValuationBasis(client, reviewer, trace, basis.id);
      assert.deepEqual(historical.basis.receiptSource, basis.receiptSource);
      assert.equal(historical.basis.receiptSourceStatus, 'REVERSED_REFERENCE');

      const setReceipt = receipt => client.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1',
        [purchaseId, { currency: 'BRL', receipts: receipt ? [receipt] : [] }]);
      await setReceipt(confirmed);
      const pending = await propose('R-1');
      const approved = await reviewInventoryAdjustmentValuationBasis(client, reviewer, trace, pending.id,
        { decision: 'approve', reason: 'Evidência conferida' });
      const readApproval = async () => (await listInventoryAdjustmentValuationBases(client, reviewer, trace))
        .bases.find(item => item.id === approved.id);
      const requestWithdrawal = () => createInventoryAdjustmentBasisWithdrawal(client, manager, trace, approved.id,
        { reason: 'Referência do recebimento perdeu vigência' });
      assert.equal((await readApproval()).receiptSourceStatus, 'CONFIRMED_REFERENCE');
      await assert.rejects(requestWithdrawal(), { code: 'INVENTORY_ADJUSTMENT_BASIS_SOURCE_STILL_VALID' });
      const declare = () => createInventoryAdjustmentValuationReconciliation(client, manager, trace, {
        valuationReference: 'VAL-CUSTO-VINCULADO', movementId: approved.movementId, currency: approved.currency,
        quantityDelta: approved.quantityDelta, valueDeltaMinor: approved.valueDeltaMinor, reason: 'Referência verificada',
      });
      const declaration = await declare();
      const decideDeclaration = decision => reviewInventoryAdjustmentValuationReconciliation(client, reviewer, trace, declaration.id,
        { decision, reason: 'Verificação independente da referência' });
      await setReceipt({ ...confirmed, items: [{ ...line, quantity: 4, unitPriceMinor: 90 }] });
      assert.equal((await readApproval()).receiptSourceStatus, 'CHANGED_REFERENCE');
      await assert.rejects(decideDeclaration('approve'), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_SOURCE_CHANGED' });
      await setReceipt({ ...confirmed, items: [{ ...line, unitPriceMinor: undefined }] });
      assert.equal((await readApproval()).receiptSourceStatus, 'INCOMPLETE_RECEIPT');
      await setReceipt({ ...confirmed, journalId: 'LANCAMENTO-AUSENTE' });
      assert.equal((await readApproval()).receiptSourceStatus, 'MISSING_LEDGER');
      await setReceipt(null);
      assert.equal((await readApproval()).receiptSourceStatus, 'MISSING_RECEIPT');
      await setReceipt({ ...confirmed, status: 'REVERSED' });
      const afterReversal = await readApproval();
      assert.equal(afterReversal.receiptSourceStatus, 'REVERSED_REFERENCE');
      assert.equal(afterReversal.status, 'APPROVED');
      const dossier = await exportInventoryAdjustmentValuationBasis(client, reviewer, trace, approved.id);
      assert.equal(dossier.basis.receiptSourceStatus, 'REVERSED_REFERENCE');
      await assert.rejects(decideDeclaration('approve'), { code: 'INVENTORY_COST_SOURCE_NOT_CONFIRMED' });
      const withdrawal = await requestWithdrawal();
      const staleEvidence = await inspectInventoryAdjustmentPostingEvidence(client, reviewer, trace);
      assert.equal(staleEvidence.status, 'BLOCKED');
      assert.equal(staleEvidence.basis.receiptSourceStatus, 'REVERSED_REFERENCE');
      assert.equal(staleEvidence.pendingWithdrawalId, withdrawal.id);
      assert.ok(staleEvidence.blockers.includes('RECEIPT_SOURCE_UNCONFIRMED'));
      assert.ok(staleEvidence.blockers.includes('BASIS_WITHDRAWAL_PENDING'));
      const valuationReadiness = await inspectInventoryAdjustmentValuationReadiness(client, reviewer, trace);
      assert.equal(valuationReadiness.status, 'BLOCKED');
      assert.equal(valuationReadiness.basis.receiptSourceStatus, 'REVERSED_REFERENCE');
      assert.ok(valuationReadiness.blockers.includes('RECEIPT_SOURCE_UNCONFIRMED'));
      assert.ok(valuationReadiness.blockers.includes('APPROVED_POSTING_DRAFT_OUTDATED'));
      const valuationSelection = { valuationAction: '1' };
      const detailedValuationReadiness = await inspectInventoryAdjustmentValuationReadiness(client, reviewer, trace, valuationSelection);
      assert.deepEqual(detailedValuationReadiness, { ...valuationReadiness, valuationAction: {
        allowed: false, blocker: 'INVENTORY_OFFICIAL_VALUATION_NOT_READY',
      } });
      const managerReadiness = await inspectInventoryAdjustmentValuationReadiness(client, manager, trace, valuationSelection);
      assert.deepEqual(managerReadiness.valuationAction, { allowed: false, blocker: 'INVENTORY_OFFICIAL_VALUATION_ACCESS_DENIED' });
      const decideWithdrawal = (request = withdrawal, decision = 'approve', by = reviewer) =>
        reviewInventoryAdjustmentBasisWithdrawal(client, by, trace, approved.id, request.id, { decision, reason: 'Origem reavaliada' });
      await assert.rejects(requestWithdrawal(), { code: 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_EXISTS' });
      await assert.rejects(decideWithdrawal(withdrawal, 'approve', { ...reviewer, id: manager.id }),
        { code: 'INVENTORY_ADJUSTMENT_BASIS_SEGREGATION' });
      await assert.rejects(decideWithdrawal(), { code: 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_RECONCILIATION_PENDING' });
      assert.equal((await decideDeclaration('reject')).status, 'REJECTED');
      await assert.rejects(declare(), { code: 'INVENTORY_COST_SOURCE_NOT_CONFIRMED' });
      await setReceipt(confirmed);
      await assert.rejects(decideWithdrawal(), { code: 'INVENTORY_ADJUSTMENT_BASIS_SOURCE_STILL_VALID' });
      assert.equal((await decideWithdrawal(withdrawal, 'reject')).status, 'REJECTED');
      const reconciled = await declare();
      const reconciliationInput = { decision: 'approve', reason: 'Referência vigente no momento do parecer' };
      assert.equal((await reviewInventoryAdjustmentValuationReconciliation(client, reviewer, trace, reconciled.id, reconciliationInput)).status, 'APPROVED');
      await setReceipt({ ...confirmed, status: 'REVERSED' });
      const accepted = await decideWithdrawal(await requestWithdrawal());
      assert.equal(accepted.reviewSourceStatus, 'REVERSED_REFERENCE');
      const withdrawnDossier = await exportInventoryAdjustmentValuationBasis(client, reviewer, trace, approved.id);
      assert.equal(withdrawnDossier.basis.status, 'WITHDRAWN');
      assert.equal(withdrawnDossier.basis.reviewedBy, approved.reviewedBy);
      assert.deepEqual(withdrawnDossier.withdrawals.map(entry => entry.status), ['APPROVED', 'REJECTED']);
      const replacement = await createInventoryAdjustmentValuationBasis(client, manager, trace,
        { currency: 'BRL', unitCostMinor: '130', evidenceReference: 'NOVA-ORIGEM', reason: 'Evidência substituta' });
      assert.equal(replacement.status, 'PENDING');
      assert.equal(replacement.valueDeltaMinor, '-260');
      await reviewInventoryAdjustmentValuationBasis(client, reviewer, trace, replacement.id,
        { decision: 'approve', reason: 'Nova fonte verificada' });
      const newReconciliation = await createInventoryAdjustmentValuationReconciliation(client, manager, trace, {
        valuationReference: 'NOVA-VAL-CUSTO', movementId: replacement.movementId, currency: replacement.currency,
        quantityDelta: replacement.quantityDelta, valueDeltaMinor: replacement.valueDeltaMinor, reason: 'Evidência substituta',
      });
      assert.equal(newReconciliation.basisId, replacement.id);
      const historicalReconciliation = (await listInventoryAdjustmentValuationReconciliations(client, reviewer, trace))
        .reconciliations.find(item => item.id === reconciled.id);
      assert.equal(historicalReconciliation.status, 'APPROVED');
      throw rollbackFixture;
    }), error => error === rollbackFixture);
  });
  const noDifference = await count('2026-12-20T08:00:00Z', 10);
  const noAdjustmentEvidence = await inspectInventoryAdjustmentPostingEvidence(db, actor, noDifference);
  assert.equal(noAdjustmentEvidence.status, 'NOT_REQUIRED');
  assert.equal(noAdjustmentEvidence.officialValuation, 'NOT_REQUIRED');
  const noValuation = await inspectInventoryAdjustmentValuationReadiness(db, actor, noDifference);
  assert.equal(noValuation.status, 'NOT_REQUIRED');
  assert.deepEqual(noValuation.blockers, []);
  assert.deepEqual((await inspectInventoryAdjustmentValuationReadiness(db, { ...actor, id: 'reviewer' }, noDifference, { valuationAction: '1' })).valuationAction,
    { allowed: false, blocker: 'INVENTORY_OFFICIAL_VALUATION_NOT_READY' });
  await assert.rejects(inspectInventoryAdjustmentValuationReadiness(db, actor, noDifference, { valuationAction: '0' }),
    { code: 'INVALID_INVENTORY_OFFICIAL_VALUATION_ACTION' });
  const missingEvidence = await inspectInventoryAdjustmentPostingEvidence(db, actor, trace);
  assert.equal(missingEvidence.status, 'BLOCKED');
  assert.ok(missingEvidence.blockers.includes('DOCUMENTARY_BASIS_REQUIRED'));
  const missing = await count('2026-12-20T09:00:00Z', 12);
  const diverging = await count('2026-12-20T10:00:00Z', 11, [['9007199254740998', 1, 0, 'XYZ-02']]);
  await count('2026-12-21T03:00:00Z', 10);
  await count('2026-12-20T14:00:00Z', 13, [], { ...actor, companyId: 'foreign' });
  await count('2026-12-20T15:00:00Z', 13, [], actor, 'ABC-01', 'REJECTED');

  const filters = { from: '2026-12-20', to: '2026-12-20' };
  const report = await listInventoryAdjustmentReview(db, { ...actor, role: 'accounting_manager' }, filters);
  assert.equal(report.timeZone, 'America/Sao_Paulo');
  assert.deepEqual(report.valuationImpact, [{ period: '2026-12', currency: null, adjustmentCount: '1',
    documentedCount: '0', reconciledCount: '0', shortageMinor: '0', surplusMinor: '0', netMinor: '0' }]);
  assert.deepEqual(report.adjustments.map(row => [row.countId, row.status, row.valuationStatus, row.expectedDelta]), [
    [diverging, 'DIVERGENT', 'PENDING_COST_BASIS', '1'], [missing, 'MISSING_MOVEMENT', 'PENDING_COST_BASIS', '2'],
    [noDifference, 'ZERO_DIFFERENCE', 'NOT_REQUIRED', '0'], [trace, 'TRACE_CONFIRMED', 'PENDING_COST_BASIS', '-2'],
  ]);
  assert.deepEqual(report.adjustments.at(-1).movements.map(row => [row.id, row.onHandDelta]), [['9007199254740996', '-2']]);
  assert.equal(report.adjustments.at(-1).movementCount, '1');
  assert.deepEqual(report.workflow, [
    { reviewStep: 'NO_ADJUSTMENT', count: '1' },
    { reviewStep: 'REVIEW_POSTING_RULE', count: '1' },
    { reviewStep: 'VERIFY_MOVEMENT', count: '2' },
  ]);
  const workflowSelection = { ...filters, reviewStep: 'REVIEW_POSTING_RULE', limit: '1' };
  const byStep = await listInventoryAdjustmentReview(db, actor, workflowSelection);
  assert.deepEqual(byStep.adjustments.map(row => [row.countId, row.reviewStep]), [[trace, 'REVIEW_POSTING_RULE']]);
  assert.equal(byStep.summary.total, '1');
  assert.deepEqual(byStep.workflow, report.workflow);
  assert.equal(byStep.nextCursor, null);
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, workflowSelection), { schemaVersion: 1, ...byStep });
  await assert.rejects(listInventoryAdjustmentReview(null, actor, { reviewStep: 'UNKNOWN' }), { code: 'INVALID_INVENTORY_ADJUSTMENT_REVIEW_STEP' });
  assert.deepEqual(report.adjustments.at(-1).postingReadiness, {
    status: 'BLOCKED', period: '2026-12', periodStatus: 'OPEN', blockers: ['STOCK_VALUATION_REQUIRED', 'POSTING_RULE_REQUIRED'],
    rule: null, valuationBasis: null, valuationReconciliation: null,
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
    status: 'NOT_REQUIRED', period: '2026-12', periodStatus: 'OPEN', blockers: [], rule: null, valuationBasis: null, valuationReconciliation: null,
  });
  for (const row of report.adjustments.filter(row => [missing, diverging].includes(row.countId))) {
    assert.deepEqual(row.postingReadiness.blockers, ['PHYSICAL_TRACE_UNCONFIRMED', 'STOCK_VALUATION_REQUIRED', 'POSTING_RULE_REQUIRED']);
  }
  const page = await listInventoryAdjustmentReview(db, actor, { ...filters, sku: 'ABC-01', limit: '1' });
  assert.equal(page.truncated, true);
  assert.deepEqual(page.adjustments.map(row => row.countId), [diverging]);
  assert.deepEqual(page.summary, { total: '4', zeroDifference: '1', missingMovement: '1', traceConfirmed: '1', divergent: '1' });
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, { ...filters, sku: 'ABC-01', limit: '1' }), { schemaVersion: 1, ...page });
  const earlierCount = await count('2026-12-22T10:00:00.123455Z', 10, [], actor, 'XYZ-02');
  const equalCounts = await Promise.all([
    count('2026-12-22T10:00:00.123456Z', 10, [], actor, 'XYZ-02'),
    count('2026-12-22T10:00:00.123456Z', 10, [], actor, 'XYZ-02'),
  ]);
  const tieFilters = { from: '2026-12-22', to: '2026-12-22', sku: 'XYZ-02', status: 'ZERO_DIFFERENCE', limit: 1 };
  const tiedFirst = await listInventoryAdjustmentReview(db, actor, tieFilters);
  const tiedSecondFilters = { ...tieFilters, cursor: tiedFirst.nextCursor };
  const tiedSecond = await listInventoryAdjustmentReview(db, actor, tiedSecondFilters);
  const tiedLast = await listInventoryAdjustmentReview(db, actor, { ...tieFilters, cursor: tiedSecond.nextCursor });
  assert.deepEqual([tiedFirst, tiedSecond, tiedLast].map(item => item.adjustments[0].countId),
    [...equalCounts.sort().reverse(), earlierCount]);
  for (const item of [tiedFirst, tiedSecond, tiedLast]) {
    assert.equal(item.summary.total, '3');
    assert.equal(Object.hasOwn(item.adjustments[0], 'cursorAt'), false);
  }
  assert.match(tiedFirst.nextCursor, /\.123456Z\|/);
  assert.equal(tiedLast.nextCursor, null);
  assert.equal(tiedLast.truncated, false);
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, tiedSecondFilters), { schemaVersion: 1, ...tiedSecond });
  for (const cursor of ['inválido', `2026-02-30T10:00:00.123456Z|${earlierCount}`, ['inválido']]) {
    await assert.rejects(listInventoryAdjustmentReview(null, actor, { ...tieFilters, cursor }), { code: 'INVALID_INVENTORY_ADJUSTMENT_CURSOR' });
  }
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
    rule: null, valuationBasis: null, valuationReconciliation: null,
  });
  const pastPreview = await previewInventoryAdjustmentValuation(db, lisbon, closed.countId, { currency: 'EUR', unitCostMinor: '199' });
  assert.equal(pastPreview.valueDeltaMinor, '597');
  assert.deepEqual(pastPreview.adjustment.postingReadiness, closed.postingReadiness);
  await count('2026-10-14T01:00:00Z', 12, [['9007199254741000', 2]]);
  const { adjustments: [unregistered] } = await listInventoryAdjustmentReview(db, actor, { from: '2026-10-13', to: '2026-10-14' });
  assert.equal(unregistered.postingReadiness.period, '2026-10');
  assert.equal(unregistered.postingReadiness.periodStatus, 'PERIOD_MISSING');
  const exactCountFilters = { countId: unregistered.countId.toUpperCase(), periodStatus: 'PERIOD_MISSING', period: '2026-10' };
  const exactCount = await listInventoryAdjustmentReview(db, actor, exactCountFilters);
  assert.deepEqual(exactCount.adjustments, [unregistered]);
  assert.deepEqual([exactCount.countId, exactCount.from, exactCount.to, exactCount.nextCursor], [unregistered.countId, null, null, null]);
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, exactCountFilters), { schemaVersion: 1, ...exactCount });
  assert.deepEqual(await exportInventoryAdjustmentDossier(db, actor, exactCountFilters.countId),
    { schemaVersion: 1, adjustment: unregistered });
  await assert.rejects(exportInventoryAdjustmentDossier(db, lisbon, exactCountFilters.countId), { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
  assert.deepEqual((await listInventoryAdjustmentReview(db, actor, { ...exactCountFilters, from: '2026-10-15' })).adjustments, []);
  assert.deepEqual((await listInventoryAdjustmentReview(db, actor, { ...exactCountFilters, to: '2026-10-12' })).adjustments, []);
  assert.deepEqual((await listInventoryAdjustmentReview(db, lisbon, exactCountFilters)).adjustments, []);
  await assert.rejects(listInventoryAdjustmentReview(null, actor, { countId: 'invalido' }), { code: 'INVALID_INVENTORY_ADJUSTMENT_ID' });
  assert.ok(unregistered.postingReadiness.blockers.includes('ACCOUNTING_PERIOD_MISSING'));

  const external = { ...actor, companyId: 'foreign' };
  const { adjustments: [withoutPolicy] } = await listInventoryAdjustmentReview(db, external, filters);
  assert.equal(withoutPolicy.postingReadiness.period, null);
  assert.equal(withoutPolicy.postingReadiness.periodStatus, 'POLICY_MISSING');
  assert.ok(withoutPolicy.postingReadiness.blockers.includes('ACCOUNTING_POLICY_MISSING'));

  const calendarFilters = { from: '2026-10-13', to: '2026-12-20', limit: 1 };
  const openFilters = { ...calendarFilters, periodStatus: 'OPEN', status: 'TRACE_CONFIRMED' };
  const openPage = await listInventoryAdjustmentReview(db, actor, openFilters);
  assert.equal(openPage.periodStatus, 'OPEN');
  assert.deepEqual(openPage.adjustments.map(row => row.countId), [trace]);
  assert.equal(openPage.summary.total, '2');
  assert.equal(openPage.summary.traceConfirmed, '2');
  const openNextFilters = { ...openFilters, cursor: openPage.nextCursor };
  const openNext = await listInventoryAdjustmentReview(db, actor, openNextFilters);
  assert.deepEqual(openNext.adjustments.map(row => row.countId), [surplusTrace]);
  assert.deepEqual(openNext.summary, openPage.summary);
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, openNextFilters), { schemaVersion: 1, ...openNext });
  for (const [scope, periodStatus, expected] of [[lisbon, 'CLOSED', closed], [actor, 'PERIOD_MISSING', unregistered],
    [external, 'POLICY_MISSING', withoutPolicy]]) {
    const scoped = await listInventoryAdjustmentReview(db, scope, { ...calendarFilters, periodStatus });
    assert.equal(scoped.summary.total, '1');
    assert.deepEqual(scoped.adjustments.map(row => row.countId), [expected.countId]);
  }
  await assert.rejects(listInventoryAdjustmentReview(null, actor, { periodStatus: 'BLOCKED' }),
    { code: 'INVALID_INVENTORY_ADJUSTMENT_PERIOD_STATUS' });
  const calendarMonth = { period: '2026-11', periodStatus: 'CLOSED', status: 'TRACE_CONFIRMED', limit: 1 };
  const closedMonth = await listInventoryAdjustmentReview(db, lisbon, calendarMonth);
  assert.equal(closedMonth.period, '2026-11');
  assert.equal(closedMonth.to, '2026-12-01');
  assert.deepEqual(closedMonth.adjustments.map(row => row.countId), [closed.countId]);
  assert.equal(closedMonth.summary.total, '1');
  assert.deepEqual(await exportInventoryAdjustmentReview(db, lisbon, calendarMonth), { schemaVersion: 1, ...closedMonth });
  assert.deepEqual((await listInventoryAdjustmentReview(db, lisbon, { period: '2026-12' })).adjustments, []);
  assert.deepEqual((await listInventoryAdjustmentReview(db, lisbon,
    { ...calendarMonth, from: '2026-11-15', to: '2026-11-30' })).adjustments, []);
  assert.deepEqual((await listInventoryAdjustmentReview(db, external, { period: '2026-12' })).adjustments, []);
  const openMonthFilters = { period: '2026-12', periodStatus: 'OPEN', status: 'TRACE_CONFIRMED', limit: 1 };
  const openMonth = await listInventoryAdjustmentReview(db, actor, openMonthFilters);
  const nextMonthFilters = { ...openMonthFilters, from: openMonth.from, to: openMonth.to, cursor: openMonth.nextCursor };
  const openMonthNext = await listInventoryAdjustmentReview(db, actor, nextMonthFilters);
  assert.deepEqual(openMonthNext.adjustments.map(row => row.countId), [surplusTrace]);
  assert.deepEqual(openMonthNext.summary, openMonth.summary);
  assert.deepEqual(await exportInventoryAdjustmentReview(db, actor, nextMonthFilters), { schemaVersion: 1, ...openMonthNext });
  for (const period of ['0000-01', '2026-13', '2026-1', ['2026-12']]) {
    await assert.rejects(listInventoryAdjustmentReview(null, actor, { period }), { code: 'INVALID_INVENTORY_ADJUSTMENT_PERIOD' });
  }

  await t.test('regras independentes por direção só habilitam contas vigentes da filial', async () => {
    await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES
      ('test', 'STOCK', 'Estoque', 'ASSET', true), ('test', 'LOSS', 'Perdas', 'EXPENSE', true),
      ('test', 'LOSS2', 'Perdas revisadas', 'EXPENSE', true), ('test', 'GAIN', 'Sobras', 'REVENUE', true),
      ('foreign', 'FOREIGN', 'Despesa externa', 'EXPENSE', true)`);
    const manager = { ...actor, id: 'manager', role: 'accounting_manager' };
    const reviewer = { ...actor, id: 'reviewer' };
    const shortage = { direction: 'SHORTAGE', debitAccount: 'LOSS', creditAccount: 'STOCK', reason: 'Ajuste físico aprovado' };
    const approve = { decision: 'approve', reason: 'Contas conferidas' };
    const create = (input, by = manager) => transaction(db, client => createInventoryAdjustmentPostingRule(client, by, input));
    const review = (id, input = approve, by = reviewer) =>
      transaction(db, client => reviewInventoryAdjustmentPostingRule(client, by, id, input));
    const diagnostic = async () => (await listInventoryAdjustmentReview(db, actor, { ...filters, status: 'TRACE_CONFIRMED' }))
      .adjustments.find(row => row.countId === trace).postingReadiness;
    await assert.rejects(create(shortage, reviewer), { code: 'INVENTORY_ADJUSTMENT_RULE_DENIED' });
    for (const debitAccount of ['GAIN', 'FOREIGN']) {
      await assert.rejects(create({ ...shortage, debitAccount }), { code: 'INVENTORY_ADJUSTMENT_RULE_INVALID_ACCOUNTS' });
    }
    const surplus = await create({ ...shortage, direction: 'SURPLUS', debitAccount: 'STOCK', creditAccount: 'GAIN' });
    await review(surplus.id);
    const first = await create(shortage);
    assert.equal(first.status, 'PENDING');
    assert.equal((await diagnostic()).rule, null);
    await assert.rejects(create(shortage), { code: 'INVENTORY_ADJUSTMENT_RULE_PENDING' });
    await assert.rejects(review(first.id, approve, { ...reviewer, id: manager.id }), { code: 'INVENTORY_ADJUSTMENT_RULE_SEGREGATION' });
    await assert.rejects(review(first.id, approve, { ...reviewer, branchId: 'other' }), { code: 'INVENTORY_ADJUSTMENT_RULE_NOT_FOUND' });
    const results = await Promise.allSettled([review(first.id), review(first.id)]);
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(results.find(row => row.status === 'rejected').reason.code, 'INVENTORY_ADJUSTMENT_RULE_REVIEWED');
    const { rule, blockers } = await diagnostic();
    assert.equal(rule.id, first.id);
    assert.equal(rule.reviewedBy, reviewer.id);
    assert.deepEqual(blockers, ['STOCK_VALUATION_REQUIRED']);
    await assert.rejects(previewInventoryAdjustmentPosting(db, actor, trace),
      { code: 'INVENTORY_ADJUSTMENT_POSTING_BASIS_REQUIRED' });
    const rejected = await create({ ...shortage, debitAccount: 'LOSS2' });
    await review(rejected.id, { decision: 'reject', reason: 'Conta incorreta para a operação' });
    assert.equal((await diagnostic()).rule.id, first.id);
    const revised = await create({ ...shortage, debitAccount: 'LOSS2' });
    await review(revised.id);
    assert.equal((await diagnostic()).rule.debitAccount, 'LOSS2');
    const { rules, truncated } = await listInventoryAdjustmentPostingRules(db, reviewer, { direction: 'SHORTAGE', status: 'APPROVED' });
    assert.deepEqual(rules.map(row => row.id), [revised.id, first.id]);
    assert.equal(truncated, false);
    assert.deepEqual(await listInventoryAdjustmentPostingRules(db, { ...reviewer, branchId: 'other' }), { rules: [], truncated: false });
    await db.query(`UPDATE erp_chart_account SET active = false WHERE company_id = 'test' AND code = 'LOSS2'`);
    assert.equal((await diagnostic()).rule, null);
    assert.ok((await diagnostic()).blockers.includes('POSTING_RULE_REQUIRED'));
    await assert.rejects(db.query('DELETE FROM erp_inventory_adjustment_posting_rule WHERE id = $1', [first.id]), { code: '55000' });
  });

  await t.test('base documental preserva valores exatos e exige rastreio e revisão independente', async basisTest => {
    const manager = { ...actor, id: 'manager', role: 'accounting_manager' };
    const reviewer = { ...actor, id: 'reviewer' };
    const input = { ...assumptions, evidenceReference: 'CUSTO-EXTERNO-01', reason: 'Base documental da diferença' };
    const approve = { decision: 'approve', reason: 'Evidência conferida' };
    const create = (countId = trace, by = manager) =>
      transaction(db, client => createInventoryAdjustmentValuationBasis(client, by, countId, input));
    const review = (id, decision = approve, by = reviewer) =>
      transaction(db, client => reviewInventoryAdjustmentValuationBasis(client, by, trace, id, decision));
    await assert.rejects(create(trace, reviewer), { code: 'INVENTORY_ADJUSTMENT_BASIS_DENIED' });
    await assert.rejects(create(trace, { ...manager, branchId: 'other' }), { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
    await assert.rejects(create(missing), { code: 'INVENTORY_ADJUSTMENT_TRACE_REQUIRED' });
    await assert.rejects(listInventoryAdjustmentValuationBases(db, { ...reviewer, companyId: 'foreign' }, trace),
      { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
    const rejected = await create();
    await review(rejected.id, { ...approve, decision: 'reject' });
    const proposed = await create();
    assert.equal((await listInventoryAdjustmentReview(db, actor, { countId: trace })).adjustments[0].reviewStep,
      'REVIEW_POSTING_RULE');
    assert.equal(proposed.valueDeltaMinor, '-18014398509481986');
    assert.equal(proposed.movementId, '9007199254740996');
    const pendingBasis = await exportInventoryAdjustmentValuationBasis(db, reviewer, trace, proposed.id);
    assert.deepEqual(pendingBasis, {
      schemaVersion: 1,
      basis: proposed,
      currentTrace: { status: 'TRACE_CONFIRMED', movementId: proposed.movementId, movementConfirmed: true },
    });
    const rejectedBasis = await exportInventoryAdjustmentValuationBasis(db, manager, trace, rejected.id);
    assert.equal(rejectedBasis.basis.status, 'REJECTED');
    assert.equal(rejectedBasis.basis.reviewedBy, reviewer.id);
    await assert.rejects(exportInventoryAdjustmentValuationBasis(db, { ...reviewer, branchId: 'other' }, trace, proposed.id),
      { code: 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND' });
    await assert.rejects(exportInventoryAdjustmentValuationBasis(db, { ...reviewer, companyId: 'foreign' }, trace, proposed.id),
      { code: 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND' });
    await assert.rejects(exportInventoryAdjustmentValuationBasis(db, { ...reviewer, role: 'warehouse' }, trace, proposed.id),
      { code: 'INVENTORY_ADJUSTMENT_BASIS_DENIED' });
    await assert.rejects(exportInventoryAdjustmentValuationBasis(db, reviewer, missing, proposed.id),
      { code: 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND' });
    await assert.rejects(create(), { code: 'INVENTORY_ADJUSTMENT_BASIS_EXISTS' });
    await assert.rejects(review(proposed.id, approve, { ...reviewer, id: manager.id }), { code: 'INVENTORY_ADJUSTMENT_BASIS_SEGREGATION' });
    const decisions = await Promise.allSettled([review(proposed.id), review(proposed.id)]);
    assert.equal(decisions.find(item => item.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(decisions.find(item => item.status === 'rejected').reason.code, 'INVENTORY_ADJUSTMENT_BASIS_REVIEWED');
    assert.deepEqual((await listInventoryAdjustmentValuationBases(db, reviewer, trace)).bases.map(row => [row.id, row.status]),
      [[proposed.id, 'APPROVED'], [rejected.id, 'REJECTED']]);
    const diagnostic = async () => (await listInventoryAdjustmentReview(db, actor, filters)).adjustments.find(row => row.countId === trace);
    let row = await diagnostic();
    assert.equal(row.reviewStep, 'REVIEW_POSTING_RULE');
    assert.equal(row.valuationStatus, 'DOCUMENTED_COST_BASIS');
    assert.equal(row.postingReadiness.valuationBasis.id, proposed.id);
    assert.ok(row.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
    await basisTest.test('confere declaração exata por movimento sem liberar o lançamento', async () => {
      await db.query(`SELECT setval(pg_get_serial_sequence('erp_inventory_adjustment_valuation_reconciliation', 'sequence'),
        9007199254740995, false)`);
      const evidence = { valuationReference: 'VAL-EXTERNA-17', reason: 'Conferência da referência declarada',
        currency: proposed.currency, movementId: proposed.movementId, quantityDelta: proposed.quantityDelta,
        valueDeltaMinor: proposed.valueDeltaMinor };
      const register = (claim, by = manager) => transaction(db,
        client => createInventoryAdjustmentValuationReconciliation(client, by, trace, claim));
      const decide = (id, decision = approve, by = reviewer) => transaction(db,
        client => reviewInventoryAdjustmentValuationReconciliation(client, by, trace, id, decision));
      await assert.rejects(register(evidence, reviewer), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_DENIED' });
      await assert.rejects(register(evidence, { ...manager, branchId: 'other' }), { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
      await assert.rejects(register({ ...evidence, valueDeltaMinor: 1 }), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_INPUT' });
      await db.query("ALTER TABLE erp_inventory_adjustment_valuation_reconciliation ALTER COLUMN created_at SET DEFAULT timestamptz '2025-12-02 02:59:59.999+00'");
      const divergent = await register({ ...evidence, valuationReference: 'VAL-EXTERNA-%_17', movementId: '1',
        currency: 'EUR', quantityDelta: '-3', valueDeltaMinor: '-1' });
      assert.deepEqual(divergent.mismatches, ['MOVEMENT', 'CURRENCY', 'QUANTITY', 'AMOUNT']);
      await assert.rejects(register({ ...evidence, supersedesId: divergent.id }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_PREDECESSOR' });
      await assert.rejects(decide(divergent.id), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_MISMATCH' });
      await decide(divergent.id, { ...approve, decision: 'reject' });
      await db.query("ALTER TABLE erp_inventory_adjustment_valuation_reconciliation ALTER COLUMN created_at SET DEFAULT timestamptz '2025-12-02 03:00:00+00'");
      await assert.rejects(register({ ...evidence, supersedesId: randomUUID() }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND' });
      const submissions = await Promise.allSettled([
        register({ ...evidence, supersedesId: divergent.id }),
        register({ ...evidence, supersedesId: divergent.id }),
      ]);
      const matching = submissions.find(result => result.status === 'fulfilled').value;
      assert.equal(submissions.find(result => result.status === 'rejected').reason.code,
        'INVENTORY_ADJUSTMENT_RECONCILIATION_EXISTS');
      assert.equal(matching.supersedesId, divergent.id);
      await db.query('ALTER TABLE erp_inventory_adjustment_valuation_reconciliation ALTER COLUMN created_at SET DEFAULT clock_timestamp()');
      assert.equal(matching.valueDeltaMinor, '-18014398509481986');
      assert.deepEqual(matching.mismatches, []);
      await assert.rejects(register(evidence), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_EXISTS' });
      await assert.rejects(decide(matching.id, approve, { ...reviewer, id: manager.id }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_SEGREGATION' });
      const decidedOnly = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { reviewedFrom: '2025-12-01' });
      assert.deepEqual(decidedOnly.reconciliations.map(row => row.id), [divergent.id]);
      assert.equal(decidedOnly.summary.total, '1');
      const historicalFilters = { asOf: '2025-12-01', status: 'PENDING', limit: 1 };
      const historical = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, historicalFilters);
      assert.equal(historical.timeZone, 'America/Sao_Paulo');
      assert.equal(historical.pendingAging.asOf, historicalFilters.asOf);
      assert.equal(historical.pendingAging.days0To2, '1');
      assert.equal(historical.summary.total, '1');
      assert.deepEqual(historical.reconciliations.map(row => [row.id, row.status, row.reviewedAt, row.reviewAgeDays]),
        [[divergent.id, 'PENDING', null, 0]]);
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, reviewer, historicalFilters),
        { schemaVersion: 1, ...historical });
      const atOriginalCutoff = await getInventoryAdjustmentValuationReconciliationDossier(db, reviewer, trace, divergent.id,
        { asOf: historicalFilters.asOf });
      assert.equal(atOriginalCutoff.timeZone, 'America/Sao_Paulo');
      assert.equal(atOriginalCutoff.reconciliation.status, 'PENDING');
      assert.equal(atOriginalCutoff.reconciliation.reviewedBy, null);
      assert.equal(atOriginalCutoff.reconciliation.reviewReason, null);
      assert.equal(atOriginalCutoff.reconciliation.supersededById, null);
      assert.deepEqual(atOriginalCutoff.reconciliation.mismatches, divergent.mismatches);
      const countAtCutoff = await listInventoryAdjustmentValuationReconciliations(db, reviewer, trace, { asOf: historicalFilters.asOf });
      assert.equal(countAtCutoff.asOf, historicalFilters.asOf);
      assert.equal(countAtCutoff.timeZone, atOriginalCutoff.timeZone);
      assert.equal(countAtCutoff.truncated, false);
      assert.deepEqual(countAtCutoff.reconciliations.map(row => ({ ...row, createdAt: new Date(row.createdAt) })),
        [atOriginalCutoff.reconciliation]);
      await assert.rejects(listInventoryAdjustmentValuationReconciliations(null, reviewer, trace, { asOf: '2025-02-29' }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_CUTOFF' });
      await assert.rejects(getInventoryAdjustmentValuationReconciliationDossier(db, reviewer, trace, matching.id, { asOf: historicalFilters.asOf }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND' });
      const secondDay = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { asOf: '2025-12-02', status: 'PENDING' });
      assert.deepEqual(secondDay.reconciliations.map(row => row.id), [matching.id, divergent.id]);
      const secondDayCount = await listInventoryAdjustmentValuationReconciliations(db, reviewer, trace, { asOf: '2025-12-02' });
      assert.deepEqual(secondDayCount.reconciliations.map(row => [row.id, row.status, row.supersededById]),
        [[matching.id, 'PENDING', null], [divergent.id, 'PENDING', matching.id]]);
      const historicalReviewed = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer,
        { ...historicalFilters, status: 'REJECTED', reviewedFrom: '2025-12-01' });
      assert.equal(historicalReviewed.summary.total, '0');
      await assert.rejects(listInventoryAdjustmentValuationReconciliationQueue(null, reviewer, { asOf: '2025-02-29' }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_CUTOFF' });
      const readAging = asOf => listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { reviewAsOf: asOf, limit: 1 });
      const ages = [
        ['2025-12-01', null, 'createdAfter', 'CREATED_AFTER'],
        ['2025-12-02', 0, 'days0To2', 'DAYS_0_TO_2'],
        ['2025-12-04', 2, 'days0To2', 'DAYS_0_TO_2'],
        ['2025-12-05', 3, 'days3To7', 'DAYS_3_TO_7'],
        ['2025-12-09', 7, 'days3To7', 'DAYS_3_TO_7'],
        ['2025-12-10', 8, 'days8OrMore', 'DAYS_8_OR_MORE'],
      ];
      for (const [asOf, days, bucket, reviewAgeBand] of ages) {
        const pending = await readAging(asOf);
        assert.equal(pending.reconciliations[0].reviewAgeDays, days);
        assert.deepEqual(pending.pendingAging, { asOf, timeZone: 'America/Sao_Paulo', days0To2: '0', days3To7: '0',
          days8OrMore: '0', createdAfter: '0', [bucket]: '1' });
        const bandFilters = { reviewAsOf: asOf, reviewAgeBand, limit: 1 };
        const bandPage = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, bandFilters);
        assert.deepEqual(bandPage.reconciliations, pending.reconciliations);
        assert.deepEqual(bandPage.pendingAging, pending.pendingAging);
        assert.equal(bandPage.summary.total, '1');
        assert.equal(bandPage.totalsByCurrency[0].reconciliationCount, '1');
        assert.equal(bandPage.nextCursor, null);
      }
      const emptyBandFilters = { reviewAsOf: '2025-12-10', reviewAgeBand: 'DAYS_0_TO_2', limit: 1 };
      const emptyBand = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, emptyBandFilters);
      assert.deepEqual(emptyBand.reconciliations, []);
      assert.equal(emptyBand.summary.total, '0');
      assert.deepEqual(emptyBand.totalsByCurrency, []);
      assert.equal(emptyBand.pendingAging.days8OrMore, '1');
      assert.equal(emptyBand.filters.reviewAgeBand, 'DAYS_0_TO_2');
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, reviewer, emptyBandFilters),
        { schemaVersion: 1, ...emptyBand });
      const agingPage = await readAging('2025-12-10');
      const olderPage = { reviewAsOf: '2025-12-10', cursor: agingPage.nextCursor, limit: 1 };
      const agingExport = await exportInventoryAdjustmentValuationReconciliationQueue(db, reviewer, olderPage);
      assert.equal(agingExport.reconciliations[0].id, divergent.id);
      assert.equal(agingExport.reconciliations[0].reviewAgeDays, null);
      assert.deepEqual(agingExport.pendingAging, agingPage.pendingAging);
      assert.equal(agingExport.filters.reviewAsOf, olderPage.reviewAsOf);
      const reviewed = await decide(matching.id);
      assert.equal(reviewed.status, 'APPROVED');
      const readDossier = (id, by = reviewer, countId = trace) => transaction(db,
        client => getInventoryAdjustmentValuationReconciliationDossier(client, by, countId, id), { consistentSnapshot: true });
      const dossier = await readDossier(matching.id);
      assert.equal(dossier.schemaVersion, 1);
      assert.equal(dossier.valuationBasis.id, proposed.id);
      assert.equal(dossier.valuationBasis.evidenceReference, proposed.evidenceReference);
      assert.equal(dossier.valuationBasis.reviewedBy, reviewer.id);
      assert.equal(dossier.reconciliation.reviewedBy, reviewer.id);
      assert.equal(dossier.reconciliation.supersedesId, divergent.id);
      assert.deepEqual(dossier.comparison, [
        { field: 'MOVEMENT', declared: '9007199254740996', documented: '9007199254740996', matches: true },
        { field: 'CURRENCY', declared: 'BRL', documented: 'BRL', matches: true },
        { field: 'QUANTITY', declared: '-2', documented: '-2', matches: true },
        { field: 'AMOUNT', declared: '-18014398509481986', documented: '-18014398509481986', matches: true },
      ]);
      assert.deepEqual(dossier.currentTrace, { status: 'TRACE_CONFIRMED', movementConfirmed: true });
      assert.equal(dossier.postingReadiness.status, 'BLOCKED');
      assert.ok(dossier.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
      const rejectedDossier = await readDossier(divergent.id, manager);
      assert.equal(rejectedDossier.reconciliation.status, 'REJECTED');
      assert.equal(rejectedDossier.reconciliation.supersededById, matching.id);
      assert.deepEqual(rejectedDossier.comparison.map(({ field, matches }) => [field, matches]),
        divergent.mismatches.map(field => [field, false]));
      assert.deepEqual(rejectedDossier.currentTrace, { status: 'TRACE_CONFIRMED', movementConfirmed: false });
      await assert.rejects(readDossier(matching.id, { ...reviewer, role: 'warehouse' }),
        { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_DENIED' });
      for (const [by, countId] of [[{ ...reviewer, branchId: 'other' }, trace], [{ ...reviewer, companyId: 'foreign' }, trace], [reviewer, missing]]) {
        await assert.rejects(readDossier(matching.id, by, countId), { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND' });
      }
      await assert.rejects(db.query('DELETE FROM erp_inventory_adjustment_valuation_reconciliation WHERE id = $1', [matching.id]),
        { code: '55000' });
      await assert.rejects(listInventoryAdjustmentValuationReconciliations(db, { ...reviewer, companyId: 'foreign' }, trace),
        { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
      assert.deepEqual((await listInventoryAdjustmentValuationReconciliations(db, reviewer, trace)).reconciliations.map(entry =>
        [entry.status, entry.mismatches]), [['APPROVED', []], ['REJECTED', divergent.mismatches]]);
      const queue = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { limit: '1', sku: ' ABC-01 ' });
      const { rows: [{ sequence }] } = await db.query(
        'SELECT sequence::text FROM erp_inventory_adjustment_valuation_reconciliation WHERE id = $1', [matching.id]);
      assert.ok(BigInt(sequence) > BigInt(Number.MAX_SAFE_INTEGER));
      const eachMismatch = { MOVEMENT: '1', CURRENCY: '1', QUANTITY: '1', AMOUNT: '1' };
      const noMismatch = { MOVEMENT: '0', CURRENCY: '0', QUANTITY: '0', AMOUNT: '0' };
      assert.deepEqual(queue, {
        reconciliations: [{
          id: matching.id, countId: trace, sku: 'ABC-01', valuationReference: matching.valuationReference, status: 'APPROVED',
          reviewAgeDays: null,
          amountVarianceMinor: '0',
          mismatches: [], createdBy: manager.id, createdAt: matching.createdAt, reviewedAt: reviewed.reviewedAt,
          declared: { movementId: matching.movementId, currency: 'BRL', quantityDelta: '-2', valueDeltaMinor: '-18014398509481986' },
          documented: { movementId: matching.movementId, currency: 'BRL', quantityDelta: '-2', valueDeltaMinor: '-18014398509481986' },
          currentTrace: { status: 'TRACE_CONFIRMED', movementConfirmed: true },
        }],
        summary: { total: '2', matched: '1', mismatched: '1', byMismatch: eachMismatch, traceConfirmed: '1', traceUnconfirmed: '1' },
        totalsByCurrency: [{ currency: 'BRL', reconciliationCount: '2', basisCount: '1', shortageMinor: '18014398509481986',
          surplusMinor: '0' }],
        varianceByCurrency: [{ currency: 'BRL', sameCurrencyCount: '1', differentCurrencyCount: '1',
          aboveDocumentedMinor: '0', belowDocumentedMinor: '0', netMinor: '0' }],
        pendingAging: { asOf: queue.pendingAging.asOf, timeZone: 'America/Sao_Paulo',
          days0To2: '0', days3To7: '0', days8OrMore: '0', createdAfter: '0' },
        filters: { status: null, sku: 'ABC-01', cursor: null, limit: 1 }, truncated: true, nextCursor: sequence,
      });
      const next = { limit: 1, sku: 'ABC-01', cursor: queue.nextCursor };
      const last = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, next);
      assert.deepEqual(last.reconciliations.map(entry => [entry.id, entry.mismatches]), [[divergent.id, divergent.mismatches]]);
      assert.deepEqual(last.reconciliations[0].declared, {
        movementId: divergent.movementId, currency: divergent.currency,
        quantityDelta: divergent.quantityDelta, valueDeltaMinor: divergent.valueDeltaMinor,
      });
      assert.deepEqual(last.reconciliations[0].documented, queue.reconciliations[0].documented);
      assert.equal(last.reconciliations[0].amountVarianceMinor, null);
      assert.deepEqual(last.reconciliations[0].currentTrace, { status: 'TRACE_CONFIRMED', movementConfirmed: false });
      assert.deepEqual(last.summary, queue.summary);
      assert.deepEqual(last.totalsByCurrency, queue.totalsByCurrency);
      assert.deepEqual(last.varianceByCurrency, queue.varianceByCurrency);
      const zeroVariance = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, {
        sku: 'ABC-01', currency: 'BRL', maxVarianceMinor: '0',
      });
      assert.deepEqual(zeroVariance.reconciliations.map(entry => entry.id), [matching.id]);
      assert.equal(zeroVariance.summary.total, '1');
      assert.equal(zeroVariance.varianceByCurrency[0].differentCurrencyCount, '0');
      assert.equal(last.truncated, false);
      assert.equal(last.nextCursor, null);
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, next), { schemaVersion: 1, ...last });
      const filtered = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { sku: 'ABC-01', status: 'REJECTED', limit: 1 });
      assert.deepEqual(filtered.reconciliations, last.reconciliations);
      assert.deepEqual(filtered.summary, { total: '1', matched: '0', mismatched: '1', byMismatch: eachMismatch,
        traceConfirmed: '0', traceUnconfirmed: '1' });
      assert.deepEqual(filtered.totalsByCurrency, [{ ...queue.totalsByCurrency[0], reconciliationCount: '1' }]);
      const referenceFilters = { reference: ' externa-%_ ', sku: 'ABC-01', currency: 'BRL', limit: 1 };
      const byReference = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, referenceFilters);
      assert.deepEqual(byReference.reconciliations, last.reconciliations);
      assert.deepEqual(byReference.summary, filtered.summary);
      assert.deepEqual(byReference.totalsByCurrency, filtered.totalsByCurrency);
      assert.equal(byReference.filters.reference, 'externa-%_');
      assert.equal(byReference.nextCursor, null);
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, referenceFilters),
        { schemaVersion: 1, ...byReference });
      const firstDay = { createdFrom: '2025-12-01', createdTo: '2025-12-01', limit: 1 };
      const inRange = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, firstDay);
      assert.deepEqual(inRange.reconciliations, last.reconciliations);
      assert.equal(inRange.summary.total, '1');
      assert.equal(inRange.totalsByCurrency[0].reconciliationCount, '1');
      assert.equal(inRange.nextCursor, null);
      assert.equal(inRange.timeZone, 'America/Sao_Paulo');
      assert.equal(inRange.filters.createdTo, firstDay.createdTo);
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, firstDay),
        { schemaVersion: 1, ...inRange });
      const later = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { createdFrom: '2025-12-02' });
      assert.deepEqual(later.reconciliations, queue.reconciliations);
      const reviewDate = new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(reviewed.reviewedAt);
      const reviewFilters = { reviewedFrom: reviewDate, reviewedTo: reviewDate, status: 'APPROVED', limit: 1 };
      const reviewedOnDay = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, reviewFilters);
      assert.deepEqual(reviewedOnDay.reconciliations, queue.reconciliations);
      assert.equal(reviewedOnDay.summary.total, '1');
      assert.equal(reviewedOnDay.timeZone, 'America/Sao_Paulo');
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, reviewFilters),
        { schemaVersion: 1, ...reviewedOnDay });
      const beforeReview = new Date(`${reviewDate}T00:00:00Z`);
      beforeReview.setUTCDate(beforeReview.getUTCDate() - 1);
      const priorReviews = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer,
        { reviewedTo: beforeReview.toISOString().slice(0, 10), status: 'APPROVED' });
      assert.equal(priorReviews.summary.total, '0');
      const overseas = await listInventoryAdjustmentValuationReconciliationQueue(db, { ...reviewer, branchId: 'other' }, firstDay);
      assert.equal(overseas.timeZone, 'Europe/Lisbon');
      assert.deepEqual(overseas.reconciliations, []);
      for (const reference of ['', ' '.repeat(2), 'A'.repeat(161), ['EXTERNA'], 'EXT\x00ERNA']) {
        await assert.rejects(listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { reference }),
          { code: 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_REFERENCE' });
      }
      const matched = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { comparison: 'MATCHED', limit: 1 });
      assert.deepEqual(matched.reconciliations, queue.reconciliations);
      assert.deepEqual(matched.summary, { total: '1', matched: '1', mismatched: '0', byMismatch: noMismatch,
        traceConfirmed: '1', traceUnconfirmed: '0' });
      assert.equal(matched.truncated, false);
      const mismatched = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { comparison: 'MISMATCHED', limit: 1 });
      assert.deepEqual(mismatched.reconciliations, last.reconciliations);
      assert.deepEqual(mismatched.summary, filtered.summary);
      assert.equal(mismatched.filters.comparison, 'MISMATCHED');
      assert.equal(mismatched.truncated, false);
      const amountFilters = { mismatch: 'AMOUNT', status: 'REJECTED', sku: 'ABC-01', limit: 1 };
      const amounts = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, amountFilters);
      assert.deepEqual(amounts.reconciliations, last.reconciliations);
      assert.deepEqual(amounts.summary, mismatched.summary);
      assert.equal(amounts.filters.mismatch, 'AMOUNT');
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, amountFilters),
        { schemaVersion: 1, ...amounts });
      const currencyFilters = { currency: ' brl ', direction: 'SHORTAGE', limit: 1 };
      const byCurrency = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, currencyFilters);
      assert.deepEqual(byCurrency.reconciliations, queue.reconciliations);
      assert.deepEqual(byCurrency.summary, queue.summary);
      assert.equal(byCurrency.filters.currency, 'BRL');
      assert.equal(byCurrency.nextCursor, queue.nextCursor);
      const currencyNext = { ...currencyFilters, cursor: byCurrency.nextCursor };
      const currencyLast = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, currencyNext);
      assert.deepEqual(currencyLast.reconciliations, last.reconciliations);
      assert.deepEqual(currencyLast.summary, byCurrency.summary);
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, currencyNext),
        { schemaVersion: 1, ...currencyLast });
      const wrongCurrency = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { currency: 'EUR' });
      assert.deepEqual(wrongCurrency.reconciliations, []);
      assert.equal(wrongCurrency.summary.total, '0');
      const afterMatch = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { comparison: 'MATCHED', cursor: queue.nextCursor });
      assert.deepEqual(afterMatch.reconciliations, []);
      assert.deepEqual(afterMatch.summary, matched.summary);
      const traceFilters = { trace: 'UNCONFIRMED', limit: 1 };
      const unconfirmed = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, traceFilters);
      assert.deepEqual(unconfirmed.reconciliations, last.reconciliations);
      assert.deepEqual(unconfirmed.summary, mismatched.summary);
      assert.equal(unconfirmed.filters.trace, 'UNCONFIRMED');
      assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, traceFilters),
        { schemaVersion: 1, ...unconfirmed });
      for (const [scope, filters] of [
        [reviewer, { sku: 'XYZ-02' }], [reviewer, { status: 'PENDING' }],
        [reviewer, { status: 'REJECTED', comparison: 'MATCHED' }],
        [reviewer, { comparison: 'MATCHED', mismatch: 'MOVEMENT' }],
        [reviewer, { comparison: 'MATCHED', trace: 'UNCONFIRMED' }],
        [reviewer, { reference: '%_17', status: 'APPROVED' }],
        [{ ...reviewer, branchId: 'other' }, referenceFilters],
        [{ ...reviewer, branchId: 'other' }, {}], [{ ...reviewer, companyId: 'foreign' }, {}],
      ]) {
        const empty = await listInventoryAdjustmentValuationReconciliationQueue(db, scope, filters);
        assert.deepEqual(empty.reconciliations, []);
        assert.deepEqual(empty.totalsByCurrency, []);
        assert.deepEqual(empty.varianceByCurrency, []);
        assert.deepEqual(empty.summary, { total: '0', matched: '0', mismatched: '0', byMismatch: noMismatch,
          traceConfirmed: '0', traceUnconfirmed: '0' });
      }
      const current = await diagnostic();
      assert.equal(current.postingReadiness.valuationReconciliation.id, matching.id);
      assert.ok(current.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
    });
    await assert.rejects(previewInventoryAdjustmentPosting(db, actor, trace),
      { code: 'INVENTORY_ADJUSTMENT_POSTING_RULE_REQUIRED' });
    await assert.rejects(previewInventoryAdjustmentPosting(db, { ...actor, branchId: 'other' }, trace),
      { code: 'INVENTORY_ADJUSTMENT_NOT_FOUND' });
    await assert.rejects(previewInventoryAdjustmentPosting(db, lisbon, closed.countId),
      { code: 'INVENTORY_ADJUSTMENT_POSTING_PERIOD_NOT_OPEN' });
    await db.query(`UPDATE erp_chart_account SET active = true WHERE company_id = 'test' AND code = 'LOSS2'`);
    const posting = await previewInventoryAdjustmentPosting(db, reviewer, trace);
    const postingEvidence = await inspectInventoryAdjustmentPostingEvidence(db, reviewer, trace);
    assert.equal(postingEvidence.status, 'BLOCKED');
    assert.ok(postingEvidence.blockers.includes('LEDGER_AMOUNT_OUT_OF_RANGE'));
    assert.equal(postingEvidence.officialValuation, 'PENDING');
    const manualCostReadiness = await inspectInventoryAdjustmentValuationReadiness(db, reviewer, trace);
    assert.equal(manualCostReadiness.basis.receiptSource, null);
    assert.ok(manualCostReadiness.blockers.includes('LEDGER_COST_SOURCE_REQUIRED'));
    assert.equal(posting.adjustment.reviewStep, 'REVIEW_POSTING_AMOUNT');
    assert.deepEqual(posting.adjustment.postingReadiness.ledgerAmount, {
      status: 'OUT_OF_RANGE', amountMinor: '18014398509481986', maxLineAmountMinor: '9007199254740991',
    });
    assert.ok(posting.adjustment.postingReadiness.blockers.includes('LEDGER_AMOUNT_OUT_OF_RANGE'));
    assert.deepEqual(posting, {
      schemaVersion: 1, mode: 'SCENARIO', status: 'BLOCKED', period: '2026-12', currency: 'BRL',
      amountMinor: '18014398509481986',
      lines: [
        { account: 'LOSS2', debitMinor: '18014398509481986', creditMinor: '0' },
        { account: 'STOCK', debitMinor: '0', creditMinor: '18014398509481986' },
      ],
      adjustment: await diagnostic(),
    });
    assert.equal((await listInventoryAdjustmentReview(db, actor, { countId: surplusTrace })).adjustments[0].reviewStep,
      'REVIEW_VALUATION_BASIS');
    const zero = await transaction(db, client => createInventoryAdjustmentValuationBasis(client, manager, surplusTrace,
      { ...input, unitCostMinor: '0' }));
    await transaction(db, client => reviewInventoryAdjustmentValuationBasis(client, reviewer, surplusTrace, zero.id, approve));
    const zeroPosting = await previewInventoryAdjustmentPosting(db, manager, surplusTrace);
    assert.ok((await inspectInventoryAdjustmentPostingEvidence(db, manager, surplusTrace)).blockers.includes('ZERO_DOCUMENTED_AMOUNT'));
    assert.equal(zeroPosting.adjustment.reviewStep, 'RECONCILE_VALUATION');
    assert.equal(zeroPosting.amountMinor, '0');
    assert.equal(zeroPosting.adjustment.postingReadiness.ledgerAmount.status, 'ZERO_VALUE');
    assert.deepEqual(zeroPosting.lines, []);
    assert.equal(zeroPosting.status, 'BLOCKED');
    const surplusDeclaration = await transaction(db, client => createInventoryAdjustmentValuationReconciliation(client, manager,
      surplusTrace, { valuationReference: 'VAL-SOBRA', reason: 'Conferência da sobra', movementId: zero.movementId,
        currency: zero.currency, quantityDelta: zero.quantityDelta, valueDeltaMinor: zero.valueDeltaMinor }));
    const shortage = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { direction: 'SHORTAGE', limit: 1 });
    assert.equal(shortage.reconciliations[0].countId, trace);
    assert.equal(shortage.summary.total, '2');
    assert.equal(shortage.truncated, true);
    const surplusFilters = { direction: 'SURPLUS', comparison: 'MATCHED', limit: 1 };
    const surplus = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, surplusFilters);
    assert.deepEqual(surplus.reconciliations.map(entry => entry.id), [surplusDeclaration.id]);
    assert.equal(surplus.summary.total, '1');
    assert.deepEqual(surplus.totalsByCurrency, [{ currency: 'BRL', reconciliationCount: '1', basisCount: '1',
      shortageMinor: '0', surplusMinor: '0' }]);
    assert.equal(surplus.truncated, false);
    assert.equal(surplus.filters.direction, 'SURPLUS');
    assert.deepEqual(await exportInventoryAdjustmentValuationReconciliationQueue(db, manager, surplusFilters), { schemaVersion: 1, ...surplus });
    const atLimit = await count('2026-12-22T11:00:00Z', 9, [['9007199254741001', -1]]);
    const limitBasis = await transaction(db, client => createInventoryAdjustmentValuationBasis(client, manager, atLimit,
      { ...input, unitCostMinor: '9007199254740991' }));
    await transaction(db, client => reviewInventoryAdjustmentValuationBasis(client, reviewer, atLimit, limitBasis.id, approve));
    const atLimitPosting = await previewInventoryAdjustmentPosting(db, reviewer, atLimit);
    assert.deepEqual(atLimitPosting.adjustment.postingReadiness.ledgerAmount, {
      status: 'WITHIN_LIMIT', amountMinor: '9007199254740991', maxLineAmountMinor: '9007199254740991',
    });
    assert.equal(atLimitPosting.adjustment.reviewStep, 'RECONCILE_VALUATION');
    const impactFilters = { period: '2026-12', reviewStep: 'RECONCILE_VALUATION', limit: 1 };
    const impactPage = await listInventoryAdjustmentReview(db, reviewer, impactFilters);
    assert.deepEqual(impactPage.valuationImpact, [{ period: '2026-12', currency: 'BRL', adjustmentCount: '2',
      documentedCount: '2', reconciledCount: '0', shortageMinor: '9007199254740991', surplusMinor: '0',
      netMinor: '-9007199254740991' }]);
    assert.equal(impactPage.adjustments.length, 1);
    assert.ok(impactPage.nextCursor);
    const nextImpact = await exportInventoryAdjustmentReview(db, reviewer, { ...impactFilters, cursor: impactPage.nextCursor });
    assert.equal(nextImpact.adjustments.length, 1);
    assert.deepEqual(nextImpact.valuationImpact, impactPage.valuationImpact);
    const overflowFilters = { period: '2026-12', reviewStep: 'REVIEW_POSTING_AMOUNT', limit: 1 };
    const overflows = await listInventoryAdjustmentReview(db, reviewer, overflowFilters);
    assert.deepEqual(overflows.valuationImpact, [{ period: '2026-12', currency: 'BRL', adjustmentCount: '1',
      documentedCount: '1', reconciledCount: '1', shortageMinor: '18014398509481986', surplusMinor: '0',
      netMinor: '-18014398509481986' }]);
    assert.deepEqual(overflows.adjustments.map(entry => entry.countId), [trace]);
    assert.deepEqual(overflows.workflow.filter(step => step.reviewStep === overflowFilters.reviewStep),
      [{ reviewStep: 'REVIEW_POSTING_AMOUNT', count: '1' }]);
    assert.deepEqual(await exportInventoryAdjustmentReview(db, reviewer, overflowFilters), { schemaVersion: 1, ...overflows });
    await assert.rejects(db.query('DELETE FROM erp_inventory_adjustment_valuation_basis WHERE id = $1', [proposed.id]), { code: '55000' });
    await db.query(`INSERT INTO erp_stock_movement
      (company_id, branch_id, sku, source_id, source_type, occurred_at, on_hand_delta, reserved_delta)
      VALUES ('test','main','ABC-01',$1,'inventory_count','2026-12-20T12:00:00Z',-2,0)`, [trace]);
    row = await diagnostic();
    assert.equal(row.status, 'DIVERGENT');
    assert.deepEqual((await listInventoryAdjustmentReview(db, reviewer, { countId: trace })).valuationImpact, []);
    const historicalBasis = await exportInventoryAdjustmentValuationBasis(db, reviewer, trace, proposed.id);
    assert.deepEqual(historicalBasis.currentTrace, { status: 'DIVERGENT', movementId: null, movementConfirmed: false });
    assert.equal(historicalBasis.basis.status, 'APPROVED');
    assert.equal(historicalBasis.basis.valueDeltaMinor, proposed.valueDeltaMinor);
    assert.equal(row.postingReadiness.valuationBasis, null);
    assert.equal(row.postingReadiness.valuationReconciliation, null);
    const historicalDossier = await transaction(db, client => getInventoryAdjustmentValuationReconciliationDossier(client, reviewer, trace,
      posting.adjustment.postingReadiness.valuationReconciliation.id), { consistentSnapshot: true });
    assert.deepEqual(historicalDossier.currentTrace, { status: 'DIVERGENT', movementConfirmed: false });
    const currentQueue = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, {
      trace: 'UNCONFIRMED', comparison: 'MATCHED',
    });
    assert.deepEqual(currentQueue.reconciliations.map(entry => [entry.id, entry.currentTrace]),
      [[historicalDossier.reconciliation.id, historicalDossier.currentTrace]]);
    assert.equal(currentQueue.summary.traceConfirmed, '0');
    assert.equal(currentQueue.summary.traceUnconfirmed, '1');
    assert.equal(historicalDossier.valuationBasis.id, proposed.id);
    assert.ok(historicalDossier.comparison.every(field => field.matches));
    assert.ok(historicalDossier.postingReadiness.blockers.includes('PHYSICAL_TRACE_UNCONFIRMED'));
    const eur = await transaction(db, client => createInventoryAdjustmentValuationBasis(client, manager, unregistered.countId,
      { ...input, currency: 'EUR', unitCostMinor: '9007199254740995' }));
    await transaction(db, client => reviewInventoryAdjustmentValuationBasis(client, reviewer, unregistered.countId, eur.id, approve));
    await transaction(db, client => createInventoryAdjustmentValuationReconciliation(client, manager, unregistered.countId,
      { valuationReference: 'VAL-EUR', reason: 'Conferência da sobra em euro', movementId: eur.movementId,
        currency: eur.currency, quantityDelta: eur.quantityDelta, valueDeltaMinor: eur.valueDeltaMinor }));
    const allCurrencies = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, { limit: 1 });
    assert.deepEqual(allCurrencies.totalsByCurrency, [
      { currency: 'BRL', reconciliationCount: '3', basisCount: '2', shortageMinor: '18014398509481986', surplusMinor: '0' },
      { currency: 'EUR', reconciliationCount: '1', basisCount: '1', shortageMinor: '0', surplusMinor: '18014398509481990' },
    ]);
    const registerAtLimit = valueDeltaMinor => transaction(db, client =>
      createInventoryAdjustmentValuationReconciliation(client, manager, atLimit, {
        valuationReference: 'VARIANCE-TEST', reason: 'Diferença monetária declarada', movementId: limitBasis.movementId,
        currency: 'BRL', quantityDelta: limitBasis.quantityDelta, valueDeltaMinor,
      }));
    const above = await registerAtLimit('-1');
    await transaction(db, client =>
      reviewInventoryAdjustmentValuationReconciliation(client, reviewer, atLimit, above.id, { ...approve, decision: 'reject' }));
    const below = await registerAtLimit('-18014398509481986');
    const varianceFilters = { reference: 'VARIANCE-TEST', limit: 1 };
    const variance = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, varianceFilters);
    assert.deepEqual(variance.varianceByCurrency, [{ currency: 'BRL', sameCurrencyCount: '2', differentCurrencyCount: '0',
      aboveDocumentedMinor: '9007199254740990', belowDocumentedMinor: '9007199254740995', netMinor: '-5' }]);
    assert.equal(variance.reconciliations[0].id, below.id);
    assert.equal(variance.reconciliations[0].amountVarianceMinor, '-9007199254740995');
    const nextVariance = await exportInventoryAdjustmentValuationReconciliationQueue(db, reviewer,
      { ...varianceFilters, cursor: variance.nextCursor });
    assert.deepEqual(nextVariance.varianceByCurrency, variance.varianceByCurrency);
    assert.equal(nextVariance.reconciliations[0].amountVarianceMinor, '9007199254740990');
    const minimumVariance = { ...varianceFilters, currency: 'BRL', minVarianceMinor: '9007199254740990' };
    const bounded = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer, minimumVariance);
    assert.equal(bounded.reconciliations[0].id, below.id);
    assert.equal(bounded.summary.total, '2');
    const nextBounded = await exportInventoryAdjustmentValuationReconciliationQueue(db, reviewer,
      { ...minimumVariance, cursor: bounded.nextCursor });
    assert.deepEqual(nextBounded.summary, bounded.summary);
    assert.equal(nextBounded.reconciliations[0].id, above.id);
    const exactAmount = await listInventoryAdjustmentValuationReconciliationQueue(db, reviewer,
      { ...minimumVariance, maxVarianceMinor: minimumVariance.minVarianceMinor });
    assert.deepEqual(exactAmount.reconciliations.map(entry => entry.id), [above.id]);
    assert.equal(exactAmount.summary.total, '1');
    assert.ok(historicalDossier.postingReadiness.blockers.includes('STOCK_VALUATION_REQUIRED'));
    await assert.rejects(previewInventoryAdjustmentPosting(db, actor, trace),
      { code: 'INVENTORY_ADJUSTMENT_TRACE_REQUIRED' });
  });
  await t.test('pré-confere os mesmos bloqueios e partidas do estorno sem alterar o razão', async () => {
    const id = await count('2026-12-28T03:15:00Z', 8, [['9007199254741025', -2]]);
    const controller = { ...actor, id: 'reversal-controller' };
    const effectiveOn = '2026-12-29';
    const preview = async (on = effectiveOn, requester = controller) =>
      (await transaction(db, client => inspectInventoryAdjustmentAccountingCycle(client, requester, id, { reversalOn: on }),
        { consistentSnapshot: true })).reversalPreview;
    const reverse = () => transaction(db, client => reverseInventoryAdjustmentPosting(client, controller, id,
      { effectiveOn, reason: 'Ajuste contábil conferido' }), { consistentSnapshot: true });
    assert.equal((await preview()).code, 'INVENTORY_ADJUSTMENT_NOT_POSTED');
    await assert.rejects(preview('2026-02-30'), { code: 'INVENTORY_ADJUSTMENT_REVERSAL_DATE', statusCode: 400 });
    await assert.rejects(preview(effectiveOn, { ...controller, branchId: 'other' }), { statusCode: 404 });

    const lines = [{ account: 'REV_LOSS', debitMinor: '240', creditMinor: '0' },
      { account: 'REV_INV', debitMinor: '0', creditMinor: '240' }];
    const evidenceId = randomUUID();
    await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES
      ('test','REV_LOSS','Perdas de teste','EXPENSE',true), ('test','REV_INV','Estoque de teste','ASSET',true)`);
    await db.query(`INSERT INTO erp_inventory_posting_evidence_record (id,count_id,report,reason,recorded_by)
      VALUES ($1,$2,$3,'Preparação de teste','preparer')`, [evidenceId, id, {
      countId: id, status: 'DOCUMENTARY_READY', officialValuation: 'PENDING',
      postingDraft: { period: '2026-12', currency: 'BRL', amountMinor: '240', lines },
      basis: { receiptSourceStatus: 'CONFIRMED_REFERENCE' }, reconciliation: { id: randomUUID() },
    }]);
    await db.query(`INSERT INTO erp_inventory_posting_evidence_review (evidence_id,decision,reason,reviewed_by)
      VALUES ($1,'APPROVED','Conferência de teste','reviewer')`, [evidenceId]);
    await db.query(`INSERT INTO erp_inventory_adjustment_official_valuation (count_id,evidence_id,reason,recorded_by)
      VALUES ($1,$2,'Valoração de teste','valuation-controller')`, [id, evidenceId]);
    const { rows: [entry] } = await db.query(`INSERT INTO erp_ledger_entry
      (company_id,branch_id,period,module,document_id,source_entry_id,source_type,source_reference,currency,occurred_at)
      VALUES ('test','main','2026-12-01','inventory_adjustment',$1,$1::uuid::text,'inventory_count',$1::uuid::text,'BRL','2026-12-28T03:15Z')
      RETURNING id::text`, [id]);
    await db.query(`INSERT INTO erp_ledger_line (entry_id,line_number,account,debit_minor,credit_minor)
      VALUES ($1,1,'REV_LOSS',240,0), ($1,2,'REV_INV',0,240)`, [entry.id]);
    await db.query(`INSERT INTO erp_inventory_adjustment_posting (count_id,company_id,branch_id,posted_by,reason)
      VALUES ($1,'test','main','ledger-poster','Lançamento de teste')`, [id]);
    assert.equal((await preview('2026-11-30')).code, 'INVENTORY_ADJUSTMENT_REVERSAL_PERIOD');
    assert.equal((await preview('2026-12-27')).code, 'INVENTORY_ADJUSTMENT_REVERSAL_DATE');
    assert.equal((await preview(effectiveOn, { ...controller, id: 'ledger-poster' })).code, 'INVENTORY_ADJUSTMENT_REVERSAL_SEGREGATION');
    assert.equal((await preview(effectiveOn, { ...controller, role: 'accounting_manager' })).code, 'INVENTORY_ADJUSTMENT_REVERSAL_ACCESS_DENIED');
    await db.query("UPDATE erp_chart_account SET postable = false WHERE company_id = 'test' AND code = 'REV_LOSS'");
    assert.equal((await preview()).code, 'UNAVAILABLE_POSTING_ACCOUNT');
    await assert.rejects(reverse(), { code: 'UNAVAILABLE_POSTING_ACCOUNT' });
    await db.query("UPDATE erp_chart_account SET postable = true WHERE company_id = 'test' AND code = 'REV_LOSS'");
    const ready = await preview();
    assert.deepEqual(ready, { status: 'READY', effectiveOn, period: '2026-12', originalLedgerEntryId: entry.id,
      currency: 'BRL', occurredAt: '2026-12-29T15:00:00.000000Z',
      lines: lines.map(({ account, debitMinor, creditMinor }) => ({ account, debitMinor: creditMinor, creditMinor: debitMinor })) });
    const { rows: [ledgerBefore] } = await db.query('SELECT count(*)::text AS total FROM erp_ledger_entry WHERE document_id = $1', [id]);
    assert.equal(ledgerBefore.total, '1');
    const { reversal } = await reverse();
    const report = await inspectInventoryAdjustmentAccountingCycle(db, controller, id);
    assert.equal(report.status, 'REVERSED');
    assert.equal(report.trail[1].posted.ledgerEntryId, reversal.ledgerEntryId);
    assert.deepEqual(report.trail[1].posted.lines, ready.lines);
    assert.equal(report.trail[1].posted.occurredAt, ready.occurredAt);
    assert.equal((await preview()).code, 'INVENTORY_ADJUSTMENT_ALREADY_REVERSED');
    await assert.rejects(reverse(), { code: 'INVENTORY_ADJUSTMENT_ALREADY_REVERSED' });
  });
});
