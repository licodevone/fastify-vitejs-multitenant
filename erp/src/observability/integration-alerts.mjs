import { fail } from '../platform/errors.mjs';

const scanIntervalMs = 60 * 1000;
const batchSize = 250;
const sources = ['NFE_PREVIEW', 'MASTER_IMPORT', 'OPENING_STOCK_RECONCILIATION'];

function integrationEvidence({ scoped = false } = {}) {
  const scope = alias => scoped ? `AND ${alias}.company_id = $1 AND ${alias}.branch_id = $2` : '';
  return `WITH bounds AS (SELECT now() - interval '7 days' AS start_at, now() AS end_at), evidence AS (
    SELECT 'NFE_PREVIEW' AS source, preview.company_id, preview.branch_id, 'AUTO-INTEGRATION:NFE-PREVIEW:' || preview.id AS reference,
      'NFE-PREVIEW:' || preview.id AS evidence_reference, preview.imported_at AS observed_at,
      'A pré-entrada de NF-e de homologação requer revisão da conferência com a compra.' AS summary
    FROM erp_incoming_nfe preview CROSS JOIN bounds
    WHERE preview.imported_at BETWEEN bounds.start_at AND bounds.end_at
      AND preview.comparison->>'status' = 'REVIEW_REQUIRED' ${scope('preview')}
    UNION ALL
    SELECT 'MASTER_IMPORT', batch.company_id, batch.branch_id, 'AUTO-INTEGRATION:MASTER-IMPORT:' || batch.id,
      'MASTER-IMPORT:' || batch.id, review.reviewed_at,
      'Um lote de importação cadastral foi rejeitado na conferência independente.'
    FROM erp_master_import_review review
    JOIN erp_master_import_batch batch ON batch.id = review.batch_id
    CROSS JOIN bounds
    WHERE review.reviewed_at BETWEEN bounds.start_at AND bounds.end_at
      AND review.decision = 'reject' ${scope('batch')}
    UNION ALL
    SELECT 'OPENING_STOCK_RECONCILIATION', reconciliation.company_id, reconciliation.branch_id,
      'AUTO-INTEGRATION:OPENING-STOCK-RECONCILIATION:' || reconciliation.id,
      'OPENING-STOCK-RECONCILIATION:' || reconciliation.id, reconciliation.created_at,
      'A conferência do estoque inicial identificou divergências nos movimentos de abertura.'
    FROM erp_opening_stock_reconciliation reconciliation CROSS JOIN bounds
    WHERE reconciliation.created_at BETWEEN bounds.start_at AND bounds.end_at
      AND reconciliation.difference_count > 0 ${scope('reconciliation')}
  ), coverage AS (
    SELECT evidence.*, EXISTS (
      SELECT 1 FROM erp_operational_alert alert
      WHERE alert.company_id = evidence.company_id AND alert.branch_id = evidence.branch_id
        AND lower(alert.reference) = lower(evidence.reference)
    ) AS materialized
    FROM evidence
  )`;
}

export async function getIntegrationAlertCoverage(db, actor) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !['operations', 'controller'].includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos alertas operacionais.', 'OPERATIONAL_ALERT_ACCESS_DENIED');
  }
  const { rows: [report] } = await db.query(`${integrationEvidence({ scoped: true })},
  counts AS (
    SELECT source, count(*)::text AS eligible, count(*) FILTER (WHERE materialized)::text AS materialized,
      count(*) FILTER (WHERE NOT materialized)::text AS pending
    FROM coverage GROUP BY source
  )
  SELECT start_at AS "from", end_at AS "to", coalesce((SELECT jsonb_object_agg(source, to_jsonb(counts) - 'source')
    FROM counts), '{}'::jsonb) AS counts
  FROM bounds`, [actor.companyId, actor.branchId]);
  return {
    from: report.from.toISOString(), to: report.to.toISOString(),
    sources: sources.map(source => ({ source, ...(report.counts[source] ?? { eligible: '0', materialized: '0', pending: '0' }) })),
  };
}

async function insertIntegrationAlerts(db, scope = []) {
  const { rowCount } = await db.query(`${integrationEvidence({ scoped: scope.length > 0 })}, pending AS (
    SELECT * FROM coverage WHERE NOT materialized
    ORDER BY observed_at, reference
    LIMIT $${scope.length + 1}
  )
  INSERT INTO erp_operational_alert
    (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by)
  SELECT gen_random_uuid(), company_id, branch_id, reference, 'INTEGRATION', 'MEDIUM', summary,
    evidence_reference, 'system:integration-evidence'
  FROM pending ORDER BY observed_at, reference
  ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING`, [...scope, batchSize]);
  return rowCount;
}

export function detectIntegrationAlerts(db) {
  return insertIntegrationAlerts(db);
}

export async function scanBranchIntegrationAlerts(db, actor) {
  if (!actor?.id || !actor.companyId || !actor.branchId || actor.role !== 'operations') {
    fail(403, 'Somente a operação técnica da filial pode iniciar uma varredura de integração.', 'OPERATIONAL_ALERT_ACCESS_DENIED');
  }
  const created = await insertIntegrationAlerts(db, [actor.companyId, actor.branchId]);
  return { created, batchLimit: batchSize };
}

export function createIntegrationAlertMonitor(pool) {
  let inFlight;
  const timer = setInterval(() => {
    if (!inFlight) {
      inFlight = detectIntegrationAlerts(pool).catch(() => {
        // A transient failure can be retried on the next scan using the durable source records.
      }).finally(() => { inFlight = undefined; });
    }
  }, scanIntervalMs);
  timer.unref();

  return {
    async close() {
      clearInterval(timer);
      await inFlight;
    },
  };
}
