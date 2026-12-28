import { fail } from '../platform/errors.mjs';

const readers = new Set(['warehouse', 'controller']);
const identifier = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const lotLimit = 25;
const eventLimit = 50;

export async function getTransferredLotTrace(db, actor, { sku, lotCode, originBranchId, reportId, reconcileDispatches, dispatchStatus } = {}) {
  if (!actor?.companyId || !actor.branchId || !readers.has(actor.role)) {
    fail(403, 'Perfil sem acesso à rastreabilidade da custódia.', 'CUSTODY_TRACE_ACCESS_DENIED');
  }
  const product = typeof sku === 'string' ? sku.trim().toUpperCase() : '';
  const code = typeof lotCode === 'string' ? lotCode.trim().toUpperCase() : '';
  if (!identifier.test(product) || !identifier.test(code)) {
    fail(400, 'Informe SKU e código de lote válidos.', 'INVALID_CUSTODY_TRACE_FILTER');
  }
  const origin = typeof originBranchId === 'string' ? originBranchId.trim() : originBranchId;
  if (origin !== undefined && (typeof origin !== 'string' || !origin || origin.length > 120 || /[\u0000-\u001f\u007f]/.test(origin))) {
    fail(400, 'Informe um identificador válido de filial de origem.', 'INVALID_CUSTODY_TRACE_ORIGIN');
  }
  if (reportId !== undefined && (typeof reportId !== 'string' || reportId.length !== 36 || !uuid.test(reportId))) {
    fail(400, 'Informe o UUID completo do apontamento de produção.', 'INVALID_CUSTODY_TRACE_REPORT');
  }
  if (reconcileDispatches !== undefined && reconcileDispatches !== '1') {
    fail(400, 'Use reconcileDispatches=1 para conferir os recebimentos por despacho.', 'INVALID_CUSTODY_TRACE_RECONCILIATION');
  }
  if (dispatchStatus !== undefined && !['MATCHED', 'DIVERGENT'].includes(dispatchStatus)) {
    fail(400, 'Selecione uma situação válida para a conferência dos despachos.', 'INVALID_CUSTODY_TRACE_DISPATCH_STATUS');
  }
  const filteringDispatches = dispatchStatus !== undefined;
  const checkDispatches = reconcileDispatches === '1' || filteringDispatches;
  const report = reportId?.toLowerCase();
  const { rows } = await db.query(`WITH dispatched AS (
      SELECT transfer.id, transfer.origin_branch_id AS "originBranchId", transfer.reference,
        dispatch.report_id, dispatch.quantity, event.occurred_at AS "dispatchedAt", event.actor_id AS "dispatchedBy"
      FROM erp_stock_transfer transfer
      JOIN erp_transferred_lot_dispatch dispatch ON dispatch.transfer_id = transfer.id
      JOIN erp_stock_transfer_event event ON event.transfer_id = transfer.id AND event.action = 'dispatch'
      WHERE transfer.company_id = $1 AND transfer.destination_branch_id = $2 AND dispatch.sku = $3 AND dispatch.lot_code = $4
        AND ($7::text IS NULL OR transfer.origin_branch_id = $7) AND ($8::uuid IS NULL OR dispatch.report_id = $8)
    ), sources AS (
      SELECT report_id, "originBranchId", sum(quantity) AS quantity
      FROM dispatched GROUP BY report_id, "originBranchId" ORDER BY "originBranchId", report_id LIMIT $5
    ), receipts AS (
      SELECT dispatch.report_id, dispatch.reference AS "transferReference", custody.transfer_id AS "transferId",
        custody.receipt_id, receipt.reference AS "receiptReference", receipt.occurred_at AS "receivedAt",
        receipt.actor_id AS "receivedBy", custody.quantity, custody.available, coalesce(issued.quantity, 0) AS issued,
        coalesce(issued.reversed, 0) AS reversed
      FROM dispatched dispatch JOIN sources source USING (report_id)
      JOIN erp_transferred_lot_custody_balance custody ON custody.transfer_id = dispatch.id
        AND custody.company_id = $1 AND custody.branch_id = $2 AND custody.sku = $3 AND custody.lot_code = $4
      JOIN erp_stock_transfer_receipt receipt ON receipt.id = custody.receipt_id AND receipt.transfer_id = custody.transfer_id
      LEFT JOIN LATERAL (
        SELECT sum(allocation.quantity) FILTER (WHERE review.issue_id IS NULL) AS quantity,
          sum(allocation.quantity) FILTER (WHERE review.issue_id IS NOT NULL) AS reversed
        FROM erp_transferred_lot_release_allocation allocation
        JOIN erp_transferred_lot_release request ON request.id = allocation.release_id AND request.purpose = 'ISSUE'
        LEFT JOIN erp_custody_issue_reversal_review review ON review.issue_id = request.id AND review.status = 'APPROVED'
        WHERE allocation.receipt_id = custody.receipt_id AND allocation.sku = custody.sku AND allocation.lot_code = custody.lot_code
      ) issued ON true
    )
    SELECT source.report_id AS "reportId", source."originBranchId", branch.name AS "originBranchName",
      report.order_id AS "productionOrderId", report.reported_at AS "producedAt",
      to_char(expiry.expires_on, 'YYYY-MM-DD') AS "expiresOn",
      exists (SELECT 1 FROM erp_production_lot_active_quality_hold hold WHERE hold.report_id = source.report_id) AS "qualityHeld",
      source.quantity::text AS "dispatchedQuantity", totals.received::text AS "receivedQuantity",
      (source.quantity - totals.received)::text AS "inTransitQuantity",
      (totals.received - totals.protected - totals.issued)::text AS "releasedQuantity", totals.issued::text AS "issuedQuantity",
      totals.reversed::text AS "reversedQuantity",
      totals.protected::text AS "protectedQuantity", dispatch_history.events AS dispatches, receipt_history.events AS receipts,
      ${filteringDispatches ? 'dispatch_history.summary AS "dispatchSummary",' : ''}
      disposition_history.releases, disposition_history.issues, reversal_history.events AS reversals
    FROM sources source
    JOIN erp_branch branch ON branch.company_id = $1 AND branch.id = source."originBranchId"
    JOIN erp_production_report report ON report.id = source.report_id
    LEFT JOIN erp_production_lot_expiry expiry ON expiry.report_id = source.report_id
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(quantity), 0) AS received, coalesce(sum(available), 0) AS protected,
        coalesce(sum(issued), 0) AS issued, coalesce(sum(reversed), 0) AS reversed
      FROM receipts WHERE report_id = source.report_id
    ) totals
    CROSS JOIN LATERAL (
      WITH checked AS (
        SELECT entry.*${checkDispatches ? `, jsonb_build_object(
          'documentedReceivedQuantity', check_totals.documented::text, 'custodyReceivedQuantity', check_totals.custody::text,
          'pendingReceiptQuantity', greatest(entry.quantity::numeric - check_totals.documented, 0)::text,
          'issues', array_remove(ARRAY[
            CASE WHEN check_totals.documented > entry.quantity::numeric THEN 'RECEIPT_OVER_DISPATCH' END,
            CASE WHEN check_totals.mismatch THEN 'CUSTODY_RECEIPT_MISMATCH' END
          ], NULL)) AS reconciliation` : ''}
      FROM (SELECT id AS "transferId", reference, "dispatchedAt", "dispatchedBy", quantity::text
            FROM dispatched WHERE report_id = source.report_id
            ${filteringDispatches ? '' : 'ORDER BY "dispatchedAt" DESC, id DESC LIMIT $6'}) entry
      ${checkDispatches ? `CROSS JOIN LATERAL (
        WITH documented AS (
          SELECT receipt.id AS receipt_id, sum((item->>'quantity')::numeric) AS quantity
          FROM erp_stock_transfer_receipt receipt CROSS JOIN LATERAL jsonb_array_elements(receipt.items) item
          WHERE receipt.transfer_id = entry."transferId" AND item->>'sku' = $3 AND item->>'lotCode' = $4
          GROUP BY receipt.id
        ), recorded AS (
          SELECT receipt_id, quantity FROM receipts WHERE "transferId" = entry."transferId"
        )
        SELECT coalesce(sum(documented.quantity), 0) AS documented, coalesce(sum(recorded.quantity), 0) AS custody,
          bool_or(documented.quantity IS DISTINCT FROM recorded.quantity) AS mismatch
        FROM documented FULL JOIN recorded USING (receipt_id)
      ) check_totals` : ''}
      ), page AS (
        SELECT * FROM checked
        ${filteringDispatches ? "WHERE (jsonb_array_length(reconciliation->'issues') > 0) = $9::boolean" : ''}
        ORDER BY "dispatchedAt" DESC, "transferId" DESC LIMIT $6
      )
      SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY page."dispatchedAt" DESC, page."transferId" DESC), '[]') AS events
        ${filteringDispatches ? `, (SELECT jsonb_build_object('matched',
          count(*) FILTER (WHERE jsonb_array_length(reconciliation->'issues') = 0)::text, 'divergent',
          count(*) FILTER (WHERE jsonb_array_length(reconciliation->'issues') > 0)::text) FROM checked) AS summary` : ''}
      FROM page
    ) dispatch_history
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(to_jsonb(entry) - 'receipt_id' ORDER BY entry."receivedAt" DESC, entry.receipt_id DESC), '[]') AS events
      FROM (SELECT "transferId", "transferReference", receipt_id::text AS "receiptId", "receiptReference", "receivedAt", "receivedBy",
              quantity::text, available::text AS "protectedQuantity", receipt_id
            FROM receipts WHERE report_id = source.report_id ORDER BY "receivedAt" DESC, receipt_id DESC LIMIT $6) entry
    ) receipt_history
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(to_jsonb(entry) - ARRAY['purpose','ordinal'] ORDER BY ordinal) FILTER (WHERE purpose = 'RELEASE'), '[]') AS releases,
             coalesce(jsonb_agg(to_jsonb(entry) - ARRAY['purpose','ordinal'] ORDER BY ordinal) FILTER (WHERE purpose = 'ISSUE'), '[]') AS issues
      FROM (SELECT request.id, request.purpose, request.quantity::text, request.evidence_reference AS "evidenceReference",
              request.created_at AS "createdAt", request.created_by AS "createdBy", coalesce(review.status, 'PENDING') AS status,
              review.reviewed_at AS "reviewedAt", review.reviewed_by AS "reviewedBy",
              row_number() OVER (PARTITION BY request.purpose ORDER BY request.created_at DESC, request.id DESC) AS ordinal
            FROM erp_transferred_lot_release request
            LEFT JOIN erp_transferred_lot_release_review review ON review.release_id = request.id
            WHERE request.company_id = $1 AND request.branch_id = $2 AND request.report_id = source.report_id
            ) entry WHERE ordinal <= $6
    ) disposition_history
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(to_jsonb(entry) ORDER BY entry."createdAt" DESC, entry.id DESC), '[]') AS events
      FROM (SELECT reversal.id, reversal.issue_id AS "issueId", issue.quantity::text, reversal.evidence_reference AS "evidenceReference",
              reversal.created_at AS "createdAt", reversal.created_by AS "createdBy", coalesce(review.status, 'PENDING') AS status,
              review.reviewed_at AS "reviewedAt", review.reviewed_by AS "reviewedBy"
            FROM erp_custody_issue_reversal reversal JOIN erp_transferred_lot_release issue ON issue.id = reversal.issue_id
            LEFT JOIN erp_custody_issue_reversal_review review ON review.reversal_id = reversal.id
            WHERE reversal.company_id = $1 AND reversal.branch_id = $2 AND issue.report_id = source.report_id
            ORDER BY reversal.created_at DESC, reversal.id DESC LIMIT $6) entry
    ) reversal_history
    ORDER BY source."originBranchId", source.report_id`, [actor.companyId, actor.branchId, product, code, lotLimit + 1, eventLimit + 1,
    origin ?? null, report ?? null, ...(filteringDispatches ? [dispatchStatus === 'DIVERGENT'] : [])]);
  const lots = rows.slice(0, lotLimit).map(({ dispatches, receipts, releases, issues, reversals, ...lot }) => ({ ...lot,
    dispatches: dispatches.slice(0, eventLimit), receipts: receipts.slice(0, eventLimit), releases: releases.slice(0, eventLimit),
    issues: issues.slice(0, eventLimit), reversals: reversals.slice(0, eventLimit),
    historyTruncated: [dispatches, receipts, releases, issues, reversals].some(events => events.length > eventLimit),
  }));
  const filters = { ...(origin === undefined ? {} : { originBranchId: origin }), ...(report === undefined ? {} : { reportId: report }),
    ...(dispatchStatus === undefined ? {} : { dispatchStatus }),
    ...(reconcileDispatches === undefined ? {} : { reconcileDispatches }) };
  return { sku: product, lotCode: code, lots, truncated: rows.length > lotLimit,
    ...(Object.keys(filters).length ? { filters } : {}) };
}

export async function exportTransferredLotTrace(db, actor, filters) {
  return { schemaVersion: 1, ...await getTransferredLotTrace(db, actor, filters) };
}
