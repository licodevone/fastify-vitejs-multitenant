import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const readers = ['warehouse', 'controller', 'accounting_manager'];
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const reconciliationPageSize = 100;
const evidenceCauses = new Set(['MISSING_MOVEMENT', 'UNEXPECTED_MOVEMENT', 'MULTIPLE_MOVEMENTS', 'QUANTITY_MISMATCH', 'RESERVATION_MISMATCH']);
const differenceTrends = new Set(['ALL', 'INCREASED', 'DECREASED', 'SAME_COUNT', 'UNCHECKED', 'EMPTY']);
const causeArray = `array_remove(ARRAY[
  CASE WHEN result = 'MISSING' THEN 'MISSING_MOVEMENT' END,
  CASE WHEN result = 'UNEXPECTED' THEN 'UNEXPECTED_MOVEMENT' END,
  CASE WHEN "movementCount"::bigint > 1 THEN 'MULTIPLE_MOVEMENTS' END,
  CASE WHEN "expectedQuantity"::numeric <> "actualQuantity"::numeric THEN 'QUANTITY_MISMATCH' END,
  CASE WHEN "reservedDelta"::numeric <> 0 THEN 'RESERVATION_MISMATCH' END
], NULL)`;
const queueFields = `record.id, record.batch_id AS "batchId",
  to_char(record.cutoff_date, 'YYYY-MM-DD') AS "cutoffDate", record.difference_count AS "differenceCount",
  COALESCE(review.status, 'PENDING') AS status, record.created_at AS "createdAt", review.reviewed_at AS "reviewedAt"`;
const detailFields = `${queueFields}, record.reference, record.rows, record.rows_truncated AS "rowsTruncated",
  record.evidence_reference AS "evidenceReference", record.reason, record.created_by AS "createdBy",
  review.reviewed_by AS "reviewedBy", review.review_reason AS "reviewReason"`;
const recordsWithReview = `FROM erp_opening_stock_reconciliation record
  LEFT JOIN erp_opening_stock_reconciliation_review review ON review.reconciliation_id = record.id`;
const recordScope = 'WHERE record.company_id = $1 AND record.branch_id = $2';
const scopedRecords = `${recordsWithReview} ${recordScope}`;

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à conferência do saldo inicial.', 'OPENING_STOCK_RECONCILIATION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'INVALID_OPENING_STOCK_RECONCILIATION_ID');
  return value;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_OPENING_STOCK_RECONCILIATION_INPUT');
  }
  return value.trim();
}

async function getBatch(db, params, lock = false) {
  const { rows: [batch] } = await db.query(`SELECT status, reference, to_char(cutoff_date, 'YYYY-MM-DD') AS "cutoffDate",
    created_by AS "createdBy", decided_by AS "decidedBy"
    FROM erp_opening_stock_batch WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, params);
  if (!batch) fail(404, 'Lote de saldo inicial não encontrado nesta filial.', 'OPENING_STOCK_BATCH_NOT_FOUND');
  if (batch.status !== 'APPLIED') fail(409, 'A conferência exige a aplicação do lote.', 'OPENING_STOCK_RECONCILIATION_NOT_APPLIED');
  return batch;
}

function openingEvidenceQuery(batchId) {
  return `WITH expected AS (
      SELECT line, sku, quantity FROM erp_opening_stock_line WHERE company_id = $1 AND branch_id = $2 AND batch_id = ${batchId}
    ), movements AS (
      SELECT sku, count(*)::text AS count, min(id)::text AS id, sum(on_hand_delta) AS quantity, sum(reserved_delta) AS reserved
      FROM erp_stock_movement WHERE company_id = $1 AND branch_id = $2 AND source_type = 'opening_stock' AND source_id = ${batchId}
      GROUP BY sku
    ), compared AS (
      SELECT COALESCE(expected.sku, movements.sku) AS sku, line AS "lineNumber", expected.quantity::text AS "expectedQuantity",
        movements.quantity::text AS "actualQuantity", movements.reserved::text AS "reservedDelta",
        COALESCE(movements.count, '0') AS "movementCount", movements.id AS "movementId",
        CASE WHEN expected.sku IS NULL THEN 'UNEXPECTED' WHEN movements.sku IS NULL THEN 'MISSING'
          WHEN movements.count = '1' AND movements.quantity = expected.quantity AND movements.reserved = 0 THEN 'MATCHED'
          ELSE 'MISMATCHED' END AS result
      FROM expected FULL JOIN movements USING (sku)
    )`;
}

const evidenceQuery = openingEvidenceQuery('$3');

async function snapshot(db, params) {
  const { rows: [report] } = await db.query(`${evidenceQuery}, summary AS (
    SELECT count(*) FILTER (WHERE result <> 'MATCHED')::integer AS "differenceCount", count(*) > 250 AS "rowsTruncated",
      CASE WHEN count(*) > 250 THEN jsonb_agg(to_jsonb(compared) ORDER BY sku COLLATE "C")::text END AS "completeEvidence"
    FROM compared
  ), preview AS (
    SELECT * FROM compared ORDER BY "lineNumber" NULLS LAST, sku LIMIT 250
  ) SELECT summary.*, ARRAY(SELECT to_jsonb(preview) FROM preview ORDER BY "lineNumber" NULLS LAST, sku) AS rows
    FROM summary`, params);
  if (!report.rows.length) fail(409, 'O lote aplicado não tem linhas ou movimentos para conferência.', 'OPENING_STOCK_RECONCILIATION_EMPTY');
  const { completeEvidence, ...evidence } = report;
  return { ...evidence, digest: completeEvidence === null ? null : createHash('sha256').update(completeEvidence, 'utf8').digest('hex') };
}

export async function readOpeningStockCurrentEvidence(db, actor, batchId, {
  sku, result, cursor, limit = 50, cause, direction, diagnostics,
} = {}) {
  const key = [...scope(actor), identifier(batchId).toLowerCase()];
  if (result !== undefined && !['MATCHED', 'MISSING', 'MISMATCHED', 'UNEXPECTED'].includes(result)) {
    fail(400, 'Selecione um resultado válido para o confronto.', 'INVALID_OPENING_STOCK_EVIDENCE_RESULT');
  }
  if (cause !== undefined && !evidenceCauses.has(cause)) {
    fail(400, 'Selecione uma causa válida para o confronto.', 'INVALID_OPENING_STOCK_EVIDENCE_CAUSE');
  }
  if (diagnostics !== undefined && diagnostics !== '1') {
    fail(400, 'Informe diagnóstico igual a 1 para incluir as causas.', 'INVALID_OPENING_STOCK_EVIDENCE_DIAGNOSTICS');
  }
  if (direction !== undefined && !['SHORTAGE', 'EXCESS', 'BALANCED'].includes(direction)) {
    fail(400, 'Selecione uma direção válida para a diferença física.', 'INVALID_OPENING_STOCK_EVIDENCE_DIRECTION');
  }
  const includeDiagnostics = diagnostics === '1' || cause !== undefined || direction !== undefined;
  const selectedSku = sku === undefined ? null : requiredText(sku, 'o SKU', 120);
  const afterSku = cursor === undefined ? null : requiredText(cursor, 'o cursor', 120);
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite entre 1 e 100 linhas.', 'INVALID_OPENING_STOCK_EVIDENCE_LIMIT');
  }
  const { reference, cutoffDate } = await getBatch(db, key);
  const { rows: [report] } = await db.query(`${evidenceQuery}, quantities AS (
      SELECT compared.*, coalesce("actualQuantity"::numeric, 0) - coalesce("expectedQuantity"::numeric, 0) AS delta
      FROM compared
    ), diagnosed AS (
      SELECT quantities.*, CASE WHEN delta < 0 THEN 'SHORTAGE' WHEN delta > 0 THEN 'EXCESS' ELSE 'BALANCED' END AS direction,
        CASE WHEN $9::boolean THEN ${causeArray} END AS causes FROM quantities
    ), filtered AS (
      SELECT * FROM diagnosed WHERE ($4::text IS NULL OR sku = $4) AND ($5::text IS NULL OR result = $5)
        AND ($8::text IS NULL OR $8 = ANY(causes)) AND ($10::text IS NULL OR direction = $10)
    ), page AS (
      SELECT * FROM filtered WHERE ($6::text IS NULL OR sku COLLATE "C" > $6)
      ORDER BY sku COLLATE "C" LIMIT $7
    )
    SELECT jsonb_build_object(
      'total', count(*)::text, 'matched', count(*) FILTER (WHERE result = 'MATCHED')::text,
      'missing', count(*) FILTER (WHERE result = 'MISSING')::text,
      'mismatched', count(*) FILTER (WHERE result = 'MISMATCHED')::text,
      'unexpected', count(*) FILTER (WHERE result = 'UNEXPECTED')::text,
      'filteredCount', (SELECT count(*)::text FROM filtered)
    ) AS summary,
    CASE WHEN $9 THEN (SELECT coalesce(jsonb_object_agg(cause, count), '{}'::jsonb)
      FROM (SELECT cause, count(*)::text FROM diagnosed CROSS JOIN LATERAL unnest(causes) AS cause GROUP BY cause) counts)
    END AS "causeCounts",
    CASE WHEN $9 THEN (SELECT jsonb_build_object(
      'shortage', count(*) FILTER (WHERE direction = 'SHORTAGE')::text,
      'excess', count(*) FILTER (WHERE direction = 'EXCESS')::text,
      'balanced', count(*) FILTER (WHERE direction = 'BALANCED')::text)
      FROM filtered) END AS "directionCounts",
    ARRAY(SELECT CASE WHEN $9 THEN (to_jsonb(page) - 'delta') || jsonb_build_object('quantityDelta', delta::text)
      ELSE to_jsonb(page) - ARRAY['causes', 'delta', 'direction'] END FROM page ORDER BY sku COLLATE "C") AS rows
    FROM compared`, [...key, selectedSku, result ?? null, afterSku, size + 1, cause ?? null, includeDiagnostics, direction ?? null]);
  const rows = report.rows.slice(0, size);
  return { schemaVersion: 1, batchId: key[2], reference, cutoffDate,
    filters: { sku: selectedSku, result: result ?? null, cursor: afterSku, limit: size,
      ...(includeDiagnostics ? { cause: cause ?? null, direction: direction ?? null } : {}) },
    summary: report.summary, ...(includeDiagnostics ? { causeCounts: report.causeCounts, directionCounts: report.directionCounts } : {}),
    rows, nextCursor: report.rows.length > size ? rows.at(-1).sku : null };
}

async function getRecord(db, params, batchId, id, { includeDigest = false } = {}) {
  const { rows: [record] } = await db.query(`SELECT ${detailFields}${includeDigest ? ', record.evidence_digest AS digest' : ''}
    ${scopedRecords} AND record.batch_id = $3 AND record.id = $4`,
    [...params, batchId, id]);
  if (!record) fail(404, 'Conferência não encontrada neste lote.', 'OPENING_STOCK_RECONCILIATION_NOT_FOUND');
  return record;
}

function evidenceSummary({ reference, cutoffDate, differenceCount, rowsTruncated }) {
  return { reference, cutoffDate, differenceCount, rowsTruncated };
}

function recordedEvidence(record) {
  return { ...evidenceSummary(record), rows: record.rows };
}

async function currentEvidence(db, params, { reference, cutoffDate }) {
  return { reference, cutoffDate, ...await snapshot(db, params) };
}

export async function compareOpeningStockReconciliation(db, actor, batchId, id) {
  const params = scope(actor);
  const key = [...params, identifier(batchId)];
  const recordId = identifier(id);
  const batch = await getBatch(db, key);
  const record = await getRecord(db, params, batchId, recordId, { includeDigest: true });
  const recorded = recordedEvidence(record);
  const { digest, ...current } = await currentEvidence(db, key, batch);
  const before = new Map(recorded.rows.map(row => [row.sku, row]));
  const after = new Map(current.rows.map(row => [row.sku, row]));
  const changes = [...new Set([...before.keys(), ...after.keys()])].flatMap(sku => {
    const previous = before.get(sku) ?? null;
    const latest = after.get(sku) ?? null;
    return isDeepStrictEqual(previous, latest) ? [] : [{ sku, recorded: previous, current: latest }];
  });
  const completeComparison = record.digest != null;
  const comparisonStatus = !isDeepStrictEqual(recorded, current) || (completeComparison && record.digest !== digest) ? 'CHANGED'
    : current.rowsTruncated && !completeComparison ? 'PARTIAL' : 'MATCHED';
  return { schemaVersion: 1, batchId: record.batchId, reconciliationId: record.id, reconciliationStatus: record.status,
    comparisonStatus, recorded: evidenceSummary(recorded), current: evidenceSummary(current), changes,
    ...(completeComparison ? { completeComparison: true } : {}) };
}

async function readOpeningStockReconciliations(db, actor, batchId, {
  status, batchId: selectedBatch, differences, cutoffFrom, cutoffTo, asOf, limit, cursor,
} = {}, columns) {
  const params = scope(actor, batchId === undefined ? ['accounting_manager'] : readers);
  if (batchId !== undefined) await getBatch(db, [...params, identifier(batchId)]);
  if (batchId === undefined && status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para a conferência de estoque inicial.', 'INVALID_OPENING_STOCK_RECONCILIATION_STATUS');
  }
  if (differences !== undefined && !['WITH_DIFFERENCES', 'WITHOUT_DIFFERENCES'].includes(differences)) {
    fail(400, 'Informe um filtro válido de divergências.', 'INVALID_OPENING_STOCK_RECONCILIATION_DIFFERENCES');
  }
  if ((cutoffFrom !== undefined && !isBusinessDate(cutoffFrom)) || (cutoffTo !== undefined && !isBusinessDate(cutoffTo))
      || (cutoffFrom && cutoffTo && cutoffFrom > cutoffTo)) {
    fail(400, 'Informe um intervalo válido de datas de corte.', 'INVALID_OPENING_STOCK_RECONCILIATION_CUTOFF');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de referência válida em UTC.', 'INVALID_OPENING_STOCK_RECONCILIATION_AS_OF');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? reconciliationPageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > reconciliationPageSize) {
    fail(400, 'Informe um limite de 1 a 100 conferências.', 'INVALID_OPENING_STOCK_RECONCILIATION_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Use um cursor de conferência desta filial.', 'INVALID_OPENING_STOCK_RECONCILIATION_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const selectedId = selectedBatch === undefined ? undefined : identifier(selectedBatch).toLowerCase();
  const hasDifferences = differences === undefined ? null : differences === 'WITH_DIFFERENCES';
  const { rows } = await db.query(`WITH boundary AS (
      SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS end_at
    ), filtered AS NOT MATERIALIZED (
      SELECT ${columns} ${recordsWithReview}
        AND ($11::date IS NULL OR review.reviewed_at < (SELECT end_at FROM boundary))
      ${recordScope} AND ($3::uuid IS NULL OR record.batch_id = $3)
        AND ($11::date IS NULL OR record.created_at < (SELECT end_at FROM boundary))
        AND ($4::text IS NULL OR coalesce(review.status, 'PENDING') = $4)
        AND ($5::boolean IS NULL OR (record.difference_count > 0) = $5)
        AND ($6::date IS NULL OR record.cutoff_date >= $6) AND ($7::date IS NULL OR record.cutoff_date <= $7)
    ), anchor AS (
      SELECT id, created_at FROM erp_opening_stock_reconciliation WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid
        AND ($11::date IS NULL OR created_at < (SELECT end_at FROM boundary))
    ), page AS (
      SELECT * FROM filtered WHERE $9::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY (NOT $10::boolean AND status = 'PENDING') DESC, "createdAt" DESC, id DESC LIMIT $8
    ) SELECT page.*, meta.total, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
      FROM (SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta LEFT JOIN page ON true
      ORDER BY (NOT $10::boolean AND status = 'PENDING') DESC, "createdAt" DESC, id DESC`,
  [...params, batchId ?? selectedId ?? null, batchId === undefined ? status ?? null : null, hasDifferences,
    cutoffFrom ?? null, cutoffTo ?? null, size + 1, cursor ?? null, paged, asOf ?? null]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de conferência desta filial.', 'INVALID_OPENING_STOCK_RECONCILIATION_CURSOR');
  const reconciliations = rows[0].id ? rows.slice(0, size).map(({ total, cursorFound, ...row }) => row) : [];
  const truncated = rows.length > size;
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ batchId: selectedId, differences, cutoffFrom, cutoffTo, asOf,
    limit: limit === undefined ? undefined : size, cursor: cursor?.toLowerCase() })
    .filter(([, value]) => value !== undefined)) };
  return { filters, report: { reconciliations, truncated, ...(paged ? { total: rows[0].total,
    nextCursor: truncated ? reconciliations.at(-1).id : null } : {}) } };
}

export async function listOpeningStockReconciliations(db, actor, batchId, selection) {
  return (await readOpeningStockReconciliations(db, actor, batchId, selection, detailFields)).report;
}

export async function exportOpeningStockReconciliationQueue(db, actor, selection) {
  const { filters, report } = await readOpeningStockReconciliations(db, actor, undefined, selection, queueFields);
  return { schemaVersion: 1, filters, ...report };
}

export async function readOpeningStockCoverage(db, actor, {
  from, to, status, differences, reviewedFrom, reviewedTo, live, liveStatus, liveCauses, liveCause, differenceTrend, cursor,
} = {}) {
  const params = scope(actor);
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)
      || (reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
      || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)
      || (status !== undefined && status !== 'UNCHECKED' && !statuses.has(status))
      || (differences !== undefined && !['WITH_DIFFERENCES', 'WITHOUT_DIFFERENCES'].includes(differences))
      || (live !== undefined && live !== '1')
      || (liveStatus !== undefined && !['MATCHED', 'DIVERGENT', 'EMPTY'].includes(liveStatus))
      || (liveCauses !== undefined && liveCauses !== '1') || (liveCause !== undefined && !evidenceCauses.has(liveCause))) {
    fail(400, 'Informe filtros válidos de datas, conferência e movimentos atuais da abertura.', 'INVALID_OPENING_STOCK_COVERAGE_FILTER');
  }
  if (differenceTrend !== undefined && !differenceTrends.has(differenceTrend)) {
    fail(400, 'Informe uma variação válida das divergências de estoque inicial.', 'INVALID_OPENING_STOCK_DIFFERENCE_TREND');
  }
  const position = typeof cursor === 'string' ? cursor.split('/') : [];
  if (cursor !== undefined && (position.length !== 2 || !isBusinessDate(position[0]) || position[1].length !== 36 || !uuid.test(position[1]))) {
    fail(400, 'Informe um cursor válido para a cobertura.', 'INVALID_OPENING_STOCK_COVERAGE_CURSOR');
  }
  const pageSize = 50;
  const hasDifferences = differences === undefined ? null : differences === 'WITH_DIFFERENCES';
  const includeCauses = liveCauses === '1' || liveCause !== undefined;
  const compareDifferences = differenceTrend !== undefined;
  const includeLive = live === '1' || liveStatus !== undefined || includeCauses || compareDifferences;
  const trendParameter = includeCauses ? '$14' : '$13';
  const { rows } = await db.query(`WITH classified AS (
    SELECT batch.id AS "batchId", batch.reference, batch.cutoff_date,
      latest.id AS "reconciliationId", latest.difference_count AS "differenceCount",
      latest.created_at AS "checkedAt", latest.reviewed_at AS "reviewedAt",
      CASE WHEN latest.id IS NULL THEN 'UNCHECKED' ELSE coalesce(latest.status, 'PENDING') END AS status
      ${includeLive ? `, current.diff_count AS "liveDifferenceCount",
        CASE WHEN current.row_count = 0 THEN 'EMPTY'
          WHEN current.diff_count <> '0' THEN 'DIVERGENT' ELSE 'MATCHED' END AS "liveStatus"` : ''}
      ${includeCauses ? ', current.cause_counts AS "liveCauseCounts"' : ''}
      ${compareDifferences ? `, CASE WHEN latest.id IS NULL THEN 'UNCHECKED'
          WHEN current.row_count = 0 THEN 'EMPTY'
          WHEN current.diff_count::bigint > latest.difference_count THEN 'INCREASED'
          WHEN current.diff_count::bigint < latest.difference_count THEN 'DECREASED'
          ELSE 'SAME_COUNT' END AS "differenceTrend",
        CASE WHEN latest.id IS NOT NULL AND current.row_count > 0
          THEN (current.diff_count::bigint - latest.difference_count)::text END AS "differenceDelta"` : ''}
    FROM erp_opening_stock_batch batch LEFT JOIN LATERAL (
      SELECT record.id, record.difference_count, record.created_at, review.status, review.reviewed_at
      FROM erp_opening_stock_reconciliation record
      LEFT JOIN erp_opening_stock_reconciliation_review review ON review.reconciliation_id = record.id
      WHERE (record.company_id, record.branch_id, record.batch_id) = (batch.company_id, batch.branch_id, batch.id)
      ORDER BY record.created_at DESC, record.id DESC LIMIT 1
    ) latest ON true
    ${includeLive ? `CROSS JOIN LATERAL (
      ${openingEvidenceQuery('batch.id')}
      SELECT count(*) AS row_count, count(*) FILTER (WHERE result <> 'MATCHED')::text AS diff_count
        ${includeCauses ? `, (SELECT coalesce(jsonb_object_agg(cause, sku_count), '{}'::jsonb)
          FROM (SELECT cause, count(*)::text AS sku_count
            FROM compared CROSS JOIN LATERAL unnest(${causeArray}) AS causes(cause) GROUP BY cause) counts) AS cause_counts` : ''}
      FROM compared
    ) current` : ''}
    WHERE batch.company_id = $1 AND batch.branch_id = $2 AND batch.status = 'APPLIED'
      AND ($3::date IS NULL OR batch.cutoff_date >= $3) AND ($4::date IS NULL OR batch.cutoff_date <= $4)
  ), filtered AS (
    SELECT * FROM classified WHERE ($5::text IS NULL OR status = $5)
      AND ($9::boolean IS NULL OR ("differenceCount" > 0) = $9)
      AND ($10::date IS NULL OR "reviewedAt" >= ($10::date::timestamp AT TIME ZONE 'UTC'))
      AND ($11::date IS NULL OR "reviewedAt" < (($11::date + 1)::timestamp AT TIME ZONE 'UTC'))
      ${includeLive ? 'AND ($12::text IS NULL OR "liveStatus" = $12)' : ''}
      ${includeCauses ? 'AND ($13::text IS NULL OR "liveCauseCounts" ? $13)' : ''}
      ${compareDifferences ? `AND (${trendParameter}::text = 'ALL' OR "differenceTrend" = ${trendParameter})` : ''}
  ), page AS (
    SELECT * FROM filtered WHERE ($6::date IS NULL OR (cutoff_date, "batchId") < ($6, $7::uuid))
    ORDER BY cutoff_date DESC, "batchId" DESC LIMIT $8
  ), totals AS (
    SELECT jsonb_build_object('applied', count(*)::text,
      'unchecked', count(*) FILTER (WHERE status = 'UNCHECKED')::text,
      'pending', count(*) FILTER (WHERE status = 'PENDING')::text,
      'approved', count(*) FILTER (WHERE status = 'APPROVED')::text,
      'rejected', count(*) FILTER (WHERE status = 'REJECTED')::text) AS summary,
      (SELECT count(*)::text FROM filtered) AS "matchingCount"
      ${includeLive ? `, jsonb_build_object(
        'matched', count(*) FILTER (WHERE "liveStatus" = 'MATCHED')::text,
        'divergent', count(*) FILTER (WHERE "liveStatus" = 'DIVERGENT')::text,
        'empty', count(*) FILTER (WHERE "liveStatus" = 'EMPTY')::text) AS "liveSummary"` : ''}
    FROM classified
  )
  SELECT page."batchId", page.reference, to_char(page.cutoff_date, 'YYYY-MM-DD') AS "cutoffDate",
    page."reconciliationId", page."differenceCount", page."checkedAt", page."reviewedAt", page.status, totals.summary, totals."matchingCount"
    ${includeLive ? ', page."liveStatus", page."liveDifferenceCount", totals."liveSummary"' : ''}
    ${includeCauses ? `, page."liveCauseCounts",
    (SELECT coalesce(jsonb_object_agg(cause, jsonb_build_object('batches', batches, 'skuOccurrences', sku_occurrences)), '{}'::jsonb)
      FROM (SELECT cause, count(*)::text AS batches, sum(sku_count::numeric)::text AS sku_occurrences
        FROM classified CROSS JOIN LATERAL jsonb_each_text("liveCauseCounts") AS causes(cause, sku_count)
        GROUP BY cause) counts) AS "liveCauseSummary"` : ''}
    ${compareDifferences ? `, page."differenceTrend", page."differenceDelta",
      (SELECT coalesce(jsonb_object_agg("differenceTrend", count), '{}'::jsonb)
        FROM (SELECT "differenceTrend", count(*)::text AS count FROM classified GROUP BY "differenceTrend") counts)
        AS "differenceTrendSummary"` : ''}
  FROM totals LEFT JOIN page ON true ORDER BY page.cutoff_date DESC, page."batchId" DESC`,
  [...params, from ?? null, to ?? null, status ?? null, position[0] ?? null, position[1] ?? null, pageSize + 1, hasDifferences,
    reviewedFrom ?? null, reviewedTo ?? null, ...(includeLive ? [liveStatus ?? null] : []), ...(includeCauses ? [liveCause ?? null] : []),
    ...(compareDifferences ? [differenceTrend] : [])]);
  const batches = rows[0].batchId
    ? rows.slice(0, pageSize).map(({ summary, liveSummary, liveCauseSummary, differenceTrendSummary, matchingCount, ...batch }) => batch) : [];
  const truncated = rows.length > pageSize;
  const last = batches.at(-1);
  return { schemaVersion: 1, filters: { from: from ?? null, to: to ?? null, status: status ?? null, cursor: cursor?.toLowerCase() ?? null,
    ...(differences === undefined ? {} : { differences }),
    ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }),
    ...(live === undefined ? {} : { live }), ...(liveStatus === undefined ? {} : { liveStatus }),
    ...(liveCauses === undefined ? {} : { liveCauses }), ...(liveCause === undefined ? {} : { liveCause }),
    ...(compareDifferences ? { differenceTrend } : {}) },
    summary: rows[0].summary, ...(includeLive ? { liveSummary: rows[0].liveSummary } : {}),
    ...(includeCauses ? { liveCauseSummary: rows[0].liveCauseSummary } : {}),
    ...(compareDifferences ? { differenceTrendSummary: rows[0].differenceTrendSummary } : {}),
    matchingCount: rows[0].matchingCount, batches, truncated, nextCursor: truncated ? `${last.cutoffDate}/${last.batchId}` : null };
}

export async function exportOpeningStockReconciliations(db, actor, batchId = '') {
  const report = await listOpeningStockReconciliations(db, actor, batchId);
  return { schemaVersion: 1, batchId: batchId.toLowerCase(), ...report };
}

export async function createOpeningStockReconciliation(client, actor, batchId, { evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  const key = [...params, identifier(batchId)];
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const batch = await getBatch(client, key, true);
  const existing = await client.query(`SELECT 1 FROM erp_opening_stock_reconciliation record
    LEFT JOIN erp_opening_stock_reconciliation_review review ON review.reconciliation_id = record.id
    WHERE record.company_id = $1 AND record.branch_id = $2 AND record.batch_id = $3
    AND (review.status IS NULL OR review.status = 'APPROVED')`, key);
  if (existing.rowCount) fail(409, 'O lote já possui uma conferência pendente ou aprovada.', 'OPENING_STOCK_RECONCILIATION_DUPLICATE');
  const evidenceSnapshot = await snapshot(client, key);
  const id = randomUUID();
  await client.query(`INSERT INTO erp_opening_stock_reconciliation
    (company_id, branch_id, batch_id, id, reference, cutoff_date, rows, difference_count, rows_truncated, evidence_reference, reason, created_by, evidence_digest)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [...key, id, batch.reference, batch.cutoffDate, JSON.stringify(evidenceSnapshot.rows), evidenceSnapshot.differenceCount,
    evidenceSnapshot.rowsTruncated, evidence, explanation, actor.id, evidenceSnapshot.digest]);
  return getRecord(client, params, batchId, id);
}

export async function reviewOpeningStockReconciliation(client, actor, batchId, id, { decision, reason } = {}) {
  const params = scope(actor, ['accounting_manager']);
  const key = [...params, identifier(batchId)];
  identifier(id);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'INVALID_OPENING_STOCK_RECONCILIATION_DECISION');
  const explanation = requiredText(reason, 'o parecer', 400);
  const batch = await getBatch(client, key, true);
  const record = await getRecord(client, params, batchId, id, { includeDigest: true });
  if ([batch.createdBy, batch.decidedBy, record.createdBy].includes(actor.id)) {
    fail(403, 'A conferência exige revisão por pessoa distinta da criação e da aplicação do lote.', 'OPENING_STOCK_RECONCILIATION_SEGREGATION');
  }
  if (record.status !== 'PENDING') fail(409, 'A conferência já foi revisada.', 'OPENING_STOCK_RECONCILIATION_ALREADY_REVIEWED');
  if (decision === 'approve') {
    const { digest, ...current } = await currentEvidence(client, key, batch);
    if (!isDeepStrictEqual(recordedEvidence(record), current) || (record.digest != null && record.digest !== digest)) {
      fail(409, 'A origem da conferência diverge da evidência registrada.', 'OPENING_STOCK_RECONCILIATION_CHANGED');
    }
    if (current.differenceCount || current.rowsTruncated) {
      fail(409, 'A conferência contém diferenças e não pode ser aprovada.', 'OPENING_STOCK_RECONCILIATION_HAS_DIFFERENCES');
    }
  }
  await client.query(`INSERT INTO erp_opening_stock_reconciliation_review
    (reconciliation_id, created_by, status, review_reason, reviewed_by) VALUES ($1,$2,$3,$4,$5)`,
  [id, record.createdBy, decision === 'approve' ? 'APPROVED' : 'REJECTED', explanation, actor.id]);
  return getRecord(client, params, batchId, id);
}
