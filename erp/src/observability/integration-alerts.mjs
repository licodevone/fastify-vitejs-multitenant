const scanIntervalMs = 60 * 1000;
const batchSize = 250;

export async function detectIntegrationAlerts(db) {
  const { rowCount } = await db.query(`WITH evidence AS (
    SELECT company_id, branch_id, 'AUTO-INTEGRATION:NFE-PREVIEW:' || id AS reference,
      'NFE-PREVIEW:' || id AS evidence_reference, imported_at AS observed_at,
      'A pré-entrada de NF-e de homologação requer revisão da conferência com a compra.' AS summary
    FROM erp_incoming_nfe
    WHERE imported_at BETWEEN now() - interval '7 days' AND now()
      AND comparison->>'status' = 'REVIEW_REQUIRED'
    UNION ALL
    SELECT batch.company_id, batch.branch_id, 'AUTO-INTEGRATION:MASTER-IMPORT:' || batch.id,
      'MASTER-IMPORT:' || batch.id, review.reviewed_at,
      'Um lote de importação cadastral foi rejeitado na conferência independente.'
    FROM erp_master_import_review review
    JOIN erp_master_import_batch batch ON batch.id = review.batch_id
    WHERE review.reviewed_at BETWEEN now() - interval '7 days' AND now()
      AND review.decision = 'reject'
    UNION ALL
    SELECT company_id, branch_id, 'AUTO-INTEGRATION:OPENING-STOCK-RECONCILIATION:' || id,
      'OPENING-STOCK-RECONCILIATION:' || id, created_at,
      'A conferência do estoque inicial identificou divergências nos movimentos de abertura.'
    FROM erp_opening_stock_reconciliation
    WHERE created_at BETWEEN now() - interval '7 days' AND now()
      AND difference_count > 0
  ), pending AS (
    SELECT evidence.* FROM evidence
    WHERE NOT EXISTS (
      SELECT 1 FROM erp_operational_alert alert
      WHERE alert.company_id = evidence.company_id AND alert.branch_id = evidence.branch_id
        AND lower(alert.reference) = lower(evidence.reference)
    )
    ORDER BY observed_at, reference
    LIMIT $1
  )
  INSERT INTO erp_operational_alert
    (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by)
  SELECT gen_random_uuid(), company_id, branch_id, reference, 'INTEGRATION', 'MEDIUM', summary,
    evidence_reference, 'system:integration-evidence'
  FROM pending ORDER BY observed_at, reference
  ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING`, [batchSize]);
  return rowCount;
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
