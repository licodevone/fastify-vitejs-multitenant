import { getMaintenancePartCostEvidence } from './part-cost-evidence.mjs';
import { getApprovedMaintenancePartMappings } from './part-account-mapping.mjs';

function preview(row, basis, mapping) {
  const status = row.status === 'DIVERGENT' ? 'DIVERGENT'
    : basis && basis.netQuantity !== row.netQuantity ? 'BASIS_STALE'
      : row.status === 'NO_NET_CONSUMPTION' ? 'NO_NET_CONSUMPTION'
        : !basis ? 'NO_COST_BASIS'
          : basis.costMinor === '0' ? 'ZERO_COST'
            : !mapping ? 'MAPPING_REQUIRED' : mapping.valid ? 'MAPPED' : 'MAPPING_INVALID';
  const candidateLines = ['MAPPING_REQUIRED', 'MAPPED'].includes(status) ? [
    { side: 'DEBIT', role: 'MAINTENANCE_EXPENSE', amountMinor: basis.costMinor, ...(mapping ? { account: mapping.debitAccount } : {}) },
    { side: 'CREDIT', role: 'INVENTORY_VALUATION', amountMinor: basis.costMinor, ...(mapping ? { account: mapping.creditAccount } : {}) },
  ] : [];
  return { ...row, basis: basis ?? null, mapping: mapping ?? null, status, candidateLines };
}

// The caller provides a repeatable-read transaction for the evidence and its approved basis.
export async function getMaintenancePartPostingPreview(client, actor, orderId) {
  const { rows: evidence } = await getMaintenancePartCostEvidence(client, actor, orderId);
  if (!evidence.length) return { orderId, rows: [] };
  const { rows } = await client.query(`SELECT DISTINCT ON (sku) id, sku, currency,
    net_quantity::text AS "netQuantity", unit_cost_minor::text AS "unitCostMinor", cost_minor::text AS "costMinor",
    evidence_reference AS "evidenceReference", reviewed_at AS "reviewedAt"
    FROM erp_maintenance_part_cost_basis
    WHERE company_id = $1 AND branch_id = $2 AND order_id = $3 AND status = 'APPROVED'
    ORDER BY sku, reviewed_at DESC, id DESC`, [actor.companyId, actor.branchId, orderId]);
  const bases = new Map(rows.map(basis => [basis.sku, basis]));
  const mappings = await getApprovedMaintenancePartMappings(client, actor, [...new Set(rows.map(row => row.currency))]);
  return { orderId, rows: evidence.map(row => {
    const basis = bases.get(row.sku);
    return preview(row, basis, mappings.get(basis?.currency));
  }) };
}
