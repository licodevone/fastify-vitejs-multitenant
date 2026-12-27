import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const pageSize = 100;
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const issueData = `issue.id AS "issueId", issue.report_id AS "reportId", lot.lot_sku AS sku,
  lot.lot_code AS "lotCode", lot.lot_branch_id AS "originBranchId", issue.quantity::text`;
const original = `erp_transferred_lot_release issue JOIN erp_production_report lot ON lot.id = issue.report_id
  JOIN erp_transferred_lot_release_review original_review ON original_review.release_id = issue.id AND original_review.status = 'APPROVED'`;
const records = `SELECT reversal.id, ${issueData}, reversal.evidence_reference AS "evidenceReference",
    reversal.reason, reversal.created_by AS "createdBy", reversal.created_at AS "createdAt",
    coalesce(review.status, 'PENDING') AS status, review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt",
    review.reason AS "reviewReason"
  FROM ${original} JOIN erp_custody_issue_reversal reversal ON reversal.issue_id = issue.id
  LEFT JOIN erp_custody_issue_reversal_review review ON review.reversal_id = reversal.id
  WHERE reversal.company_id = $1 AND reversal.branch_id = $2`;
const hasActive = `SELECT 1 FROM erp_custody_issue_reversal request
  LEFT JOIN erp_custody_issue_reversal_review review ON review.reversal_id = request.id
  WHERE request.issue_id = issue.id AND review.status IS DISTINCT FROM 'REJECTED'`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso ao estorno da baixa em custódia.', 'CUSTODY_ISSUE_REVERSAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'INVALID_CUSTODY_ISSUE_REVERSAL_ID');
  return value;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_CUSTODY_ISSUE_REVERSAL_INPUT');
  }
  return value.trim();
}

async function lockIssue(client, params, issueId) {
  const { rowCount } = await client.query(`SELECT issue.id FROM ${original}
    WHERE issue.company_id = $1 AND issue.branch_id = $2 AND issue.id = $3 AND issue.purpose = 'ISSUE' FOR UPDATE OF issue`, [...params, issueId]);
  if (!rowCount) fail(404, 'Baixa aprovada não encontrada nesta filial.', 'CUSTODY_ISSUE_NOT_FOUND');
}

async function readRequest(client, params, id) {
  const { rows: [request] } = await client.query(`${records} AND reversal.id = $3`, [...params, id]);
  if (!request) fail(404, 'Estorno não encontrado nesta filial.', 'CUSTODY_ISSUE_REVERSAL_NOT_FOUND');
  return request;
}

async function readCustodyIssueReversals(db, actor, { status, sku, issueId, limit, cursor } = {}) {
  const params = scope(actor, ['warehouse', 'controller']);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para o estorno.', 'INVALID_CUSTODY_ISSUE_REVERSAL_STATUS');
  }
  const product = sku === undefined ? undefined : requiredText(sku, 'o SKU completo', 120);
  const issue = issueId === undefined ? undefined : identifier(issueId).toLowerCase();
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 estornos.', 'INVALID_CUSTODY_ISSUE_REVERSAL_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Use um cursor de estorno desta filial.', 'INVALID_CUSTODY_ISSUE_REVERSAL_CURSOR');
  }
  const after = cursor?.toLowerCase();
  const paged = limit !== undefined || cursor !== undefined;
  const { rows: [result] } = await db.query(`WITH filtered AS NOT MATERIALIZED (
      ${records} AND ($4::text IS NULL OR coalesce(review.status, 'PENDING') = $4)
        AND ($5::text IS NULL OR lot.lot_sku = $5) AND ($6::uuid IS NULL OR issue.id = $6)
    ), anchor AS (
      SELECT created_at, id FROM erp_custody_issue_reversal WHERE company_id = $1 AND branch_id = $2 AND id = $7::uuid
    ), page AS (
      SELECT * FROM filtered WHERE $7::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $3
    ) SELECT ARRAY(SELECT to_jsonb(page) FROM page ORDER BY "createdAt" DESC, id DESC) AS reversals,
    CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
    ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
    ARRAY(SELECT to_jsonb(entry) FROM (
      SELECT ${issueData}, issue.evidence_reference AS "evidenceReference" FROM ${original}
      WHERE issue.company_id = $1 AND issue.branch_id = $2 AND issue.purpose = 'ISSUE' AND NOT EXISTS (${hasActive})
        AND ($5::text IS NULL OR lot.lot_sku = $5) AND ($6::uuid IS NULL OR issue.id = $6)
      ORDER BY original_review.reviewed_at DESC, issue.id DESC LIMIT $9
    ) entry) AS "eligibleIssues"`, [...params, size + 1, status ?? null, product ?? null, issue ?? null, after ?? null, paged, pageSize + 1]);
  if (!result.cursorFound) fail(400, 'Use um cursor de estorno desta filial.', 'INVALID_CUSTODY_ISSUE_REVERSAL_CURSOR');
  const { reversals, eligibleIssues } = result;
  const eligibleTruncated = eligibleIssues.length > pageSize;
  const nextCursor = reversals.length > size ? reversals[size - 1].id : null;
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ sku: product, issueId: issue, cursor: after,
    limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { reversals: reversals.slice(0, size), eligibleIssues: eligibleIssues.slice(0, pageSize),
    truncated: nextCursor !== null || eligibleTruncated, ...(paged ? { total: result.total, nextCursor, eligibleTruncated } : {}) } };
}

export async function listCustodyIssueReversals(db, actor, selection) {
  return (await readCustodyIssueReversals(db, actor, selection)).report;
}

export async function exportCustodyIssueReversals(db, actor, selection) {
  const { filters, report } = await readCustodyIssueReversals(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function exportCustodyIssueReversalDossier(db, actor, id) {
  const params = scope(actor, ['warehouse', 'controller']);
  const reversal = await readRequest(db, params, identifier(id));
  const { rows: [evidence] } = await db.query(`WITH allocations AS (
      SELECT receipt.id::text AS "receiptId", receipt.reference AS "receiptReference",
        transfer.id AS "transferId", transfer.reference AS "transferReference", allocation.quantity::text,
        allocation.sku, allocation.lot_code AS "lotCode"
      FROM erp_transferred_lot_release_allocation allocation
      JOIN erp_stock_transfer_receipt receipt ON receipt.id = allocation.receipt_id
      JOIN erp_stock_transfer transfer ON transfer.id = receipt.transfer_id
      WHERE allocation.release_id = $3 AND transfer.company_id = $1 AND transfer.destination_branch_id = $2
      ORDER BY receipt.id, allocation.sku, allocation.lot_code LIMIT $5
    ), movements AS (
      SELECT id, source_type AS type, source_id AS "sourceId", sku, occurred_at AS "occurredAt",
        on_hand_delta::text AS "onHandDelta", reserved_delta::text AS "reservedDelta"
      FROM erp_stock_movement WHERE company_id = $1 AND branch_id = $2
        AND ((source_type = 'custody_lot_issue' AND source_id = $3)
          OR (source_type = 'custody_lot_issue_reversal' AND source_id = $4))
      ORDER BY id LIMIT $5
    )
    SELECT jsonb_build_object('id', issue.id, 'evidenceReference', issue.evidence_reference, 'reason', issue.reason,
      'createdBy', issue.created_by, 'createdAt', issue.created_at, 'reviewedBy', original_review.reviewed_by,
      'reviewedAt', original_review.reviewed_at, 'reviewReason', original_review.reason) AS issue,
      ARRAY(SELECT row_to_json(allocation) FROM allocations allocation
        ORDER BY allocation."receiptId"::bigint, allocation.sku, allocation."lotCode") AS allocations,
      ARRAY(SELECT to_jsonb(movement) || jsonb_build_object('id', movement.id::text) FROM movements movement
        ORDER BY movement.id) AS movements
    FROM ${original} WHERE issue.company_id = $1 AND issue.branch_id = $2 AND issue.id = $3`,
  [...params, reversal.issueId, reversal.id, pageSize + 1]);
  const { issue, allocations, movements } = evidence;
  return { schemaVersion: 1, reversal, issue, allocations: allocations.slice(0, pageSize), movements: movements.slice(0, pageSize),
    truncated: allocations.length > pageSize || movements.length > pageSize };
}

export async function createCustodyIssueReversal(client, actor, { issueId, evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  issueId = identifier(issueId);
  const evidence = requiredText(evidenceReference, 'a referência da conferência do retorno físico', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  await lockIssue(client, params, issueId);
  const { rowCount } = await client.query(`SELECT 1 FROM erp_transferred_lot_release issue
    WHERE issue.id = $1 AND EXISTS (${hasActive})`, [issueId]);
  if (rowCount) fail(409, 'A baixa já tem um estorno pendente ou aprovado.', 'CUSTODY_ISSUE_REVERSAL_CONFLICT');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_custody_issue_reversal (id, company_id, branch_id, issue_id, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, ...params, issueId, evidence, explanation, actor.id]);
  return readRequest(client, params, id);
}

export async function reviewCustodyIssueReversal(client, actor, id, { decision, reason } = {}) {
  const params = scope(actor, ['controller']);
  id = identifier(id);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe uma decisão válida.', 'INVALID_CUSTODY_ISSUE_REVERSAL_DECISION');
  const explanation = requiredText(reason, 'a justificativa', 400);
  const { issueId } = await readRequest(client, params, id);
  await lockIssue(client, params, issueId);
  const request = await readRequest(client, params, id);
  if (request.createdBy === actor.id) fail(403, 'O estorno exige revisão independente.', 'CUSTODY_ISSUE_REVERSAL_SEGREGATION');
  if (request.status !== 'PENDING') fail(409, 'O estorno já foi revisado.', 'CUSTODY_ISSUE_REVERSAL_ALREADY_REVIEWED');
  if (decision === 'approve') {
    const { rows: [originalEffect] } = await client.query(`SELECT
      (SELECT sum(quantity)::text FROM erp_transferred_lot_release_allocation WHERE release_id = $4) AS "allocatedQuantity",
      count(*)::text AS "movementCount", sum(-on_hand_delta)::text AS "physicalQuantity"
      FROM erp_stock_movement WHERE company_id = $1 AND branch_id = $2 AND sku = $3
        AND source_type = 'custody_lot_issue' AND source_id = $4 AND on_hand_delta < 0 AND reserved_delta = 0`,
    [...params, request.sku, issueId]);
    if (originalEffect.movementCount !== '1' || originalEffect.allocatedQuantity !== request.quantity || originalEffect.physicalQuantity !== request.quantity) {
      fail(409, 'A baixa original diverge do movimento físico ou das alocações de custódia.', 'CUSTODY_ISSUE_REVERSAL_DIVERGENCE');
    }
    await moveStock(client, actor, 'custody_lot_issue_reversal', id, new Map([[request.sku, { onHand: Number(request.quantity), reserved: 0 }]]));
  }
  await client.query(`INSERT INTO erp_custody_issue_reversal_review (reversal_id, issue_id, created_by, status, reviewed_by, reason)
    VALUES ($1,$2,$3,$4,$5,$6)`, [id, issueId, request.createdBy, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, explanation]);
  return readRequest(client, params, id);
}
