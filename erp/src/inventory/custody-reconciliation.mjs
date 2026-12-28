import { fail } from '../platform/errors.mjs';

const readers = new Set(['warehouse', 'controller']);
const defaultLimit = 50;
const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const quantityPattern = /^(?:0|[1-9]\d{0,29})$/;
const issueCodes = new Set(['RECEIPT_MISMATCH', 'RECEIPT_OVERDRAWN', 'ALLOCATION_MISMATCH', 'MOVEMENT_MISMATCH',
  'CUSTODY_BALANCE_MISMATCH', 'INSUFFICIENT_PHYSICAL']);

async function readCustodyReconciliation(db, actor, {
  sku, status, issue, limit = defaultLimit, details, evidenceScope, pagination, cursor, summary,
  physicalGap, minPhysicalGap, maxPhysicalGap,
} = {}) {
  if (!actor?.companyId || !actor.branchId || !readers.has(actor.role)) {
    fail(403, 'Perfil sem acesso à conciliação de custódia.', 'CUSTODY_RECONCILIATION_ACCESS_DENIED');
  }
  const product = typeof sku === 'string' ? sku.trim().toUpperCase() : '';
  const size = typeof limit === 'string' && /^(?:[1-9]\d?|100)$/.test(limit) ? Number(limit) : limit;
  if ((sku !== undefined && !skuPattern.test(product)) || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um SKU válido e um limite de 1 a 100.', 'INVALID_CUSTODY_RECONCILIATION_FILTERS');
  }
  if ((status !== undefined && !['MATCHED', 'DIVERGENT'].includes(status)) || (issue !== undefined && !issueCodes.has(issue))) {
    fail(400, 'Informe situação ou código de divergência válidos para a conferência de custódia.', 'INVALID_CUSTODY_RECONCILIATION_ISSUE_FILTER');
  }
  if (details !== undefined && (details !== '1' || !product || pagination !== undefined || cursor !== undefined)) {
    fail(400, 'Informe um SKU e consulte as evidências da conferência sem paginação.', 'INVALID_CUSTODY_RECONCILIATION_DETAILS');
  }
  if (evidenceScope !== undefined && (details !== '1' || evidenceScope !== 'ALL')) {
    fail(400, 'Use evidenceScope=ALL com details=1 para consultar todas as evidências do SKU.',
      'INVALID_CUSTODY_RECONCILIATION_EVIDENCE_SCOPE');
  }
  const allEvidence = evidenceScope === 'ALL';
  if (pagination !== undefined && pagination !== '1') {
    fail(400, 'Use pagination=1 para consultar a conciliação por página.', 'INVALID_CUSTODY_RECONCILIATION_PAGINATION');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar o resumo da conciliação de custódia.', 'INVALID_CUSTODY_RECONCILIATION_SUMMARY');
  }
  if (physicalGap !== undefined && physicalGap !== '1') {
    fail(400, 'Use physicalGap=1 para consultar a insuficiência física.', 'INVALID_CUSTODY_RECONCILIATION_PHYSICAL_GAP');
  }
  if ([minPhysicalGap, maxPhysicalGap].some(value => value !== undefined && (typeof value !== 'string' || !quantityPattern.test(value)))
      || (minPhysicalGap !== undefined && maxPhysicalGap !== undefined && BigInt(minPhysicalGap) > BigInt(maxPhysicalGap))) {
    fail(400, 'Informe um intervalo crescente de insuficiência física em unidades inteiras.',
      'INVALID_CUSTODY_RECONCILIATION_PHYSICAL_GAP_RANGE');
  }
  const includeGap = physicalGap === '1' || minPhysicalGap !== undefined || maxPhysicalGap !== undefined;
  const [priority, afterSku, extra] = typeof cursor === 'string' && cursor.length <= 82 ? cursor.split('|') : [];
  if (cursor !== undefined && (!['0', '1'].includes(priority) || !skuPattern.test(afterSku ?? '')
      || afterSku.trim() !== afterSku || extra !== undefined)) {
    fail(400, 'Informe um cursor válido para a conferência de custódia.', 'INVALID_CUSTODY_RECONCILIATION_CURSOR');
  }
  const paged = pagination === '1' || cursor !== undefined;

  const { rows } = await db.query(`WITH receipt_items AS (
    SELECT receipt.id AS receipt_id, item->>'sku' AS sku, item->>'lotCode' AS lot_code,
      sum((item->>'quantity')::numeric) AS quantity
    FROM erp_stock_transfer_receipt receipt JOIN erp_stock_transfer transfer ON transfer.id = receipt.transfer_id
    CROSS JOIN LATERAL jsonb_array_elements(receipt.items) item
    WHERE transfer.company_id = $1 AND transfer.destination_branch_id = $2 AND item->>'lotCode' IS NOT NULL
      AND ($3::text IS NULL OR item->>'sku' = $3)
    GROUP BY receipt.id, item->>'sku', item->>'lotCode'
  ), custody AS (
    SELECT receipt_id, sku, lot_code, quantity, available
    FROM erp_transferred_lot_custody_balance WHERE company_id = $1 AND branch_id = $2 AND ($3 IS NULL OR sku = $3)
  ), receipt_checks AS (
    SELECT receipt_id, sku, lot_code, receipt_items.quantity AS expected, custody.quantity AS recorded, custody.available,
      receipt_items.quantity IS DISTINCT FROM custody.quantity AS conflict
    FROM receipt_items FULL JOIN custody USING (receipt_id, sku, lot_code)
  ), receipts AS (
    SELECT sku, sum(coalesce(recorded, 0)) AS received, sum(coalesce(available, 0)) AS protected,
      count(*) FILTER (WHERE conflict) AS conflicts, count(*) FILTER (WHERE available < 0) AS overdrawn
    FROM receipt_checks GROUP BY sku
  ), dispositions AS (
    SELECT request.id, request.report_id, report.lot_sku AS sku, request.quantity, request.purpose,
      reversal.reversal_id, allocated.quantity AS allocated, coalesce(allocated.matches, false) AS matches_scope,
      allocated.quantity IS DISTINCT FROM request.quantity OR NOT coalesce(allocated.matches, false) AS conflict
    FROM erp_transferred_lot_release request
    JOIN erp_transferred_lot_release_review review ON review.release_id = request.id AND review.status = 'APPROVED'
    JOIN erp_production_report report ON report.id = request.report_id
    LEFT JOIN erp_custody_issue_reversal_review reversal ON reversal.issue_id = request.id AND reversal.status = 'APPROVED'
    CROSS JOIN LATERAL (
      SELECT sum(allocation.quantity) AS quantity,
        bool_and((custody.company_id, custody.branch_id, dispatch.report_id) = (request.company_id, request.branch_id, request.report_id)) AS matches
      FROM erp_transferred_lot_release_allocation allocation
      JOIN erp_transferred_lot_custody custody USING (receipt_id, sku, lot_code)
      JOIN erp_transferred_lot_dispatch dispatch USING (transfer_id, sku, lot_code)
      WHERE allocation.release_id = request.id
    ) allocated
    WHERE request.company_id = $1 AND request.branch_id = $2 AND ($3 IS NULL OR report.lot_sku = $3)
  ), disposition_totals AS (
    SELECT sku, coalesce(sum(quantity) FILTER (WHERE purpose = 'RELEASE'), 0) AS released,
      coalesce(sum(quantity) FILTER (WHERE purpose = 'ISSUE'), 0) AS issued,
      coalesce(sum(quantity) FILTER (WHERE reversal_id IS NOT NULL), 0) AS reversed,
      count(*) FILTER (WHERE conflict) AS conflicts
    FROM dispositions GROUP BY sku
  ), expected_effects AS (
    SELECT sku, id AS source_id, 'custody_lot_issue' AS source_type, -quantity AS delta FROM dispositions WHERE purpose = 'ISSUE'
    UNION ALL
    SELECT sku, reversal_id, 'custody_lot_issue_reversal', quantity FROM dispositions WHERE reversal_id IS NOT NULL
  ), actual_effects AS (
    SELECT sku, source_id, source_type, count(*) AS entries, sum(on_hand_delta) AS delta, bool_and(reserved_delta = 0) AS stock_only
    FROM erp_stock_movement WHERE company_id = $1 AND branch_id = $2 AND ($3 IS NULL OR sku = $3)
      AND source_type IN ('custody_lot_issue', 'custody_lot_issue_reversal') GROUP BY sku, source_id, source_type
  ), movement_checks AS (
    SELECT sku, source_id, source_type, expected_effects.delta AS expected, actual_effects.delta AS recorded, entries, stock_only,
      expected_effects.delta IS DISTINCT FROM actual_effects.delta OR entries <> 1 OR NOT stock_only AS conflict
    FROM expected_effects FULL JOIN actual_effects USING (sku, source_id, source_type)
  ), effects AS (
    SELECT sku, count(*) FILTER (WHERE conflict) AS conflicts FROM movement_checks GROUP BY sku
  ), products AS (
    SELECT sku FROM receipts UNION SELECT sku FROM disposition_totals UNION SELECT sku FROM effects
  ), summary AS (
    SELECT products.sku, coalesce(receipts.received, 0)::text AS "receivedQuantity",
      coalesce(receipts.protected, 0)::text AS "protectedQuantity", coalesce(disposition_totals.released, 0)::text AS "releasedQuantity",
      (coalesce(disposition_totals.issued, 0) - coalesce(disposition_totals.reversed, 0))::text AS "issuedQuantity",
      coalesce(disposition_totals.reversed, 0)::text AS "reversedQuantity", coalesce(position.on_hand, 0)::text AS "physicalQuantity",
      coalesce(position.reserved, 0)::text AS "reservedQuantity", all_protected.quantity::text AS "totalProtectedQuantity",
      greatest(0, all_protected.quantity - coalesce(position.on_hand::numeric - position.reserved, 0)) AS physical_gap,
      array_remove(ARRAY[
        CASE WHEN receipts.conflicts > 0 THEN 'RECEIPT_MISMATCH' END,
        CASE WHEN receipts.overdrawn > 0 THEN 'RECEIPT_OVERDRAWN' END,
        CASE WHEN disposition_totals.conflicts > 0 THEN 'ALLOCATION_MISMATCH' END,
        CASE WHEN effects.conflicts > 0 THEN 'MOVEMENT_MISMATCH' END,
        CASE WHEN coalesce(receipts.received, 0) - coalesce(receipts.protected, 0) <> coalesce(disposition_totals.released, 0)
                 + coalesce(disposition_totals.issued, 0) - coalesce(disposition_totals.reversed, 0) THEN 'CUSTODY_BALANCE_MISMATCH' END,
        CASE WHEN coalesce(position.on_hand - position.reserved, 0) < all_protected.quantity THEN 'INSUFFICIENT_PHYSICAL' END
      ], NULL) AS issues
    FROM products LEFT JOIN receipts USING (sku) LEFT JOIN disposition_totals USING (sku) LEFT JOIN effects USING (sku)
    LEFT JOIN erp_stock_position position ON position.company_id = $1 AND position.branch_id = $2 AND position.sku = products.sku
    CROSS JOIN LATERAL (SELECT coalesce(sum(quantity), 0) AS quantity FROM erp_lot_protected_stock
      WHERE company_id = $1 AND branch_id = $2 AND sku = products.sku AND quantity > 0) all_protected
  ), filtered AS (
    SELECT *, CASE WHEN cardinality(issues) > 0 THEN 0 ELSE 1 END AS priority FROM summary
    WHERE ($5::boolean IS NULL OR (cardinality(issues) > 0) = $5) AND ($6::text IS NULL OR $6 = ANY(issues))
      AND ($11::numeric IS NULL OR physical_gap >= $11) AND ($12::numeric IS NULL OR physical_gap <= $12)
  ), page AS (
    SELECT * FROM filtered WHERE $7::int IS NULL OR (sku <> $8 AND (priority, sku) > ($7::int, $8::text))
    ORDER BY priority, sku LIMIT $4
  ) SELECT page.*, page.physical_gap::text AS "physicalGapQuantity", meta."filteredCount", meta.summary${details ? `, jsonb_build_object(
      'receipts', ARRAY(SELECT jsonb_build_object('receiptId', receipt_id::text, 'lotCode', lot_code, 'expectedQuantity', expected::text,
          'recordedQuantity', recorded::text, 'availableQuantity', available::text, 'quantityMismatch', conflict)
        FROM receipt_checks WHERE $13::boolean OR conflict OR available < 0
        ORDER BY ($13 AND (conflict OR coalesce(available < 0, false))) DESC, receipt_id, lot_code LIMIT 51),
      'allocations', ARRAY(SELECT jsonb_build_object('requestId', id, 'reportId', report_id, 'purpose', purpose,
          'expectedQuantity', quantity::text, 'allocatedQuantity', allocated::text, 'matchesScope', matches_scope)
        FROM dispositions WHERE $13 OR conflict ORDER BY ($13 AND conflict) DESC, id LIMIT 51),
      'movements', ARRAY(SELECT jsonb_build_object('sourceId', source_id, 'sourceType', source_type, 'expectedDelta', expected::text,
          'recordedDelta', recorded::text, 'entryCount', coalesce(entries, 0)::text, 'stockOnly', stock_only)
        FROM movement_checks WHERE $13 OR conflict ORDER BY ($13 AND conflict) DESC, source_type, source_id LIMIT 51)
    ) AS evidence, CASE WHEN $13 THEN jsonb_build_object(
      'receipts', (SELECT count(*)::text FROM receipt_checks),
      'allocations', (SELECT count(*)::text FROM dispositions),
      'movements', (SELECT count(*)::text FROM movement_checks)
    ) END AS "evidenceTotals"` : ''}
    FROM (SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
      CASE WHEN $10::boolean THEN (SELECT jsonb_build_object(
        'matched', count(*) FILTER (WHERE priority = 1)::text,
        'divergent', count(*) FILTER (WHERE priority = 0)::text,
        'byIssue', ARRAY(SELECT jsonb_build_object('issue', code, 'count', count(*)::text)
          FROM filtered CROSS JOIN LATERAL unnest(issues) AS issue(code) GROUP BY code ORDER BY code)
      ) FROM filtered) END AS summary) meta
    LEFT JOIN page ON true ORDER BY page.priority, page.sku`,
  [actor.companyId, actor.branchId, product || null, size + 1, status === undefined ? null : status === 'DIVERGENT', issue ?? null,
    priority ?? null, afterSku ?? null, paged, summary === '1', minPhysicalGap ?? null, maxPhysicalGap ?? null, ...(details ? [allEvidence] : [])]);
  const filters = { sku: product || null, limit: size,
    ...(status === undefined ? {} : { status }), ...(issue === undefined ? {} : { issue }),
    ...(details === undefined ? {} : { details }), ...(evidenceScope === undefined ? {} : { evidenceScope }),
    ...(pagination === undefined ? {} : { pagination }),
    ...(physicalGap === undefined ? {} : { physicalGap }),
    ...(minPhysicalGap === undefined ? {} : { minPhysicalGap }), ...(maxPhysicalGap === undefined ? {} : { maxPhysicalGap }),
    ...(cursor === undefined ? {} : { cursor }), ...(summary === undefined ? {} : { summary }) };
  const page = rows[0].sku === null ? [] : rows.slice(0, size);
  const truncated = rows.length > size;
  const last = page.at(-1);
  const report = { rows: page.map(({ priority, filteredCount, evidence, evidenceTotals, summary, physical_gap, physicalGapQuantity, ...row }) =>
    ({ ...row, ...(includeGap ? { physicalGapQuantity } : {}) })), truncated,
    ...(paged ? { filteredCount: rows[0].filteredCount, nextCursor: truncated ? `${last.priority}|${last.sku}` : null } : {}),
    ...(summary === '1' ? { summary: rows[0].summary } : {}) };
  if (details && page.length) {
    const { evidence, evidenceTotals } = page[0];
    report.evidence = Object.fromEntries(Object.entries(evidence).map(([kind, entries]) =>
      [kind, { entries: entries.slice(0, 50), truncated: entries.length > 50,
        ...(allEvidence ? { total: evidenceTotals[kind] } : {}) }]));
  }
  return { report, filters };
}

export async function listCustodyReconciliation(db, actor, selection) {
  return (await readCustodyReconciliation(db, actor, selection)).report;
}

export async function exportCustodyReconciliation(db, actor, selection) {
  const { report, filters } = await readCustodyReconciliation(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}
