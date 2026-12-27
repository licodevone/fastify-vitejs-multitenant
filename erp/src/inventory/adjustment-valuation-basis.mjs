import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { previewInventoryAdjustmentValuation, readInventoryAdjustment, readTracedAdjustment } from './adjustment-review.mjs';
import { readInventoryAdjustmentReceiptSourceStatus, verifyInventoryAdjustmentReceiptSource } from './adjustment-cost-sources.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const columns = `id, count_id AS "countId", movement_id::text AS "movementId", currency,
  unit_cost_minor::text AS "unitCostMinor", quantity_delta::text AS "quantityDelta", value_delta_minor::text AS "valueDeltaMinor",
  evidence_reference AS "evidenceReference", reason, status, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason",
  CASE WHEN source_purchase_id IS NOT NULL THEN jsonb_build_object(
    'purchaseId', source_purchase_id, 'receiptId', source_receipt_id, 'entryId', source_ledger_entry_id::text
  ) END AS "receiptSource"`;
const pageSize = 100;
const withdrawalColumns = `id, status, reason, source_status AS "sourceStatus", created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason", review_source_status AS "reviewSourceStatus"`;

function scope(actor, countId, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às bases documentais de ajuste.', 'INVENTORY_ADJUSTMENT_BASIS_DENIED');
  }
  if (typeof countId !== 'string' || !uuid.test(countId)) {
    fail(400, 'Informe uma contagem válida.', 'INVALID_INVENTORY_ADJUSTMENT_ID');
  }
  return [actor.companyId, actor.branchId, countId];
}

function requiredText(value, limit, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit || text.includes('\0')) {
    fail(400, `Informe ${label} com até ${limit} caracteres.`, 'INVENTORY_ADJUSTMENT_BASIS_INVALID_TEXT');
  }
  return text;
}

export async function listInventoryAdjustmentValuationBases(db, actor, countId) {
  const keys = scope(actor, countId, ['accounting_manager', 'controller']);
  const { rows: [report] } = await db.query(`SELECT ARRAY(
      SELECT row_to_json(entry) FROM (
        SELECT ${columns}, (SELECT row_to_json(request) FROM (
          SELECT ${withdrawalColumns} FROM erp_inventory_adjustment_basis_withdrawal
          WHERE basis_id = basis.id ORDER BY sequence DESC LIMIT 1
        ) request) AS "latestWithdrawal" FROM erp_inventory_adjustment_valuation_basis basis
        WHERE basis.company_id = $1 AND basis.branch_id = $2 AND basis.count_id = $3
        ORDER BY basis.sequence DESC LIMIT $4
      ) entry
    ) AS bases FROM erp_inventory_count
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND status = 'APPROVED'`, [...keys, pageSize + 1]);
  if (!report) fail(404, 'Contagem aprovada não encontrada nesta filial.', 'INVENTORY_ADJUSTMENT_NOT_FOUND');
  const bases = report.bases.slice(0, pageSize);
  const approved = bases.find(basis => basis.status === 'APPROVED' && basis.receiptSource);
  if (approved) {
    const adjustment = await readInventoryAdjustment(db, actor, countId);
    approved.receiptSourceStatus = await readInventoryAdjustmentReceiptSourceStatus(db, actor, adjustment, approved);
  }
  return { bases, truncated: report.bases.length > pageSize };
}

export async function exportInventoryAdjustmentValuationBasis(db, actor, countId, basisId) {
  const keys = scope(actor, countId, ['accounting_manager', 'controller']);
  if (typeof basisId !== 'string' || !uuid.test(basisId)) {
    fail(404, 'Base documental não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND');
  }
  const { rows: [basis] } = await db.query(`SELECT ${columns} FROM erp_inventory_adjustment_valuation_basis
    WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4`, [...keys, basisId]);
  if (!basis) fail(404, 'Base documental não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND');
  const adjustment = await readInventoryAdjustment(db, actor, countId);
  if (basis.receiptSource) {
    basis.receiptSourceStatus = await readInventoryAdjustmentReceiptSourceStatus(db, actor, adjustment, basis);
  }
  const movementId = adjustment.status === 'TRACE_CONFIRMED' ? adjustment.movements[0].id : null;
  const { rows: withdrawals } = await db.query(`SELECT ${withdrawalColumns} FROM erp_inventory_adjustment_basis_withdrawal
    WHERE basis_id = $1 ORDER BY sequence DESC`, [basisId]);
  return {
    schemaVersion: 1,
    basis,
    currentTrace: { status: adjustment.status, movementId, movementConfirmed: movementId === basis.movementId },
    ...(withdrawals.length ? { withdrawals } : {}),
  };
}

async function lockBasisForWithdrawal(client, keys, basisId) {
  if (typeof basisId !== 'string' || basisId.length !== 36 || !uuid.test(basisId)) {
    fail(404, 'Base documental não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND');
  }
  const { rows: [basis] } = await client.query(`SELECT ${columns} FROM erp_inventory_adjustment_valuation_basis
    WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4 FOR UPDATE`, [...keys, basisId]);
  if (!basis) fail(404, 'Base documental não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND');
  return basis;
}

async function confirmInvalidReceiptSource(client, actor, countId, basis) {
  if (basis.status !== 'APPROVED' || !basis.receiptSource) {
    fail(409, 'A retirada exige uma base aprovada vinculada a recebimento.', 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_INELIGIBLE');
  }
  await client.query('SELECT id FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE',
    [actor.companyId, actor.branchId, basis.receiptSource.purchaseId]);
  const adjustment = await readInventoryAdjustment(client, actor, countId);
  const status = await readInventoryAdjustmentReceiptSourceStatus(client, actor, adjustment, basis);
  if (status === 'CONFIRMED_REFERENCE') {
    fail(409, 'O recebimento vinculado permanece vigente e conferido.', 'INVENTORY_ADJUSTMENT_BASIS_SOURCE_STILL_VALID');
  }
  return status;
}

export async function createInventoryAdjustmentBasisWithdrawal(client, actor, countId, basisId, input = {}) {
  const keys = scope(actor, countId, ['accounting_manager']);
  const reason = requiredText(input.reason, 400, 'a justificativa da retirada');
  const basis = await lockBasisForWithdrawal(client, keys, basisId);
  const sourceStatus = await confirmInvalidReceiptSource(client, actor, countId, basis);
  const { rows: [withdrawal] } = await client.query(`INSERT INTO erp_inventory_adjustment_basis_withdrawal
    (id, basis_id, reason, source_status, created_by) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (basis_id) WHERE status IN ('PENDING', 'APPROVED') DO NOTHING RETURNING ${withdrawalColumns}`,
  [randomUUID(), basisId, reason, sourceStatus, actor.id]);
  if (!withdrawal) fail(409, 'A base já possui uma retirada em revisão.', 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_EXISTS');
  return withdrawal;
}

export async function reviewInventoryAdjustmentBasisWithdrawal(client, actor, countId, basisId, withdrawalId, input = {}) {
  const keys = scope(actor, countId, ['controller']);
  if (!['approve', 'reject'].includes(input.decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'INVENTORY_ADJUSTMENT_BASIS_INVALID_DECISION');
  }
  const reason = requiredText(input.reason, 400, 'a justificativa');
  if (typeof withdrawalId !== 'string' || withdrawalId.length !== 36 || !uuid.test(withdrawalId)) {
    fail(404, 'Solicitação de retirada não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_NOT_FOUND');
  }
  const basis = await lockBasisForWithdrawal(client, keys, basisId);
  const { rows: [request] } = await client.query(`SELECT ${withdrawalColumns} FROM erp_inventory_adjustment_basis_withdrawal
    WHERE basis_id = $1 AND id = $2`, [basisId, withdrawalId]);
  if (!request) fail(404, 'Solicitação de retirada não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_NOT_FOUND');
  if (request.createdBy === actor.id) fail(403, 'A retirada exige revisão independente.', 'INVENTORY_ADJUSTMENT_BASIS_SEGREGATION');
  if (request.status !== 'PENDING') fail(409, 'A retirada já recebeu uma decisão.', 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_REVIEWED');
  const approve = input.decision === 'approve';
  let sourceStatus = null;
  if (approve) {
    sourceStatus = await confirmInvalidReceiptSource(client, actor, countId, basis);
    const { rowCount } = await client.query(`SELECT 1 FROM erp_inventory_adjustment_valuation_reconciliation
      WHERE basis_id = $1 AND status = 'PENDING'`, [basisId]);
    if (rowCount) {
      fail(409, 'Resolva a conferência de valoração pendente antes de retirar a base.', 'INVENTORY_ADJUSTMENT_BASIS_WITHDRAWAL_RECONCILIATION_PENDING');
    }
  }
  const { rows: [withdrawal] } = await client.query(`UPDATE erp_inventory_adjustment_basis_withdrawal SET status = $3,
    reviewed_by = $4, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $5, review_source_status = $6
    WHERE basis_id = $1 AND id = $2 RETURNING ${withdrawalColumns}`,
  [basisId, withdrawalId, approve ? 'APPROVED' : 'REJECTED', actor.id, reason, sourceStatus]);
  if (approve) {
    await client.query("UPDATE erp_inventory_adjustment_valuation_basis SET status = 'WITHDRAWN' WHERE id = $1", [basisId]);
  }
  return withdrawal;
}

export async function createInventoryAdjustmentValuationBasis(client, actor, countId, input = {}) {
  const keys = scope(actor, countId, ['accounting_manager']);
  const reason = requiredText(input.reason, 400, 'a justificativa');
  let source;
  let scenario;
  let evidenceReference;
  if (input.receiptSource !== undefined) {
    if (['currency', 'unitCostMinor', 'evidenceReference'].some(field => Object.hasOwn(input, field))) {
      fail(400, 'A referência de recebimento fornece a moeda, o custo e a evidência da proposta.',
        'INVENTORY_ADJUSTMENT_BASIS_MIXED_SOURCE');
    }
    const adjustment = await readTracedAdjustment(client, actor, countId);
    source = await verifyInventoryAdjustmentReceiptSource(client, actor, adjustment, input.receiptSource);
    scenario = { adjustment, quantityDelta: adjustment.expectedDelta, currency: source.currency, unitCostMinor: source.unitPriceMinor };
    evidenceReference = 'Recebimento ' + source.receiptId;
  } else {
    evidenceReference = requiredText(input.evidenceReference, 160, 'a referência documental');
    scenario = await previewInventoryAdjustmentValuation(client, actor, countId, input);
  }
  const { currency, unitCostMinor, quantityDelta, adjustment } = scenario;
  const { rows: [basis] } = await client.query(`INSERT INTO erp_inventory_adjustment_valuation_basis
    (company_id, branch_id, count_id, id, movement_id, quantity_delta, currency, unit_cost_minor, evidence_reference, reason, created_by,
      source_purchase_id, source_receipt_id, source_ledger_entry_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (count_id) WHERE status IN ('PENDING', 'APPROVED') DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), adjustment.movements[0].id, quantityDelta, currency, unitCostMinor, evidenceReference, reason, actor.id,
    source?.purchaseId ?? null, source?.receiptId ?? null, source?.entryId ?? null]);
  if (!basis) fail(409, 'A contagem já possui uma base em revisão ou aprovada.', 'INVENTORY_ADJUSTMENT_BASIS_EXISTS');
  return basis;
}

export async function reviewInventoryAdjustmentValuationBasis(client, actor, countId, basisId, input = {}) {
  const keys = scope(actor, countId, ['controller']);
  if (typeof basisId !== 'string' || !uuid.test(basisId)) fail(404, 'Base documental não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND');
  if (!['approve', 'reject'].includes(input.decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'INVENTORY_ADJUSTMENT_BASIS_INVALID_DECISION');
  }
  const reason = requiredText(input.reason, 400, 'a justificativa');
  const params = [...keys, basisId];
  const { rows: [current] } = await client.query(`SELECT ${columns} FROM erp_inventory_adjustment_valuation_basis
    WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4 FOR UPDATE`, params);
  if (!current) fail(404, 'Base documental não encontrada.', 'INVENTORY_ADJUSTMENT_BASIS_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'A base exige revisão independente.', 'INVENTORY_ADJUSTMENT_BASIS_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A base já recebeu uma decisão.', 'INVENTORY_ADJUSTMENT_BASIS_REVIEWED');
  if (input.decision === 'approve') {
    const preview = await previewInventoryAdjustmentValuation(client, actor, countId, current);
    if (preview.adjustment.movements[0].id !== current.movementId || preview.quantityDelta !== current.quantityDelta) {
      fail(409, 'O movimento conferido difere da evidência proposta.', 'INVENTORY_ADJUSTMENT_BASIS_MOVEMENT_CHANGED');
    }
    if (current.receiptSource) {
      const source = await verifyInventoryAdjustmentReceiptSource(client, actor, preview.adjustment, current.receiptSource);
      if (source.entryId !== current.receiptSource.entryId || source.currency !== current.currency || source.unitPriceMinor !== current.unitCostMinor) {
        fail(409, 'A referência conferida difere da evidência proposta.', 'INVENTORY_ADJUSTMENT_BASIS_SOURCE_CHANGED');
      }
    }
  }
  const { rows: [basis] } = await client.query(`UPDATE erp_inventory_adjustment_valuation_basis
    SET status = $5, review_reason = $6, reviewed_by = $7, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4 RETURNING ${columns}`,
  [...params, input.decision === 'approve' ? 'APPROVED' : 'REJECTED', reason, actor.id]);
  return basis;
}
