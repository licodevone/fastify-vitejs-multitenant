import { fail } from '../platform/errors.mjs';

const roles = new Set(['quality_inspector', 'quality_manager', 'controller']);
const exportColumns = [
  'businessDate', 'truncated', 'supplierId', 'supplierName', 'sku', 'rejectedHolds', 'repeatRejections',
  'rejectedSamples', 'samplesWithoutAction', 'openActions', 'overdueActions', 'dueTodayActions',
  'noDeadlineActions', 'closedActions', 'nextDueOn',
];

export async function listSupplierCorrectiveActionSummary(db, actor, { sku, limit = 100 } = {}) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.has(actor.role)) {
    fail(403, 'Perfil sem acesso ao resumo de ações corretivas.', 'SUPPLIER_CORRECTIVE_ACCESS_DENIED');
  }
  const product = typeof sku === 'string' ? sku.trim() : '';
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((sku !== undefined && (!product || product.length > 120 || product.includes('\0')))
      || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um SKU válido e um limite de 1 a 100.', 'SUPPLIER_CORRECTIVE_INVALID_SUMMARY_FILTER');
  }

  const { rows } = await db.query(`WITH today AS (
    SELECT erp_lot_business_date($1, $2) AS business_date
  ), rejected AS (
    SELECT hold.id AS hold_id, hold.sku, sample.id AS sample_id, inspection.reviewed_at,
      nullif(purchase.snapshot->'supplierPartner'->>'id', '') AS supplier_id,
      coalesce(action.supplier_name, purchase.snapshot->>'supplier') AS supplier_name,
      action.id AS action_id, action.due_on, coalesce(latest.decision = 'APPROVED', false) AS closed
    FROM erp_purchase_quarantine hold
    JOIN erp_purchase purchase ON purchase.id = hold.purchase_id
      AND purchase.company_id = hold.company_id AND purchase.branch_id = hold.branch_id
    JOIN erp_purchase_quarantine_sample sample ON sample.hold_id = hold.id
    JOIN erp_purchase_quarantine_sample_review inspection ON inspection.sample_id = sample.id
      AND inspection.decision = 'REJECTED'
    LEFT JOIN erp_supplier_corrective_action action ON action.sample_id = sample.id
      AND action.company_id = hold.company_id AND action.branch_id = hold.branch_id
    LEFT JOIN LATERAL (
      SELECT review.decision
      FROM erp_supplier_corrective_treatment treatment
      LEFT JOIN erp_supplier_corrective_review review ON review.treatment_id = treatment.id
      WHERE treatment.action_id = action.id ORDER BY treatment.revision DESC LIMIT 1
    ) latest ON true
    WHERE hold.company_id = $1 AND hold.branch_id = $2 AND ($3::text IS NULL OR hold.sku = $3)
  ), summary AS (
    SELECT supplier_id AS "supplierId", sku,
      (array_agg(supplier_name ORDER BY reviewed_at DESC, sample_id DESC))[1] AS "supplierName",
      count(DISTINCT hold_id)::text AS "rejectedHolds",
      (count(DISTINCT hold_id) - 1)::text AS "repeatRejections", count(*)::text AS "rejectedSamples",
      count(*) FILTER (WHERE action_id IS NULL)::text AS "samplesWithoutAction",
      count(*) FILTER (WHERE action_id IS NOT NULL AND NOT closed)::text AS "openActions",
      count(*) FILTER (WHERE NOT closed AND due_on < business_date) AS overdue,
      count(*) FILTER (WHERE NOT closed AND due_on = business_date)::text AS "dueTodayActions",
      count(*) FILTER (WHERE action_id IS NOT NULL AND NOT closed AND due_on IS NULL)::text AS "noDeadlineActions",
      count(*) FILTER (WHERE closed)::text AS "closedActions",
      min(due_on) FILTER (WHERE NOT closed) AS next_due_on
    FROM rejected CROSS JOIN today
    GROUP BY supplier_id, CASE WHEN supplier_id IS NULL THEN supplier_name END, sku
  )
  SELECT to_char(today.business_date, 'YYYY-MM-DD') AS "businessDate", summary."supplierId", summary."supplierName", summary.sku,
    summary."rejectedHolds", summary."repeatRejections", summary."rejectedSamples", summary."samplesWithoutAction",
    summary."openActions", summary.overdue::text AS "overdueActions", summary."dueTodayActions", summary."noDeadlineActions",
    summary."closedActions", to_char(summary.next_due_on, 'YYYY-MM-DD') AS "nextDueOn"
  FROM today LEFT JOIN summary ON true
  ORDER BY summary.overdue DESC, summary.next_due_on ASC NULLS LAST, summary."supplierName", summary."supplierId", summary.sku
  LIMIT $4`, [actor.companyId, actor.branchId, product || null, size + 1]);

  const { businessDate } = rows[0];
  const groups = rows[0].sku === null ? [] : rows.slice(0, size).map(({ businessDate: _businessDate, ...group }) => group);
  return { businessDate, rows: groups, truncated: rows.length > size };
}

function csvField(value) {
  const text = String(value ?? '');
  const safe = /^[\t\r\n]|^[\s\p{Cc}]*[=+\-@＝＋－＠]/u.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

export async function exportSupplierCorrectiveActionSummary(db, actor, filters) {
  const { businessDate, rows, truncated } = await listSupplierCorrectiveActionSummary(db, actor, filters);
  const records = rows.map(row => {
    const record = { ...row, businessDate, truncated };
    return exportColumns.map(column => csvField(record[column])).join(',');
  });
  return { csv: `\uFEFF${[exportColumns.join(','), ...records].join('\r\n')}\r\n`, truncated };
}
