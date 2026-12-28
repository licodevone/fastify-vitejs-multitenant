import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../platform/store.mjs';
import { exportCustodyReconciliation, listCustodyReconciliation } from './custody-reconciliation.mjs';
import { exportCustodyIssueReversals, listCustodyIssueReversals } from './custody-issue-reversal.mjs';
import { exportTransferredLotTrace, getTransferredLotTrace } from './transferred-lot-trace.mjs';
import { exportTransferredLotCustody, listTransferredLotCustody } from './transfers.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const destination = { companyId: 'horizonte', branchId: 'horizonte-mg', role: 'warehouse', id: 'estoque' };
const origin = { ...destination, branchId: 'horizonte-sp' };

test('conciliação de custódia confere o cursor e o perfil antes da consulta', async () => {
  const db = { query: () => assert.fail('consulta efetuada antes da validação') };
  await assert.rejects(listCustodyReconciliation(db, { ...destination, role: 'requester' }, { pagination: '1' }),
    { code: 'CUSTODY_RECONCILIATION_ACCESS_DENIED' });
  await assert.rejects(listCustodyReconciliation(db, destination, { cursor: '0|A|B' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_CURSOR' });
  await assert.rejects(listCustodyReconciliation(db, destination, { pagination: '0' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_PAGINATION' });
  await assert.rejects(listCustodyReconciliation(db, destination, { sku: 'AAA', details: '1', cursor: '0|AAA' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_DETAILS' });
  await assert.rejects(listCustodyReconciliation(db, destination, { sku: 'AAA', evidenceScope: 'ALL' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_EVIDENCE_SCOPE' });
  await assert.rejects(listCustodyReconciliation(db, destination, { physicalGap: '0' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_PHYSICAL_GAP' });
  for (const filters of [{ minPhysicalGap: '-1' }, { maxPhysicalGap: '1.5' }, { minPhysicalGap: '3', maxPhysicalGap: '2' },
    { minPhysicalGap: '9'.repeat(31) }]) {
    await assert.rejects(listCustodyReconciliation(db, destination, filters),
      { code: 'INVALID_CUSTODY_RECONCILIATION_PHYSICAL_GAP_RANGE' });
  }
  await assert.rejects(getTransferredLotTrace(db, destination, { sku: 'AAA', lotCode: 'LOT-01', reconcileDispatches: '0' }),
    { code: 'INVALID_CUSTODY_TRACE_RECONCILIATION' });
  await assert.rejects(listTransferredLotCustody(db, destination, { expiryDays: '366' }), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_EXPIRY_DAYS' });
  await assert.rejects(listTransferredLotCustody(db, destination, { expiryStatus: 'UNKNOWN' }), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_EXPIRY_STATUS' });
  await assert.rejects(listTransferredLotCustody(db, destination, { qualityStatus: 'UNKNOWN' }), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_QUALITY_STATUS' });
  await assert.rejects(listTransferredLotCustody(db, destination, { limit: '101' }), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_LIMIT' });
  for (const cursor of ['[', '{}', '["AAA","LOT-01","horizonte-sp",null]', '["AAA","LOT-01","horizonte-sp","invalido"]']) {
    await assert.rejects(listTransferredLotCustody(db, destination, { cursor }), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_CURSOR' });
  }
});

test('conciliação de custódia pagina por situação e SKU com total e exportação de todo o recorte', { skip: !url }, async t => {
  const schema = `erp_custody_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);

  await db.query(`INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand)
    SELECT 'horizonte', 'horizonte-mg', 'SKU-' || lpad(n::text, 3, '0'), 10 FROM generate_series(1, 101) n
    UNION ALL SELECT 'horizonte', 'horizonte-sp', 'SKU-FORA', 10
    UNION ALL SELECT 'horizonte', 'horizonte-sp', 'AAA', 10
    UNION ALL SELECT 'horizonte', 'horizonte-mg', 'AAA', 10`);
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
    SELECT company_id, branch_id, sku, 'custody_lot_issue', gen_random_uuid(), -1, 0
    FROM erp_stock_position WHERE company_id = 'horizonte' AND sku LIKE 'SKU-%'`);

  await db.query(`INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('horizonte', 'AAA', 'Produto conferido', 'UN');
    INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
    VALUES ('10000000-0000-4000-8000-000000000001', 'horizonte', 'AAA', 1, 'DRAFT', 'planejador');
    INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by)
    VALUES ('20000000-0000-4000-8000-000000000001', 'horizonte', 'horizonte-sp', 'AAA',
      '10000000-0000-4000-8000-000000000001', 1, 1, 'DRAFT', 'planejador');
    INSERT INTO erp_production_report (id, company_id, order_id, quantity, reported_by, reason, lot_code, lot_branch_id, lot_sku)
    VALUES ('30000000-0000-4000-8000-000000000001', 'horizonte', '20000000-0000-4000-8000-000000000001',
      1, 'operador', 'Produção do teste', 'LOT-01', 'horizonte-sp', 'AAA');
    INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity)
    VALUES ('30000000-0000-4000-8000-000000000001', 'horizonte', 'horizonte-sp', 'AAA', 0);
    INSERT INTO erp_stock_transfer (id, company_id, origin_branch_id, destination_branch_id, reference, reason, items, created_by)
    VALUES ('40000000-0000-4000-8000-000000000001', 'horizonte', 'horizonte-sp', 'horizonte-mg', 'TRANS-01', 'Transferência do teste',
      '[{"sku":"AAA","lotCode":"LOT-01","quantity":1}]', 'expedidor');
    INSERT INTO erp_transferred_lot_dispatch (transfer_id, report_id, sku, lot_code, quantity)
    VALUES ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'AAA', 'LOT-01', 1);
    WITH delivered AS (
      INSERT INTO erp_stock_transfer_receipt (transfer_id, items, reason, actor_id)
      VALUES ('40000000-0000-4000-8000-000000000001', '[{"sku":"AAA","lotCode":"LOT-01","quantity":1}]', 'Recebimento', 'estoque')
      RETURNING id, transfer_id
    ) INSERT INTO erp_transferred_lot_custody (receipt_id, transfer_id, company_id, branch_id, sku, lot_code, quantity)
    SELECT id, transfer_id, 'horizonte', 'horizonte-mg', 'AAA', 'LOT-01', 1 FROM delivered`);

  const selection = { pagination: '1', limit: 100 };
  const first = await listCustodyReconciliation(db, destination, selection);
  assert.equal(first.filteredCount, '102');
  assert.equal(first.rows.length, 100);
  assert.equal(first.rows[0].sku, 'SKU-001');
  assert.equal(first.nextCursor, '0|SKU-100');
  assert.ok(first.rows.every(row => row.issues.includes('MOVEMENT_MISMATCH')));
  const cursor = { ...selection, cursor: first.nextCursor, limit: 1 };
  const second = await listCustodyReconciliation(db, destination, cursor);
  assert.deepEqual(second.rows.map(row => row.sku), ['SKU-101']);
  assert.equal(second.filteredCount, first.filteredCount);
  assert.deepEqual(await exportCustodyReconciliation(db, destination, cursor), {
    schemaVersion: 1, ...second, filters: { sku: null, ...cursor },
  });
  const last = await listCustodyReconciliation(db, destination, { ...selection, cursor: second.nextCursor });
  assert.deepEqual(last.rows.map(row => [row.sku, row.issues]), [['AAA', []]]);
  assert.equal(last.nextCursor, null);
  const filtered = await listCustodyReconciliation(db, destination,
    { ...selection, issue: 'MOVEMENT_MISMATCH', cursor: second.nextCursor });
  assert.deepEqual(filtered, { rows: [], truncated: false, filteredCount: '101', nextCursor: null });
  const summarized = await listCustodyReconciliation(db, destination, { ...selection, summary: '1' });
  assert.deepEqual(summarized.summary, { matched: '1', divergent: '101', byIssue: [{ issue: 'MOVEMENT_MISMATCH', count: '101' }] });
  const tailSelection = { ...selection, issue: 'MOVEMENT_MISMATCH', cursor: second.nextCursor, summary: '1' };
  const summarizedTail = await exportCustodyReconciliation(db, destination, tailSelection);
  assert.deepEqual(summarizedTail.rows, []);
  assert.deepEqual(summarizedTail.summary, { matched: '0', divergent: '101', byIssue: [{ issue: 'MOVEMENT_MISMATCH', count: '101' }] });
  assert.equal(summarizedTail.filters.summary, '1');
  await assert.rejects(listCustodyReconciliation(null, destination, { summary: '0' }), { code: 'INVALID_CUSTODY_RECONCILIATION_SUMMARY' });
  const otherBranch = await listCustodyReconciliation(db, origin, selection);
  assert.equal(otherBranch.filteredCount, '1');
  assert.deepEqual(otherBranch.rows.map(row => row.sku), ['SKU-FORA']);
  await t.test('mede a insuficiência física após reservas e aplica o intervalo antes dos totais', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE erp_stock_position DISABLE TRIGGER erp_production_lot_stock_protection');
      await client.query("UPDATE erp_stock_position SET reserved = on_hand WHERE company_id = 'horizonte' AND branch_id = 'horizonte-mg' AND sku = 'AAA'");
      const onlyShortage = { minPhysicalGap: '1', maxPhysicalGap: '1', pagination: '1', summary: '1', limit: 1 };
      const shortage = await listCustodyReconciliation(client, destination, onlyShortage);
      assert.equal(shortage.filteredCount, '1');
      assert.deepEqual(shortage.rows.map(row => [row.sku, row.physicalQuantity, row.reservedQuantity, row.physicalGapQuantity]),
        [['AAA', '10', '10', '1']]);
      assert.deepEqual(shortage.summary, { matched: '0', divergent: '1', byIssue: [{ issue: 'INSUFFICIENT_PHYSICAL', count: '1' }] });
      assert.deepEqual(await exportCustodyReconciliation(client, destination, onlyShortage),
        { schemaVersion: 1, filters: { sku: null, ...onlyShortage }, ...shortage });
      const zero = await listCustodyReconciliation(client, destination, { ...onlyShortage, minPhysicalGap: '0', maxPhysicalGap: '0' });
      assert.equal(zero.filteredCount, '101');
      assert.equal(zero.rows[0].physicalGapQuantity, '0');
      assert.equal((await listCustodyReconciliation(client, origin, onlyShortage)).filteredCount, '0');
      const details = await listCustodyReconciliation(client, destination, { sku: 'AAA', details: '1', physicalGap: '1' });
      assert.equal(details.rows[0].physicalGapQuantity, '1');
      assert.ok(details.evidence);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  const legacy = await listCustodyReconciliation(db, destination, { sku: 'SKU-001', details: '1' });
  assert.deepEqual(Object.keys(legacy), ['rows', 'truncated', 'evidence']);
  assert.equal(legacy.evidence.movements.entries.length, 1);
  const allEvidence = { sku: 'AAA', details: '1', evidenceScope: 'ALL' };
  const matchedEvidence = await listCustodyReconciliation(db, destination, allEvidence);
  assert.deepEqual(matchedEvidence.rows[0].issues, []);
  assert.equal(matchedEvidence.evidence.receipts.total, '1');
  assert.equal(matchedEvidence.evidence.receipts.entries[0].lotCode, 'LOT-01');
  assert.equal(matchedEvidence.evidence.receipts.entries[0].quantityMismatch, false);
  assert.deepEqual(matchedEvidence.evidence.movements, { entries: [], truncated: false, total: '0' });
  assert.deepEqual(await listCustodyReconciliation(db, origin, allEvidence), { rows: [], truncated: false });
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
    SELECT 'horizonte', 'horizonte-mg', 'SKU-001', 'custody_lot_issue', gen_random_uuid(), -1, 0 FROM generate_series(1, 50)`);
  const truncatedSelection = { ...allEvidence, sku: 'SKU-001' };
  const truncatedReport = await listCustodyReconciliation(db, destination, truncatedSelection);
  assert.equal(truncatedReport.evidence.movements.total, '51');
  assert.equal(truncatedReport.evidence.movements.entries.length, 50);
  assert.equal(truncatedReport.evidence.movements.truncated, true);
  assert.deepEqual(await exportCustodyReconciliation(db, destination, truncatedSelection), {
    schemaVersion: 1, ...truncatedReport, filters: { ...truncatedSelection, limit: 50 },
  });

  await t.test('estornos filtram a baixa e o SKU e preservam o total entre páginas', async () => {
    const actor = { ...destination, id: 'estoque' };
    const [firstIssue, secondIssue, availableIssue] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query(`WITH issues AS (
      INSERT INTO erp_transferred_lot_release (id, company_id, branch_id, report_id, quantity, evidence_reference, reason, created_by, purpose)
      SELECT id, 'horizonte', 'horizonte-mg', '30000000-0000-4000-8000-000000000001', 1, 'EVID', 'Baixa física', 'estoque', 'ISSUE'
      FROM unnest($1::uuid[]) id RETURNING id, created_by
    ) INSERT INTO erp_transferred_lot_release_review (release_id, created_by, status, reviewed_by, reason)
    SELECT id, created_by, 'APPROVED', 'controlador', 'Baixa conferida' FROM issues`, [[firstIssue, secondIssue, availableIssue]]);
    await db.query(`INSERT INTO erp_custody_issue_reversal (id, issue_id, company_id, branch_id, evidence_reference, reason, created_by, created_at)
      VALUES ('50000000-0000-4000-8000-000000000001', $1, 'horizonte', 'horizonte-mg', 'EVID', 'Retorno físico', 'estoque', '2026-12-10T00:00:00Z'),
        ('50000000-0000-4000-8000-000000000002', $2, 'horizonte', 'horizonte-mg', 'EVID', 'Retorno físico', 'estoque', '2026-12-10T00:00:00Z')`,
    [firstIssue, secondIssue]);
    const filters = { status: 'PENDING', sku: 'AAA', limit: 1 };
    const page = await listCustodyIssueReversals(db, actor, filters);
    assert.equal(page.total, '2');
    assert.equal(page.reversals[0].issueId, secondIssue);
    assert.deepEqual(page.eligibleIssues.map(row => row.issueId), [availableIssue]);
    const nextSelection = { ...filters, cursor: page.nextCursor };
    const next = await listCustodyIssueReversals(db, actor, nextSelection);
    assert.equal(next.total, '2');
    assert.equal(next.reversals[0].issueId, firstIssue);
    assert.deepEqual(next.eligibleIssues, page.eligibleIssues);
    assert.equal(next.nextCursor, null);
    assert.deepEqual(await exportCustodyIssueReversals(db, actor, nextSelection), { schemaVersion: 1, filters: nextSelection, ...next });
    const scoped = await listCustodyIssueReversals(db, actor, { ...filters, issueId: secondIssue });
    assert.deepEqual(scoped.reversals, page.reversals);
    assert.equal(scoped.total, '1');
    assert.deepEqual(scoped.eligibleIssues, []);
    await assert.rejects(listCustodyIssueReversals(db, { ...actor, branchId: origin.branchId }, nextSelection),
      { code: 'INVALID_CUSTODY_ISSUE_REVERSAL_CURSOR' });
  });

  await t.test('confere os comprovantes de cada despacho, mesmo com diferenças compensadas', async () => {
    const transferId = '40000000-0000-4000-8000-000000000001';
    await db.query(`INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id)
      VALUES ($1, 'dispatch', 'Despacho conferido', 'expedidor')`, [transferId]);
    const lot = { sku: 'AAA', lotCode: 'LOT-01' };
    const options = { ...lot, reconcileDispatches: '1' };
    const matched = await getTransferredLotTrace(db, destination, options);
    assert.deepEqual(matched.lots[0].dispatches[0].reconciliation, {
      documentedReceivedQuantity: '1', custodyReceivedQuantity: '1', pendingReceiptQuantity: '0', issues: [],
    });
    assert.equal((await getTransferredLotTrace(db, destination, lot)).lots[0].dispatches[0].reconciliation, undefined);
    assert.deepEqual((await getTransferredLotTrace(db, origin, options)).lots, []);
    for (const [documented, recorded] of [[2, 1], [1, 2]]) {
      await db.query(`WITH delivery AS (
        INSERT INTO erp_stock_transfer_receipt (transfer_id, items, reason, actor_id)
        VALUES ($1, $2, 'Fixture com diferença', 'estoque') RETURNING id, transfer_id
      ) INSERT INTO erp_transferred_lot_custody (receipt_id, transfer_id, company_id, branch_id, sku, lot_code, quantity)
      SELECT id, transfer_id, 'horizonte', 'horizonte-mg', 'AAA', 'LOT-01', $3 FROM delivery`,
      [transferId, JSON.stringify([{ ...lot, quantity: documented }]), recorded]);
    }
    const divergent = await getTransferredLotTrace(db, destination, options);
    assert.deepEqual(divergent.lots[0].dispatches[0].reconciliation, {
      documentedReceivedQuantity: '4', custodyReceivedQuantity: '4', pendingReceiptQuantity: '0',
      issues: ['RECEIPT_OVER_DISPATCH', 'CUSTODY_RECEIPT_MISMATCH'],
    });
    assert.deepEqual(await exportTransferredLotTrace(db, destination, options), { schemaVersion: 1, ...divergent });
    const divergentFilter = { ...lot, dispatchStatus: 'DIVERGENT' };
    const filtered = await getTransferredLotTrace(db, destination, divergentFilter);
    assert.deepEqual(filtered.filters, { dispatchStatus: 'DIVERGENT' });
    assert.deepEqual(filtered.lots[0].dispatches, divergent.lots[0].dispatches);
    assert.deepEqual(filtered.lots[0].dispatchSummary, { matched: '0', divergent: '1' });
    assert.deepEqual(await exportTransferredLotTrace(db, destination, divergentFilter), { schemaVersion: 1, ...filtered });
    const noMatch = await getTransferredLotTrace(db, destination, { ...lot, dispatchStatus: 'MATCHED' });
    assert.deepEqual(noMatch.lots[0].dispatches, []);
    assert.deepEqual(noMatch.lots[0].dispatchSummary, filtered.lots[0].dispatchSummary);
    assert.deepEqual(noMatch.lots[0].receipts, divergent.lots[0].receipts);
    assert.equal(noMatch.lots[0].receivedQuantity, divergent.lots[0].receivedQuantity);
    await assert.rejects(getTransferredLotTrace(db, destination, { ...lot, dispatchStatus: 'PENDING' }),
      { code: 'INVALID_CUSTODY_TRACE_DISPATCH_STATUS' });
    await db.query(`WITH newer AS (
      INSERT INTO erp_stock_transfer (id, company_id, origin_branch_id, destination_branch_id, reference, reason, items, created_by)
      SELECT gen_random_uuid(), 'horizonte', 'horizonte-sp', 'horizonte-mg', 'SEM-DIVERGENCIA-' || n,
        'Expedição posterior', '[{"sku":"AAA","lotCode":"LOT-01","quantity":1}]', 'expedidor'
      FROM generate_series(1, 51) n RETURNING id
    ), events AS (
      INSERT INTO erp_stock_transfer_event (transfer_id, action, reason, actor_id, occurred_at)
      SELECT id, 'dispatch', 'Despacho posterior', 'expedidor', statement_timestamp() + interval '1 minute' FROM newer
    )
    INSERT INTO erp_transferred_lot_dispatch (transfer_id, report_id, sku, lot_code, quantity)
    SELECT id, '30000000-0000-4000-8000-000000000001', 'AAA', 'LOT-01', 1 FROM newer`);
    const visible = await getTransferredLotTrace(db, destination, divergentFilter);
    assert.deepEqual(visible.lots[0].dispatchSummary, { matched: '51', divergent: '1' });
    assert.deepEqual(visible.lots[0].dispatches, filtered.lots[0].dispatches);
    assert.equal(visible.lots[0].historyTruncated, false);
    const allNewer = await getTransferredLotTrace(db, destination, { ...lot, dispatchStatus: 'MATCHED' });
    assert.equal(allNewer.lots[0].dispatches.length, 50);
    assert.equal(allNewer.lots[0].historyTruncated, true);
    assert.equal(allNewer.lots[0].dispatches[0].reconciliation.pendingReceiptQuantity, '1');
  });

  await t.test('classifica a validade no destino e combina bloqueio de qualidade no painel e no JSON', async () => {
    const selection = { sku: 'AAA', summary: '1' };
    const undated = await listTransferredLotCustody(db, destination, selection);
    assert.deepEqual(undated.summary, [{ expiryStatus: 'WITHOUT_EXPIRY', qualityHeld: false, lotCount: '1' }]);
    await db.query(`INSERT INTO erp_production_lot_expiry (report_id, expires_on, reason, recorded_by)
      VALUES ('30000000-0000-4000-8000-000000000001', erp_lot_business_date('horizonte', 'horizonte-mg') + 1, 'Teste de horizonte', 'estoque');
      INSERT INTO erp_production_lot_quality_hold (id, report_id, reason, held_by)
      VALUES (gen_random_uuid(), '30000000-0000-4000-8000-000000000001', 'Teste de bloqueio', 'qualidade')`);
    const outside = await listTransferredLotCustody(db, destination, { ...selection, expiryDays: '0' });
    assert.equal(outside.lots[0].expiryStatus, 'VALID');
    const filters = { ...selection, expiryDays: '1', expiryStatus: 'DUE_SOON', qualityStatus: 'HELD' };
    const due = await listTransferredLotCustody(db, destination, filters);
    assert.equal(due.filteredCount, '1');
    assert.equal(due.lots[0].qualityHeld, true);
    assert.equal(due.lots[0].expiryStatus, 'DUE_SOON');
    assert.equal(due.lots[0].expiredAtDestination, false);
    assert.deepEqual(due.summary, [{ expiryStatus: 'DUE_SOON', qualityHeld: true, lotCount: '1' }]);
    assert.deepEqual(await exportTransferredLotCustody(db, destination, filters), { schemaVersion: 1, filters: { ...filters, expiryDays: 1 }, ...due });
    assert.deepEqual((await listTransferredLotCustody(db, destination, { ...filters, qualityStatus: 'CLEAR' })).lots, []);
    assert.deepEqual((await listTransferredLotCustody(db, origin, filters)).summary, []);
    assert.equal((await listTransferredLotCustody(db, destination, { sku: 'AAA' })).lots[0].expiryStatus, undefined);
  });

  await t.test('pagina os lotes do destino antes do JSON e preserva os totais do recorte', async () => {
    const reportId = randomUUID();
    const transferId = randomUUID();
    await db.query(`INSERT INTO erp_production_report (id, company_id, order_id, quantity, reported_by, reason, lot_code, lot_branch_id, lot_sku)
      VALUES ($1, 'horizonte', '20000000-0000-4000-8000-000000000001', 1, 'operador', 'Produção do teste', 'LOT-02', 'horizonte-sp', 'AAA')`,
    [reportId]);
    await db.query(`INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity)
      VALUES ($1, 'horizonte', 'horizonte-sp', 'AAA', 0)`, [reportId]);
    const items = JSON.stringify([{ sku: 'AAA', lotCode: 'LOT-02', quantity: 1 }]);
    await db.query(`INSERT INTO erp_stock_transfer (id, company_id, origin_branch_id, destination_branch_id, reference, reason, items, created_by)
      VALUES ($1, 'horizonte', 'horizonte-sp', 'horizonte-mg', 'TRANS-PAGINA-CUSTODIA', 'Transferência do teste', $2, 'expedidor')`,
    [transferId, items]);
    await db.query(`INSERT INTO erp_transferred_lot_dispatch (transfer_id, report_id, sku, lot_code, quantity)
      VALUES ($1, $2, 'AAA', 'LOT-02', 1)`, [transferId, reportId]);
    await db.query(`WITH delivered AS (
      INSERT INTO erp_stock_transfer_receipt (transfer_id, items, reason, actor_id)
      VALUES ($1, $2, 'Recebimento', 'estoque') RETURNING id, transfer_id
    ) INSERT INTO erp_transferred_lot_custody (receipt_id, transfer_id, company_id, branch_id, sku, lot_code, quantity)
    SELECT id, transfer_id, 'horizonte', 'horizonte-mg', 'AAA', 'LOT-02', 1 FROM delivered`, [transferId, items]);

    const selection = { sku: 'AAA', limit: '1' };
    const first = await listTransferredLotCustody(db, destination, selection);
    assert.equal(first.filteredCount, '2');
    assert.equal(first.truncated, true);
    assert.deepEqual(first.lots.map(lot => lot.lotCode), ['LOT-01']);
    const next = { ...selection, cursor: first.nextCursor };
    const second = await listTransferredLotCustody(db, destination, next);
    assert.equal(second.filteredCount, first.filteredCount);
    assert.deepEqual(second.summary, first.summary);
    assert.deepEqual(second.lots.map(lot => lot.lotCode), ['LOT-02']);
    assert.equal(second.nextCursor, null);
    assert.equal(second.truncated, false);
    assert.deepEqual(await exportTransferredLotCustody(db, destination, next), {
      schemaVersion: 1, filters: { sku: 'AAA', limit: 1, expiryDays: 30, cursor: first.nextCursor }, ...second,
    });
    await assert.rejects(listTransferredLotCustody(db, destination, { ...next, qualityStatus: 'CLEAR' }),
      { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_CURSOR' });
    await assert.rejects(listTransferredLotCustody(db, origin, next), { code: 'INVALID_TRANSFERRED_LOT_CUSTODY_CURSOR' });
  });
});
