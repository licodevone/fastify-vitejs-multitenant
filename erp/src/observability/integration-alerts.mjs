import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { statusColumn } from './alerts.mjs';

const scanIntervalMs = 60 * 1000;
const batchSize = 250;
const maxCalendarDays = 31;
const detailLimit = 100;
const dayMs = 86_400_000;
const sources = ['NFE_PREVIEW', 'MASTER_IMPORT', 'OPENING_STOCK_RECONCILIATION', 'TAX_CATALOG_PUBLICATION',
  'PROJECT_BILLING_FISCAL_REFERENCE', 'TRANSPORT_FISCAL_PREVIEW', 'BANK_BALANCE_EVIDENCE', 'NFE_INTERNAL_TEST',
  'INVENTORY_POSTING_EVIDENCE', 'MASTER_IMPORT_MANIFEST', 'ROLLOUT_PARALLEL_REVIEW', 'ROLLOUT_CUTOVER_REHEARSAL',
  'CROSS_BORDER_EVIDENCE', 'NFE_INTERNAL_TEST_REVIEW', 'ROLLOUT_CUTOVER_WINDOW'];
const alertStatuses = ['OPEN', 'ACKNOWLEDGED', 'CLOSED'];
const evidenceReferencePattern = new RegExp(`^(${sources.map(source => source.replaceAll('_', '-')).join('|')}):([a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12})$`, 'i');

function normalizeEvidenceReference(value) {
  const match = typeof value === 'string' ? evidenceReferencePattern.exec(value.trim()) : null;
  return match ? `${match[1].toUpperCase()}:${match[2].toLowerCase()}` : null;
}

const rollingBounds = "SELECT now() - interval '7 days' AS start_at, now() AS end_at";
const calendarBounds = `
  SELECT $3::date::timestamp AT TIME ZONE settings.zone AS start_at,
    ($4::date + 1)::timestamp AT TIME ZONE settings.zone AS end_at, settings.zone
  FROM (
    SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
      ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
        THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
    FROM erp_branch branch
    LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
    WHERE branch.company_id = $1 AND branch.id = $2
  ) settings`;

function integrationEvidence({ scoped = false, calendar = false } = {}) {
  const scope = alias => scoped ? `AND ${alias}.company_id = $1 AND ${alias}.branch_id = $2` : '';
  const when = date => `${date} >= bounds.start_at AND ${date} ${calendar ? '<' : '<='} bounds.end_at`;
  return `WITH bounds AS (${calendar ? calendarBounds : rollingBounds}), evidence AS (
    SELECT 'NFE_PREVIEW' AS source, preview.company_id, preview.branch_id, 'AUTO-INTEGRATION:NFE-PREVIEW:' || preview.id AS reference,
      'NFE-PREVIEW:' || preview.id AS evidence_reference, preview.imported_at AS observed_at,
      'A pré-entrada de NF-e de homologação requer revisão da conferência com a compra.' AS summary
    FROM erp_incoming_nfe preview CROSS JOIN bounds
    WHERE ${when('preview.imported_at')}
      AND preview.comparison->>'status' = 'REVIEW_REQUIRED' ${scope('preview')}
    UNION ALL
    SELECT 'MASTER_IMPORT', batch.company_id, batch.branch_id, 'AUTO-INTEGRATION:MASTER-IMPORT:' || batch.id,
      'MASTER-IMPORT:' || batch.id, review.reviewed_at,
      'Um lote de importação cadastral foi rejeitado na conferência independente.'
    FROM erp_master_import_review review
    JOIN erp_master_import_batch batch ON batch.id = review.batch_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.decision = 'reject' ${scope('batch')}
    UNION ALL
    SELECT 'OPENING_STOCK_RECONCILIATION', reconciliation.company_id, reconciliation.branch_id,
      'AUTO-INTEGRATION:OPENING-STOCK-RECONCILIATION:' || reconciliation.id,
      'OPENING-STOCK-RECONCILIATION:' || reconciliation.id, reconciliation.created_at,
      'A conferência do estoque inicial identificou divergências nos movimentos de abertura.'
    FROM erp_opening_stock_reconciliation reconciliation CROSS JOIN bounds
    WHERE ${when('reconciliation.created_at')}
      AND reconciliation.difference_count > 0 ${scope('reconciliation')}
    UNION ALL
    SELECT 'TAX_CATALOG_PUBLICATION', publication.company_id, publication.branch_id,
      'AUTO-INTEGRATION:TAX-CATALOG-PUBLICATION:' || publication.id,
      'TAX-CATALOG-PUBLICATION:' || publication.id, publication.reviewed_at,
      'Uma publicação de teste do catálogo tributário foi rejeitada na conferência independente.'
    FROM erp_tax_catalog_publication publication CROSS JOIN bounds
    WHERE ${when('publication.reviewed_at')}
      AND publication.status = 'REJECTED' ${scope('publication')}
    UNION ALL
    SELECT 'PROJECT_BILLING_FISCAL_REFERENCE', fiscal.company_id, fiscal.branch_id,
      'AUTO-INTEGRATION:PROJECT-BILLING-FISCAL-REFERENCE:' || fiscal.id,
      'PROJECT-BILLING-FISCAL-REFERENCE:' || fiscal.id, fiscal.reviewed_at,
      'Uma referência fiscal de faturamento de projeto foi rejeitada na conferência independente.'
    FROM erp_project_billing_fiscal_reference fiscal CROSS JOIN bounds
    WHERE ${when('fiscal.reviewed_at')}
      AND fiscal.status = 'REJECTED' ${scope('fiscal')}
    UNION ALL
    SELECT 'TRANSPORT_FISCAL_PREVIEW', transport.company_id, transport.branch_id,
      'AUTO-INTEGRATION:TRANSPORT-FISCAL-PREVIEW:' || transport.id,
      'TRANSPORT-FISCAL-PREVIEW:' || transport.id, transport.reviewed_at,
      'Uma prévia fiscal de transporte foi devolvida na revisão interna.'
    FROM erp_transport_fiscal_preview transport CROSS JOIN bounds
    WHERE ${when('transport.reviewed_at')}
      AND transport.status = 'RETURNED' ${scope('transport')}
    UNION ALL
    SELECT 'BANK_BALANCE_EVIDENCE', bank.company_id, bank.branch_id,
      'AUTO-INTEGRATION:BANK-BALANCE-EVIDENCE:' || bank.id, 'BANK-BALANCE-EVIDENCE:' || bank.id, review.reviewed_at,
      'Uma evidência de saldo de extrato foi rejeitada na conferência independente.'
    FROM erp_bank_balance_evidence_review review
    JOIN erp_bank_balance_evidence bank ON bank.id = review.evidence_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.decision = 'reject' ${scope('bank')}
    UNION ALL
    SELECT 'NFE_INTERNAL_TEST', document.company_id, document.branch_id,
      'AUTO-INTEGRATION:NFE-INTERNAL-TEST:' || test.id, 'NFE-INTERNAL-TEST:' || test.id, test.recorded_at,
      'Um ensaio interno de pré-entrada de NF-e foi registrado como reprovado.'
    FROM erp_incoming_nfe_internal_test test
    JOIN erp_incoming_nfe document ON document.id = test.document_id
    CROSS JOIN bounds
    WHERE ${when('test.recorded_at')}
      AND test.outcome = 'FAILED' ${scope('document')}
    UNION ALL
    SELECT 'INVENTORY_POSTING_EVIDENCE', stock_count.company_id, stock_count.branch_id,
      'AUTO-INTEGRATION:INVENTORY-POSTING-EVIDENCE:' || inventory_evidence.id,
      'INVENTORY-POSTING-EVIDENCE:' || inventory_evidence.id, review.reviewed_at,
      'Uma minuta de ajuste de inventário foi rejeitada na conferência independente.'
    FROM erp_inventory_posting_evidence_review review
    JOIN erp_inventory_posting_evidence_record inventory_evidence ON inventory_evidence.id = review.evidence_id
    JOIN erp_inventory_count stock_count ON stock_count.id = inventory_evidence.count_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.decision = 'REJECTED' ${scope('stock_count')}
    UNION ALL
    SELECT 'MASTER_IMPORT_MANIFEST', manifest.company_id, manifest.branch_id,
      'AUTO-INTEGRATION:MASTER-IMPORT-MANIFEST:' || manifest.id, 'MASTER-IMPORT-MANIFEST:' || manifest.id, review.reviewed_at,
      'Uma evidência do manifesto cadastral foi rejeitada na conferência independente.'
    FROM erp_master_import_manifest_review review
    JOIN erp_master_import_manifest_evidence manifest ON manifest.id = review.evidence_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.decision = 'reject' ${scope('manifest')}
    UNION ALL
    SELECT 'ROLLOUT_PARALLEL_REVIEW', wave.company_id, wave.branch_id,
      'AUTO-INTEGRATION:ROLLOUT-PARALLEL-REVIEW:' || observation.id,
      'ROLLOUT-PARALLEL-REVIEW:' || observation.id, review.reviewed_at,
      'Uma comparação entre o legado e o ERP na operação paralela foi rejeitada na conferência independente.'
    FROM erp_rollout_parallel_review review
    JOIN erp_rollout_parallel_observation observation ON observation.id = review.observation_id
    JOIN erp_rollout_wave wave ON wave.id = observation.wave_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.status = 'REJECTED' ${scope('wave')}
    UNION ALL
    SELECT 'ROLLOUT_CUTOVER_REHEARSAL', wave.company_id, wave.branch_id,
      'AUTO-INTEGRATION:ROLLOUT-CUTOVER-REHEARSAL:' || rehearsal.id,
      'ROLLOUT-CUTOVER-REHEARSAL:' || rehearsal.id, review.reviewed_at,
      'Um ensaio de corte e retorno foi devolvido na conferência independente.'
    FROM erp_rollout_cutover_rehearsal_review review
    JOIN erp_rollout_cutover_rehearsal rehearsal ON rehearsal.id = review.rehearsal_id
    JOIN erp_rollout_parallel_cutover cutover ON cutover.id = rehearsal.cutover_id
    JOIN erp_rollout_wave wave ON wave.id = cutover.wave_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.status = 'RETURNED' ${scope('wave')}
    UNION ALL
    SELECT 'CROSS_BORDER_EVIDENCE', dossier.company_id, dossier.branch_id,
      'AUTO-INTEGRATION:CROSS-BORDER-EVIDENCE:' || dossier.id,
      'CROSS-BORDER-EVIDENCE:' || dossier.id, review.reviewed_at,
      'Uma evidência do fluxo Brasil–Portugal foi devolvida na conferência independente.'
    FROM erp_cross_border_evidence_review review
    JOIN erp_cross_border_evidence dossier ON dossier.id = review.evidence_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.status = 'RETURNED' ${scope('dossier')}
    UNION ALL
    SELECT 'NFE_INTERNAL_TEST_REVIEW', document.company_id, document.branch_id,
      'AUTO-INTEGRATION:NFE-INTERNAL-TEST-REVIEW:' || test.id,
      'NFE-INTERNAL-TEST-REVIEW:' || test.id, review.reviewed_at,
      'Um ensaio interno de pré-entrada de NF-e foi rejeitado na conferência independente.'
    FROM erp_incoming_nfe_internal_test_review review
    JOIN erp_incoming_nfe_internal_test test ON test.id = review.test_id
    JOIN erp_incoming_nfe document ON document.id = test.document_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.decision = 'reject' AND test.outcome = 'PASSED' ${scope('document')}
    UNION ALL
    SELECT 'ROLLOUT_CUTOVER_WINDOW', wave.company_id, wave.branch_id,
      'AUTO-INTEGRATION:ROLLOUT-CUTOVER-WINDOW:' || cutover_window.id,
      'ROLLOUT-CUTOVER-WINDOW:' || cutover_window.id, review.reviewed_at,
      'Uma janela de corte da implantação foi devolvida na conferência independente.'
    FROM erp_rollout_cutover_window_review review
    JOIN erp_rollout_cutover_window cutover_window ON cutover_window.id = review.window_id
    JOIN erp_rollout_parallel_cutover cutover ON cutover.id = cutover_window.cutover_id
    JOIN erp_rollout_wave wave ON wave.id = cutover.wave_id
    CROSS JOIN bounds
    WHERE ${when('review.reviewed_at')}
      AND review.status = 'RETURNED' ${scope('wave')}
  ), coverage AS (
    SELECT evidence.*, EXISTS (
      SELECT 1 FROM erp_operational_alert alert
      WHERE alert.company_id = evidence.company_id AND alert.branch_id = evidence.branch_id
        AND lower(alert.reference) = lower(evidence.reference)
    ) AS materialized
    FROM evidence
  )`;
}

export async function getIntegrationAlertCoverage(db, actor, {
  from, to, detailSource, detailStatus, detailReference, detailCursor, limit, detailAlertStatus, detailLifecycle,
  detailTiming, detailMinHours, detailMaxHours, detailTimingSummary, detailTargetHours, detailTargetStatus, detailAlertFrom, detailAlertTo, daily, dailySource,
} = {}) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !['operations', 'controller'].includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos alertas operacionais.', 'OPERATIONAL_ALERT_ACCESS_DENIED');
  }
  const calendar = from !== undefined || to !== undefined;
  if (calendar && (!isBusinessDate(from) || !isBusinessDate(to) || from > to
    || Date.parse(to) - Date.parse(from) >= maxCalendarDays * dayMs)) {
    fail(400, 'Informe duas datas válidas em ordem crescente, com período de até 31 dias.', 'INVALID_INTEGRATION_COVERAGE_DATES');
  }
  if (daily !== undefined && (daily !== '1' || !calendar)) {
    fail(400, 'Use daily=1 com as datas inicial e final para consultar a cobertura diária.', 'INVALID_INTEGRATION_COVERAGE_DAILY');
  }
  if (dailySource !== undefined && (!calendar || !sources.includes(dailySource))) {
    fail(400, 'Selecione uma fonte de integração e informe o intervalo da cobertura diária.', 'INVALID_INTEGRATION_COVERAGE_DAILY_SOURCE');
  }
  const includeDaily = daily === '1' || dailySource !== undefined;
  if ((detailSource !== undefined && !sources.includes(detailSource))
      || (detailStatus !== undefined && !['PENDING', 'MATERIALIZED'].includes(detailStatus))
      || (detailAlertStatus !== undefined && !alertStatuses.includes(detailAlertStatus))) {
    fail(400, 'Informe uma fonte ou situação válida para consultar os detalhes da cobertura.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_FILTER');
  }
  if (detailLifecycle !== undefined && detailLifecycle !== '1') {
    fail(400, 'Use detailLifecycle=1 para consultar o estado dos alertas registrados.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_LIFECYCLE');
  }
  const alertDated = detailAlertFrom !== undefined || detailAlertTo !== undefined;
  if ((detailAlertFrom !== undefined && !isBusinessDate(detailAlertFrom)) || (detailAlertTo !== undefined && !isBusinessDate(detailAlertTo))
    || (detailAlertFrom !== undefined && detailAlertTo !== undefined && detailAlertFrom > detailAlertTo)) {
    fail(400, 'Informe datas válidas em ordem crescente para o registro do alerta em UTC.', 'INVALID_INTEGRATION_COVERAGE_ALERT_DATES');
  }
  if (detailTiming !== undefined && detailTiming !== '1') {
    fail(400, 'Use detailTiming=1 para consultar o tempo até o registro do alerta.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_TIMING');
  }
  if (detailTimingSummary !== undefined && detailTimingSummary !== '1') {
    fail(400, 'Use detailTimingSummary=1 para consultar a distribuição das horas.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_TIMING_SUMMARY');
  }
  const minimumHours = typeof detailMinHours === 'string' && /^(?:0|[1-9]\d{0,5})$/.test(detailMinHours)
    ? Number(detailMinHours) : detailMinHours;
  if (minimumHours !== undefined && (!Number.isInteger(minimumHours) || minimumHours < 0 || minimumHours > 876000)) {
    fail(400, 'Informe um mínimo de 0 a 876000 horas completas.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_MIN_HOURS');
  }
  const maximumHours = typeof detailMaxHours === 'string' && /^(?:0|[1-9]\d{0,5})$/.test(detailMaxHours)
    ? Number(detailMaxHours) : detailMaxHours;
  if (maximumHours !== undefined && (!Number.isInteger(maximumHours) || maximumHours < 0 || maximumHours > 876000
    || (minimumHours !== undefined && minimumHours > maximumHours))) {
    fail(400, 'Informe um máximo de até 876000 horas completas e igual ou maior que o mínimo.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_MAX_HOURS');
  }
  const targetHours = typeof detailTargetHours === 'string' && /^(?:0|[1-9]\d{0,5})$/.test(detailTargetHours)
    ? Number(detailTargetHours) : detailTargetHours;
  if (targetHours !== undefined && (!Number.isInteger(targetHours) || targetHours < 0 || targetHours > 876000)) {
    fail(400, 'Informe uma meta de 0 a 876000 horas.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_TARGET_HOURS');
  }
  if (detailTargetStatus !== undefined && (targetHours === undefined || !['WITHIN', 'EXCEEDED'].includes(detailTargetStatus))) {
    fail(400, 'Informe uma meta em horas e uma situação válida para filtrar o prazo.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_TARGET_STATUS');
  }
  const reference = normalizeEvidenceReference(detailReference);
  if (detailReference !== undefined && !reference) {
    fail(400, 'Informe a referência interna completa da evidência.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_REFERENCE');
  }
  const cursor = normalizeEvidenceReference(detailCursor);
  if (detailCursor !== undefined && !cursor) {
    fail(400, 'Informe um cursor válido para o detalhamento.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_CURSOR');
  }
  const size = limit === undefined ? detailLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > detailLimit) {
    fail(400, 'Informe um limite entre 1 e 100 evidências.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_LIMIT');
  }
  const params = calendar ? [actor.companyId, actor.branchId, from, to] : [actor.companyId, actor.branchId];
  const lifecycle = detailLifecycle === '1' || detailAlertStatus !== undefined;
  const timingSummary = detailTimingSummary === '1';
  const target = targetHours !== undefined;
  const timing = detailTiming === '1' || minimumHours !== undefined || maximumHours !== undefined || timingSummary || target || alertDated;
  const detailed = detailSource !== undefined || detailStatus !== undefined || reference !== null || cursor !== null || limit !== undefined || lifecycle || timing;
  const sourceParameter = params.length + 1;
  const alertFromParameter = sourceParameter + 7 + Number(target) + Number(detailTargetStatus !== undefined);
  const maximumHoursParameter = alertFromParameter + (alertDated ? 2 : 0);
  const targetStatusSql = `CASE WHEN elapsed.seconds <= $${sourceParameter + 7}::numeric * 3600 THEN 'WITHIN' ELSE 'EXCEEDED' END`;
  const detailQuery = detailed ? `,
  anchor AS (
    SELECT observed_at, reference FROM coverage WHERE evidence_reference = $${sourceParameter + 3}
  ),
  filtered_details AS (
    SELECT coverage.*, alert.id AS alert_id, state.alert_status
      ${timing ? ', alert.created_at AS alert_created_at, floor(elapsed.seconds / 3600)::integer AS hours' : ''}
      ${target ? `, ${targetStatusSql} AS target_status` : ''}
    FROM coverage
    LEFT JOIN erp_operational_alert alert ON alert.company_id = coverage.company_id AND alert.branch_id = coverage.branch_id
      AND lower(alert.reference) = lower(coverage.reference)
    CROSS JOIN LATERAL (SELECT ${lifecycle ? `CASE WHEN alert.id IS NOT NULL THEN (${statusColumn}) END` : 'NULL::text'} AS alert_status) state
    ${timing ? `CROSS JOIN LATERAL (SELECT greatest(0, extract(epoch FROM
      coalesce(alert.created_at, statement_timestamp()) - coverage.observed_at)) AS seconds) elapsed` : ''}
    WHERE ($${sourceParameter}::text IS NULL OR source = $${sourceParameter})
      AND ($${sourceParameter + 1}::boolean IS NULL OR materialized = $${sourceParameter + 1})
      AND ($${sourceParameter + 2}::text IS NULL OR coverage.evidence_reference = $${sourceParameter + 2})
      AND ($${sourceParameter + 5}::text IS NULL OR state.alert_status = $${sourceParameter + 5})
      ${timing ? `AND ($${sourceParameter + 6}::numeric IS NULL OR elapsed.seconds >= $${sourceParameter + 6} * 3600)` : ''}
      ${detailTargetStatus === undefined ? '' : `AND (${targetStatusSql}) = $${sourceParameter + 8}::text`}
      ${alertDated ? `AND ($${alertFromParameter}::date IS NULL OR alert.created_at >= ($${alertFromParameter}::date::timestamp AT TIME ZONE 'UTC'))
        AND ($${alertFromParameter + 1}::date IS NULL OR alert.created_at < (($${alertFromParameter + 1}::date + 1)::timestamp AT TIME ZONE 'UTC'))` : ''}
      ${maximumHours === undefined ? '' : `AND elapsed.seconds < ($${maximumHoursParameter}::numeric + 1) * 3600`}
  ), detail_page AS (
    SELECT detail.* FROM filtered_details detail LEFT JOIN anchor ON TRUE
    WHERE ($${sourceParameter + 3}::text IS NULL OR detail.observed_at < anchor.observed_at
      OR (detail.observed_at = anchor.observed_at AND detail.reference > anchor.reference))
    ORDER BY detail.observed_at DESC, detail.reference LIMIT $${sourceParameter + 4}
  )` : '';
  const detailColumns = detailed ? `, ARRAY(SELECT jsonb_build_object(
    'source', page.source, 'evidenceReference', page.evidence_reference, 'observedAt', page.observed_at,
    'status', CASE WHEN page.materialized THEN 'MATERIALIZED' ELSE 'PENDING' END,
    'alertId', page.alert_id${lifecycle ? ", 'alertStatus', page.alert_status" : ''}
    ${timing ? ", 'alertCreatedAt', page.alert_created_at, 'elapsedHours', page.hours" : ''}
    ${target ? ", 'targetStatus', page.target_status" : ''}
  ) FROM detail_page page ORDER BY page.observed_at DESC, page.reference) AS details,
    ($${sourceParameter + 3}::text IS NULL OR EXISTS (SELECT 1 FROM ${alertDated || maximumHours !== undefined
      ? `filtered_details WHERE evidence_reference = $${sourceParameter + 3}` : 'anchor'})) AS "cursorFound"
    ${lifecycle || timing ? ', (SELECT count(*)::text FROM filtered_details) AS "filteredCount"' : ''}
    ${timingSummary ? `, ARRAY(
      SELECT jsonb_build_object('source', source, 'status', CASE WHEN materialized THEN 'MATERIALIZED' ELSE 'PENDING' END,
        'lessThan1', (count(*) FILTER (WHERE hours = 0))::text,
        'from1To23', (count(*) FILTER (WHERE hours BETWEEN 1 AND 23))::text,
        'from24To71', (count(*) FILTER (WHERE hours BETWEEN 24 AND 71))::text,
        'from72', (count(*) FILTER (WHERE hours >= 72))::text)
      FROM filtered_details GROUP BY source, materialized ORDER BY source, materialized DESC
    ) AS "timingSummary"` : ''}
    ${target ? `, ARRAY(
      SELECT jsonb_build_object('source', source, 'status', CASE WHEN materialized THEN 'MATERIALIZED' ELSE 'PENDING' END,
        'withinTarget', count(*) FILTER (WHERE target_status = 'WITHIN')::text,
        'overTarget', count(*) FILTER (WHERE target_status = 'EXCEEDED')::text)
      FROM filtered_details GROUP BY source, materialized ORDER BY source, materialized DESC
    ) AS "targetSummary"` : ''}` : '';
  if (detailed) params.push(detailSource ?? null, detailStatus === undefined ? null : detailStatus === 'MATERIALIZED', reference, cursor, size + 1,
    detailAlertStatus ?? null);
  if (timing) params.push(minimumHours ?? null);
  if (target) params.push(targetHours);
  if (detailTargetStatus !== undefined) params.push(detailTargetStatus);
  if (alertDated) params.push(detailAlertFrom ?? null, detailAlertTo ?? null);
  if (maximumHours !== undefined) params.push(maximumHours);
  const dailySourceParameter = params.length + 1;
  if (dailySource !== undefined) params.push(dailySource);
  const dailyQuery = includeDaily ? `,
  daily_counts AS (
    SELECT (observed_at AT TIME ZONE bounds.zone)::date AS day, count(*) AS eligible,
      count(*) FILTER (WHERE materialized) AS materialized, count(*) FILTER (WHERE NOT materialized) AS pending
    FROM coverage CROSS JOIN bounds
    ${dailySource === undefined ? '' : `WHERE source = $${dailySourceParameter}`} GROUP BY 1
  )` : '';
  const dailyColumn = includeDaily ? `, ARRAY(
    SELECT jsonb_build_object('day', to_char($3::date + offset_days, 'YYYY-MM-DD'),
      'eligible', coalesce(daily_counts.eligible, 0)::text,
      'materialized', coalesce(daily_counts.materialized, 0)::text,
      'pending', coalesce(daily_counts.pending, 0)::text)
    FROM generate_series(0, $4::date - $3::date) AS offsets(offset_days)
    LEFT JOIN daily_counts ON daily_counts.day = $3::date + offset_days
    ORDER BY offset_days
  ) AS daily` : '';
  const { rows: [report] } = await db.query(`${integrationEvidence({ scoped: true, calendar })},
  counts AS (
    SELECT source, count(*)::text AS eligible, count(*) FILTER (WHERE materialized)::text AS materialized,
      count(*) FILTER (WHERE NOT materialized)::text AS pending
    FROM coverage GROUP BY source
  )${detailQuery}${dailyQuery}
  SELECT start_at AS "from", end_at AS "to", ${calendar ? 'zone,' : ''} coalesce((SELECT jsonb_object_agg(source, to_jsonb(counts) - 'source')
    FROM counts), '{}'::jsonb) AS counts${detailColumns}${dailyColumn}
  FROM bounds`, params);
  if (!report) fail(403, 'Perfil sem acesso aos alertas operacionais.', 'OPERATIONAL_ALERT_ACCESS_DENIED');
  if (detailed && !report.cursorFound) {
    fail(400, 'Informe um cursor de evidência deste período e desta filial.', 'INVALID_INTEGRATION_COVERAGE_DETAIL_CURSOR');
  }
  const truncated = detailed && report.details.length > size;
  return {
    from: report.from.toISOString(), to: report.to.toISOString(),
    ...(calendar ? { calendar: { from, to, timeZone: report.zone } } : {}),
    sources: sources.map(source => ({ source, ...(report.counts[source] ?? { eligible: '0', materialized: '0', pending: '0' }) })),
    ...(includeDaily ? { daily: report.daily } : {}),
    ...(dailySource === undefined ? {} : { dailySource }),
    ...(detailed ? { detail: { filters: { source: detailSource ?? null, status: detailStatus ?? null, ...(reference ? { reference } : {}),
      ...(cursor ? { cursor } : {}), ...(limit === undefined ? {} : { limit: size }),
      ...(detailAlertStatus === undefined ? {} : { alertStatus: detailAlertStatus }), ...(detailLifecycle === undefined ? {} : { lifecycle: detailLifecycle }),
      ...(detailTiming === undefined ? {} : { timing: detailTiming }), ...(minimumHours === undefined ? {} : { minHours: minimumHours }),
      ...(maximumHours === undefined ? {} : { maxHours: maximumHours }),
      ...(detailAlertFrom === undefined ? {} : { alertFrom: detailAlertFrom }), ...(detailAlertTo === undefined ? {} : { alertTo: detailAlertTo }),
      ...(timingSummary ? { timingSummary: detailTimingSummary } : {}), ...(target ? { targetHours } : {}),
      ...(detailTargetStatus === undefined ? {} : { targetStatus: detailTargetStatus }) },
      entries: report.details.slice(0, size).map(row => ({ ...row, observedAt: new Date(row.observedAt).toISOString(),
        ...(timing ? { alertCreatedAt: row.alertCreatedAt ? new Date(row.alertCreatedAt).toISOString() : null } : {}) })),
      truncated, ...(lifecycle || timing ? { filteredCount: report.filteredCount } : {}),
      ...(timingSummary ? { timingSummary: report.timingSummary } : {}),
      ...(target ? { targetSummary: report.targetSummary } : {}),
      ...(truncated ? { nextCursor: report.details[size - 1].evidenceReference } : {}) } } : {}),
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
