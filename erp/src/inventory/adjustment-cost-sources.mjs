import { fail } from '../platform/errors.mjs';
import { readTracedAdjustment } from './adjustment-review.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pageSize = 50;

function exactNonNegative(value) {
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,41})$/.test(value) && value === value.trim()) return BigInt(value);
  return null;
}

function verifiedLine(line) {
  const quantity = exactNonNegative(line.quantity);
  const unitPrice = exactNonNegative(line.unitPriceMinor);
  const total = exactNonNegative(line.totalMinor);
  if (quantity === null || quantity === 0n || unitPrice === null || total === null || quantity * unitPrice !== total) return null;
  return { quantity, unitPrice, total };
}

function summarizeReference({ receipt, purchaseId, currency, entryId, ledgerMatches }, sku, adjustmentQuantity) {
  const { id: receiptId, occurredAt, items } = receipt;
  const lines = items.map(verifiedLine);
  const matching = items.map((item, index) => item.sku === sku ? lines[index] : null).filter(Boolean);
  const receiptTotal = exactNonNegative(receipt.totalMinor);
  const complete = items.filter(item => item.sku === sku).length === 1 && matching.length === 1
    && /^[A-Z]{3}$/.test(currency ?? '') && lines.every(Boolean)
    && lines.reduce((total, line) => total + line.total, 0n) === receiptTotal;
  const [line] = matching;
  const status = !complete ? 'INCOMPLETE_RECEIPT' : !entryId ? 'MISSING_LEDGER' : !ledgerMatches ? 'LEDGER_MISMATCH' : 'CONFIRMED_REFERENCE';
  return { purchaseId, receiptId, occurredAt, currency, entryId, status,
    receivedQuantity: line ? String(line.quantity) : null,
    unitPriceMinor: line ? String(line.unitPrice) : null,
    receiptLineTotalMinor: line ? String(line.total) : null,
    indicativeValueMinor: status === 'CONFIRMED_REFERENCE' ? String(line.unitPrice * adjustmentQuantity) : null };
}

async function readReferences(db, actor, adjustment, purchaseId, receiptId = null, inspectHistory = false) {
  const { rows } = await db.query(`
    WITH candidates AS (
      SELECT purchase.id, purchase.snapshot->>'currency' AS currency, receipt,
             (receipt->>'occurredAt')::timestamptz AS received_at
      FROM erp_purchase purchase
      CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'receipts') AS records(receipt)
      WHERE purchase.company_id = $1 AND purchase.branch_id = $2 AND ($5::uuid IS NULL OR purchase.id = $5)
        AND ($7::text IS NULL OR receipt->>'id' = $7)
        AND (receipt->>'status' = 'RECORDED' OR ($8::boolean AND receipt->>'status' = 'REVERSED'))
        AND (receipt->>'occurredAt')::timestamptz <= $4::timestamptz
        AND receipt->'items' @> jsonb_build_array(jsonb_build_object('sku', $3::text))
      ORDER BY received_at DESC, purchase.id, receipt->>'id' LIMIT $6
    )
    SELECT candidate.id AS "purchaseId", candidate.currency, candidate.receipt, journal.id::text AS "entryId",
      reversal.found AS "ledgerReversed",
      (journal.currency = candidate.currency AND journal.occurred_at = candidate.received_at
        AND journal.source_reference = candidate.receipt->>'id' AND journal.reversal_of IS NULL
        AND ledger.lines = 2
        AND ledger.inventory_debit::text = candidate.receipt->>'totalMinor'
        AND ledger.clearing_credit::text = candidate.receipt->>'totalMinor'
        AND NOT reversal.found
      ) AS "ledgerMatches"
    FROM candidates candidate
    LEFT JOIN erp_ledger_entry journal ON journal.company_id = $1 AND journal.branch_id = $2 AND journal.module = 'purchase'
      AND journal.document_id = candidate.id AND journal.source_type = 'receipt'
      AND journal.source_entry_id = candidate.receipt->>'journalId'
    CROSS JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1 FROM erp_ledger_entry reversal
        WHERE reversal.company_id = $1 AND reversal.branch_id = $2 AND reversal.module = 'purchase'
          AND reversal.document_id = candidate.id AND reversal.reversal_of = journal.source_entry_id
      ) AS found
    ) reversal
    LEFT JOIN LATERAL (
      SELECT count(*) AS lines,
        sum(debit_minor) FILTER (WHERE account = 'INVENTORY') AS inventory_debit,
        sum(credit_minor) FILTER (WHERE account = 'RECEIPT_CLEARING') AS clearing_credit
      FROM erp_ledger_line WHERE entry_id = journal.id
    ) ledger ON true
    ORDER BY candidate.received_at DESC, candidate.id, candidate.receipt->>'id'`,
  [actor.companyId, actor.branchId, adjustment.sku, adjustment.approvedAt, purchaseId ?? null, pageSize + 1, receiptId, inspectHistory]);
  const adjustmentQuantity = BigInt(adjustment.expectedDelta);
  return rows.map(row => {
    const reference = summarizeReference(row, adjustment.sku, adjustmentQuantity);
    if (inspectHistory && (row.receipt.status === 'REVERSED' || row.ledgerReversed)) {
      return { ...reference, status: 'REVERSED_REFERENCE', indicativeValueMinor: null };
    }
    return reference;
  });
}

export async function readInventoryAdjustmentReceiptSourceStatus(db, actor, adjustment, basis) {
  const { purchaseId, receiptId, entryId } = basis.receiptSource;
  const references = await readReferences(db, actor, adjustment, purchaseId, receiptId, true);
  if (!references.length) return 'MISSING_RECEIPT';
  if (references.length !== 1) return 'CHANGED_REFERENCE';
  const [current] = references;
  if (current.status !== 'CONFIRMED_REFERENCE') return current.status;
  if (current.entryId !== entryId || current.currency !== basis.currency || current.unitPriceMinor !== basis.unitCostMinor) {
    return 'CHANGED_REFERENCE';
  }
  return current.status;
}

function validPurchaseId(purchaseId) {
  return typeof purchaseId === 'string' && purchaseId.length === 36 && uuid.test(purchaseId);
}

export async function readInventoryAdjustmentCostSources(db, actor, countId, { purchaseId } = {}) {
  if (purchaseId !== undefined && !validPurchaseId(purchaseId)) {
    fail(400, 'Informe um identificador válido para o pedido de compra.', 'INVALID_INVENTORY_COST_SOURCE_PURCHASE');
  }
  const adjustment = await readTracedAdjustment(db, actor, countId);
  const references = await readReferences(db, actor, adjustment, purchaseId);
  return { schemaVersion: 1, mode: 'PURCHASE_RECEIPT_REFERENCE', countId: adjustment.countId, sku: adjustment.sku,
    cutoffAt: adjustment.approvedAt, quantityDelta: adjustment.expectedDelta, purchaseId: purchaseId?.toLowerCase() ?? null,
    references: references.slice(0, pageSize), truncated: references.length > pageSize };
}

export async function verifyInventoryAdjustmentReceiptSource(client, actor, adjustment, source) {
  const { purchaseId, receiptId } = source ?? {};
  if (!validPurchaseId(purchaseId) || typeof receiptId !== 'string' || !receiptId.trim() || receiptId.length > 120
    || receiptId.includes('\0') || receiptId !== receiptId.trim()) {
    fail(400, 'Informe o pedido e o identificador exato do recebimento.', 'INVALID_INVENTORY_COST_SOURCE_RECEIPT');
  }
  // A reversão do recebimento altera o pedido sob a mesma trava.
  const { rowCount } = await client.query(
    'SELECT id FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE',
    [actor.companyId, actor.branchId, purchaseId]);
  const references = rowCount ? await readReferences(client, actor, adjustment, purchaseId, receiptId) : [];
  if (references.length !== 1 || references[0].status !== 'CONFIRMED_REFERENCE'
    || references[0].unitPriceMinor.length > 26) {
    fail(409, 'O recebimento precisa estar vigente, conferido no razão e vinculado ao SKU e à filial do ajuste.',
      'INVENTORY_COST_SOURCE_NOT_CONFIRMED');
  }
  return references[0];
}
