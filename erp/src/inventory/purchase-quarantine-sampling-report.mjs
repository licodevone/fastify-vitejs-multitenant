import { fail } from '../platform/errors.mjs';

const roles = new Set(['quality_inspector', 'quality_manager', 'controller', 'warehouse']);

async function querySamplingReport(db, actor, { sku, limit = 100 } = {}) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.has(actor.role)) {
    fail(403, 'Perfil sem acesso às evidências de amostragem.', 'PURCHASE_QUARANTINE_ACCESS_DENIED');
  }
  const product = typeof sku === 'string' ? sku.trim() : '';
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((sku !== undefined && (!product || product.length > 120 || product.includes('\0')))
      || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um SKU válido e um limite de 1 a 100.', 'PURCHASE_QUARANTINE_INVALID_SAMPLING_FILTER');
  }
  const { rows } = await db.query(`WITH reviewed AS (
    SELECT hold.sku, partner.id AS supplier_id, coalesce(partner.name, purchase.snapshot->>'supplier') AS supplier_name,
      sample.sample_size, sample.defective_count, sample.defective_count > sample.max_defective AS outside_limit, review.decision,
      row_number() OVER (PARTITION BY hold.id ORDER BY sample.revision DESC) AS newest,
      count(*) FILTER (WHERE sample.revision > 1) OVER (PARTITION BY hold.id) AS reinspections,
      count(*) FILTER (WHERE sample.defective_count > sample.max_defective) OVER (PARTITION BY hold.id) AS nonconforming
    FROM erp_purchase_quarantine hold
    JOIN erp_purchase purchase ON purchase.id = hold.purchase_id
      AND purchase.company_id = hold.company_id AND purchase.branch_id = hold.branch_id
    JOIN erp_purchase_quarantine_sample sample ON sample.hold_id = hold.id
    JOIN erp_purchase_quarantine_sample_review review ON review.sample_id = sample.id
    LEFT JOIN erp_partner partner ON partner.company_id = hold.company_id
      AND partner.id = (purchase.snapshot->'supplierPartner'->>'id')::uuid
    WHERE hold.company_id = $1 AND hold.branch_id = $2 AND ($3::text IS NULL OR hold.sku = $3)
  )
  SELECT supplier_id AS "supplierId", supplier_name AS "supplierName", sku, count(*)::text AS "reviewedHolds",
    sum(sample_size)::text AS "sampleSize", sum(defective_count)::text AS "defectiveCount",
    count(*) FILTER (WHERE NOT outside_limit)::text AS "withinLimitHolds",
    count(*) FILTER (WHERE outside_limit)::text AS "outsideLimitHolds",
    count(*) FILTER (WHERE decision = 'APPROVED')::text AS "approvedHolds",
    count(*) FILTER (WHERE decision = 'REJECTED')::text AS "rejectedHolds",
    sum(reinspections)::text AS "reinspectionCount", sum(nonconforming)::text AS "outsideLimitAttempts"
  FROM reviewed WHERE newest = 1 GROUP BY supplier_id, supplier_name, sku
  ORDER BY count(*) FILTER (WHERE outside_limit) DESC, supplier_name, supplier_id, sku LIMIT $4`,
  [actor.companyId, actor.branchId, product || null, size + 1]);
  return {
    filters: { sku: product || null, limit: size },
    rows: rows.slice(0, size),
    truncated: rows.length > size,
  };
}

export async function listPurchaseQuarantineSamplingReport(db, actor, filters) {
  const { rows, truncated } = await querySamplingReport(db, actor, filters);
  return { rows, truncated };
}

export async function exportPurchaseQuarantineSamplingReport(db, actor, filters) {
  return { schemaVersion: 1, ...await querySamplingReport(db, actor, filters) };
}
