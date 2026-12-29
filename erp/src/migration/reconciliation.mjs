import { randomUUID } from 'node:crypto';
import { isValidBrazilianCnpj, normalizeBrazilianCnpj } from '../localization/index.mjs';
import { isValidPortugueseNif, normalizePortugueseNif } from '../localization/portugal.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readers = ['master_data', 'controller'];
const pageSize = 100;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const cutoverIssues = ['AUDIT_MISSING', 'RECORD_MISSING', 'RECORD_INACTIVE', 'RECORD_REVISED'];
const importCollections = ['partners', 'products'];
const comparableFields = ['active', 'kind', 'name', 'taxCountry', 'taxId', 'unit'];
const reviewStatus = "CASE review.decision WHEN 'approve' THEN 'APPROVED' WHEN 'reject' THEN 'REJECTED' ELSE 'PENDING' END";
const registryColumns = `batch.id, batch.partner_count AS "partnerCount", batch.product_count AS "productCount",
  (batch.partner_count + batch.product_count) AS total, batch.created_at AS "createdAt",
  ${reviewStatus} AS status, review.reviewed_at AS "reviewedAt"`;
const columns = `${registryColumns}, batch.created_by AS "createdBy",
  review.reviewed_by AS "reviewedBy", review.reason AS "reviewReason",
  review.evidence_reference AS "evidenceReference"`;
const batchSource = 'FROM erp_master_import_batch batch LEFT JOIN erp_master_import_review review ON review.batch_id = batch.id';
const batchScope = 'WHERE batch.company_id = $1 AND batch.branch_id = $2';
const scopeQuery = `${batchSource} ${batchScope}`;
const evidenceStatuses = ['COMPLETE', 'PARTIAL', 'MISSING'];
const originIssues = ['NON_INITIAL_VERSION', 'INSERTION_NOT_FOUND', 'INITIAL_EVENT_NOT_INSERTION', 'AUTHOR_MISMATCH'];

function originIdentity(source, company) {
  return `${source}.company_id = ${company} AND ${source}.entity_id = line.data->>'entityId'
    AND ${source}.entity = CASE line.data->>'collection' WHEN 'partners' THEN 'partner' WHEN 'products' THEN 'product' END
    AND line.data->>'recordVersion' = '1' AND ${source}.version = 1`;
}

function originAuditJoin(company, author, cutoff = '') {
  return `LEFT JOIN erp_master_change source ON ${originIdentity('source', company)}
    AND source.before_snapshot IS NULL AND source.actor_id = ${author} ${cutoff}`;
}

const originIssueCase = `CASE
  WHEN source.id IS NOT NULL THEN NULL
  WHEN line.data->>'recordVersion' IS DISTINCT FROM '1' THEN 'NON_INITIAL_VERSION'
  WHEN candidate.id IS NULL THEN 'INSERTION_NOT_FOUND'
  WHEN candidate.before_snapshot IS NOT NULL THEN 'INITIAL_EVENT_NOT_INSERTION'
  ELSE 'AUTHOR_MISMATCH' END`;

const originIssueKeys = originIssues.map(issue => `('${issue}')`).join(', ');

function coverageJoin(includeIssues) {
  return `CROSS JOIN LATERAL (
    SELECT count(DISTINCT audit_id)::integer AS matched${includeIssues ? `,
      jsonb_build_object(${originIssues.map(issue =>
        `'${issue}', count(*) FILTER (WHERE issue = '${issue}')::integer`).join(', ')}) AS "originIssueCounts"` : ''}
    FROM (
      SELECT source.id AS audit_id${includeIssues ? `, ${originIssueCase} AS issue` : ''}
      FROM jsonb_array_elements(batch.lines) line(data)
      ${originAuditJoin('batch.company_id', 'batch.created_by', 'AND (boundary.ends_at IS NULL OR source.occurred_at < boundary.ends_at)')}
      ${includeIssues ? `LEFT JOIN erp_master_change candidate ON source.id IS NULL AND ${originIdentity('candidate', 'batch.company_id')}
        AND (boundary.ends_at IS NULL OR candidate.occurred_at < boundary.ends_at)` : ''}
    ) audited
  ) origin`;
}
const coverageColumns = `origin.matched AS "matchedRecords", greatest(0, batch.partner_count + batch.product_count - origin.matched) AS "missingRecords",
  CASE WHEN origin.matched = batch.partner_count + batch.product_count THEN 'COMPLETE'
    WHEN origin.matched = 0 THEN 'MISSING' ELSE 'PARTIAL' END AS "evidenceStatus"`;

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à conciliação de importações.', 'MASTER_IMPORT_RECONCILIATION_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function reference(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'MASTER_IMPORT_RECONCILIATION_INVALID');
  }
  return value.trim();
}

async function readBatch(db, keys, id, lock = false) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(400, 'Informe um identificador de lote válido.', 'INVALID_MASTER_IMPORT_BATCH');
  const { rows: [batch] } = await db.query(`SELECT ${columns}, batch.lines AS rows ${scopeQuery} AND batch.id = $3${lock ? ' FOR UPDATE OF batch' : ''}`,
    [...keys, id]);
  if (!batch) fail(404, 'Lote de importação não encontrado nesta filial.', 'MASTER_IMPORT_BATCH_NOT_FOUND');
  return batch;
}

export async function recordMasterImportBatch(client, actor, created) {
  const keys = scope(actor, ['master_data']);
  const lines = created.map(({ collection, row, record }) => ({ collection, row,
    entityId: collection === 'partners' ? record.id : record.sku, recordVersion: record.version }));
  const partnerCount = lines.filter(line => line.collection === 'partners').length;
  const id = randomUUID();
  await client.query(`INSERT INTO erp_master_import_batch (id, company_id, branch_id, partner_count, product_count, lines, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, ...keys, partnerCount, lines.length - partnerCount, JSON.stringify(lines), actor.id]);
  return id;
}

async function readMasterImportRegistry(db, actor, {
  status, q = '', composition, importedFrom, importedTo, reviewedFrom, reviewedTo, limit, cursor, evidenceCoverage, evidenceStatus,
  originIssue, originIssueSummary, asOf, minPendingHours,
} = {}, projection) {
  const keys = scope(actor);
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para o lote de importação.', 'INVALID_MASTER_IMPORT_BATCH_STATUS');
  }
  if (typeof q !== 'string' || q.trim().length > 160 || q.includes('\0')) {
    fail(400, 'Informe até 160 caracteres do identificador do lote ou da referência da evidência.', 'INVALID_MASTER_IMPORT_BATCH_SEARCH');
  }
  if (composition !== undefined && !['PARTNERS', 'PRODUCTS', 'MIXED'].includes(composition)) {
    fail(400, 'Informe uma composição válida para o lote de importação.', 'INVALID_MASTER_IMPORT_BATCH_COMPOSITION');
  }
  if ((importedFrom !== undefined && !isBusinessDate(importedFrom)) || (importedTo !== undefined && !isBusinessDate(importedTo))
      || (importedFrom && importedTo && importedFrom > importedTo)) {
    fail(400, 'Informe um intervalo válido de datas de importação em UTC.', 'INVALID_MASTER_IMPORT_BATCH_DATE_RANGE');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
      || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de datas de revisão em UTC.', 'INVALID_MASTER_IMPORT_BATCH_REVIEW_DATE_RANGE');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_MASTER_IMPORT_BATCH_AS_OF');
  }
  const pendingHours = minPendingHours === undefined ? undefined : Number(minPendingHours);
  if (pendingHours !== undefined && (String(pendingHours) !== minPendingHours || !Number.isInteger(pendingHours)
    || pendingHours < 0 || pendingHours > 87600)) {
    fail(400, 'Informe de 0 a 87600 horas completas sem parecer.', 'INVALID_MASTER_IMPORT_BATCH_PENDING_HOURS');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 lotes.', 'INVALID_MASTER_IMPORT_BATCH_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a fila de importações.', 'INVALID_MASTER_IMPORT_BATCH_CURSOR');
  }
  if (evidenceCoverage !== undefined && evidenceCoverage !== '1'
    || evidenceStatus !== undefined && !evidenceStatuses.includes(evidenceStatus)) {
    fail(400, 'Selecione uma situação válida para a trilha de origem ou use evidenceCoverage=1.', 'INVALID_MASTER_IMPORT_EVIDENCE_COVERAGE');
  }
  if ((originIssueSummary !== undefined && originIssueSummary !== '1')
    || (originIssue !== undefined && !originIssues.includes(originIssue))) {
    fail(400, 'Selecione uma causa válida ou use originIssueSummary=1.', 'INVALID_MASTER_IMPORT_ORIGIN_ISSUE_FILTER');
  }
  const paged = limit !== undefined || cursor !== undefined || pendingHours !== undefined;
  const includeIssues = originIssueSummary === '1' || originIssue !== undefined;
  const includeCoverage = evidenceCoverage === '1' || evidenceStatus !== undefined || includeIssues;
  const term = q.trim();
  const { rows } = await db.query(`WITH boundary AS (
    SELECT (($13::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
  ), anchor AS (
    SELECT created_at, id FROM erp_master_import_batch CROSS JOIN boundary
    WHERE company_id = $1 AND branch_id = $2 AND id = $9 AND (boundary.ends_at IS NULL OR created_at < boundary.ends_at)
  ), scoped AS ${includeCoverage ? '' : 'NOT MATERIALIZED'} (
    SELECT ${projection}${includeCoverage ? `, ${coverageColumns}` : ''}${includeIssues ? ', origin."originIssueCounts"' : ''}
      FROM erp_master_import_batch batch CROSS JOIN boundary
      LEFT JOIN erp_master_import_review review ON review.batch_id = batch.id
        AND (boundary.ends_at IS NULL OR review.reviewed_at < boundary.ends_at)
      ${includeCoverage ? coverageJoin(includeIssues) : ''} ${batchScope} AND ($3::text IS NULL OR ${reviewStatus} = $3)
      AND (boundary.ends_at IS NULL OR batch.created_at < boundary.ends_at)
      AND ($4 = '' OR strpos(batch.id::text, lower($4)) > 0 OR strpos(lower(review.evidence_reference), lower($4)) > 0)
      AND ($6::text IS NULL OR CASE WHEN batch.product_count = 0 THEN 'PARTNERS' WHEN batch.partner_count = 0 THEN 'PRODUCTS' ELSE 'MIXED' END = $6)
      AND ($7::date IS NULL OR batch.created_at >= ($7::date::timestamp AT TIME ZONE 'UTC'))
      AND ($8::date IS NULL OR batch.created_at < (($8::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND ($11::date IS NULL OR review.reviewed_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
      AND ($12::date IS NULL OR review.reviewed_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND ($14::int IS NULL OR (review.batch_id IS NULL AND batch.created_at <=
        coalesce(boundary.ends_at - interval '1 microsecond', statement_timestamp()) - $14::int * interval '1 hour'))
  ), by_evidence AS NOT MATERIALIZED (
    SELECT * FROM scoped ${includeCoverage ? 'WHERE ($15::text IS NULL OR "evidenceStatus" = $15)' : ''}
  ), filtered AS NOT MATERIALIZED (
    SELECT * FROM by_evidence ${includeIssues ? 'WHERE $16::text IS NULL OR ("originIssueCounts"->>$16)::integer > 0' : ''}
  ), page AS (
    SELECT * FROM filtered WHERE ($9::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor))
    ORDER BY "createdAt" DESC, id DESC LIMIT $5
  ) SELECT page.*, meta."filteredCount", ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    ${includeCoverage ? `, (SELECT jsonb_build_object(
      'complete', count(*) FILTER (WHERE "evidenceStatus" = 'COMPLETE')::text,
      'partial', count(*) FILTER (WHERE "evidenceStatus" = 'PARTIAL')::text,
      'missing', count(*) FILTER (WHERE "evidenceStatus" = 'MISSING')::text
    ) FROM scoped) AS "evidenceSummary"` : ''}
    ${includeIssues ? `, ARRAY(
      SELECT jsonb_build_object('issue', causes.issue,
        'batches', count(*) FILTER (WHERE ("originIssueCounts"->>causes.issue)::integer > 0)::text,
        'lines', coalesce(sum(("originIssueCounts"->>causes.issue)::integer), 0)::text)
      FROM (VALUES ${originIssueKeys}) causes(issue) LEFT JOIN by_evidence ON true
      GROUP BY causes.issue ORDER BY causes.issue
    ) AS "originIssueSummary"` : ''}
    FROM (SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount") meta
    LEFT JOIN page ON true ORDER BY "createdAt" DESC, id DESC`,
  [...keys, status ?? null, term, size + 1, composition ?? null, importedFrom ?? null, importedTo ?? null, cursor ?? null, paged,
    reviewedFrom ?? null, reviewedTo ?? null, asOf ?? null, pendingHours ?? null,
    ...(includeCoverage ? [evidenceStatus ?? null] : []), ...(includeIssues ? [originIssue ?? null] : [])]);
  const { cursorFound, filteredCount, evidenceSummary, originIssueSummary: issues } = rows[0];
  if (!cursorFound) fail(400, 'Use um cursor de lote da filial consultada.', 'INVALID_MASTER_IMPORT_BATCH_CURSOR');
  const batches = rows[0].id ? rows.slice(0, size).map(({ cursorFound, filteredCount, evidenceSummary, originIssueSummary, ...batch }) => batch) : [];
  const truncated = rows.length > size;
  const filters = { status: status ?? null, searchApplied: Boolean(term),
    ...Object.fromEntries(Object.entries({ composition, importedFrom, importedTo, reviewedFrom, reviewedTo, evidenceCoverage, evidenceStatus, cursor: cursor?.toLowerCase(),
      originIssue, originIssueSummary, asOf, minPendingHours: pendingHours,
      limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  return { filters, batches, truncated, ...(includeCoverage ? { evidenceSummary } : {}),
    ...(includeIssues ? { originIssueSummary: issues } : {}),
    ...(paged ? { filteredCount, nextCursor: truncated ? batches.at(-1).id : null } : {}) };
}

export async function listMasterImportBatches(db, actor, selection) {
  const { filters, ...report } = await readMasterImportRegistry(db, actor, selection, columns);
  return report;
}

export async function exportMasterImportRegistry(db, actor, selection) {
  return { schemaVersion: 1, ...await readMasterImportRegistry(db, actor, selection, registryColumns) };
}

async function auditBatchLines(db, companyId, batch, cutoffDate = null, includeDiagnostics = false) {
  const { rows } = await db.query(`SELECT line.data AS row, source.id::text AS "auditEventId", source.occurred_at AS "occurredAt"
    ${includeDiagnostics ? `, ${originIssueCase} AS "originIssue"` : ''}
    FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS line(data, position)
    ${originAuditJoin('$1', '$3')}
      AND ($4::date IS NULL OR source.occurred_at < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ${includeDiagnostics ? `LEFT JOIN erp_master_change candidate ON source.id IS NULL AND ${originIdentity('candidate', '$1')}
      AND ($4::date IS NULL OR candidate.occurred_at < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))` : ''}
    ORDER BY line.position`, [companyId, JSON.stringify(batch.rows), batch.createdBy, cutoffDate]);
  const matches = new Set(rows.filter(row => row.auditEventId !== null).map(row => row.auditEventId));
  const originIssueCounts = includeDiagnostics ? Object.fromEntries(originIssues.map(issue => [issue, 0])) : null;
  if (originIssueCounts) {
    for (const { originIssue } of rows) if (originIssue) originIssueCounts[originIssue]++;
  }
  return { matched: matches.size, total: batch.total, complete: matches.size === batch.total,
    lines: rows.map(({ row, ...evidence }) => ({ ...row, ...evidence })),
    ...(includeDiagnostics ? { originIssueCounts } : {}) };
}

export async function getMasterImportBatch(db, actor, id, { includeAudit = false, originDiagnostics } = {}) {
  const keys = scope(actor);
  if (originDiagnostics !== undefined && originDiagnostics !== '1') {
    fail(400, 'Use originDiagnostics=1 para conferir as causas da ausência de trilha.', 'INVALID_MASTER_IMPORT_ORIGIN_DIAGNOSTICS');
  }
  const batch = await readBatch(db, keys, id);
  return includeAudit || originDiagnostics === '1'
    ? { ...batch, audit: await auditBatchLines(db, keys[0], batch, null, originDiagnostics === '1') } : batch;
}

export async function exportMasterImportBatch(db, actor, id, options) {
  const batch = await getMasterImportBatch(db, actor, id, options);
  return { schemaVersion: 1, batch };
}

async function compareBatchLines(db, companyId, batch) {
  const { rows } = await db.query(`SELECT line.data AS row, coalesce(partner.version, product.version) AS "currentVersion",
    coalesce(partner.active, product.active) AS active
    FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS line(data, position)
    LEFT JOIN erp_partner partner ON partner.company_id = $1 AND partner.id = CASE
      WHEN line.data->>'collection' = 'partners' AND line.data->>'entityId' ~* $3
      THEN (line.data->>'entityId')::uuid END
    LEFT JOIN erp_product product ON product.company_id = $1 AND line.data->>'collection' = 'products'
      AND product.sku = line.data->>'entityId'
    ORDER BY line.position`, [companyId, JSON.stringify(batch.rows), uuid.source]);
  const counts = { unchanged: 0, revised: 0, missing: 0 };
  const lines = rows.map(({ row, currentVersion, active }) => {
    const outcome = currentVersion === null ? 'missing' : currentVersion === row.recordVersion ? 'unchanged' : 'revised';
    counts[outcome]++;
    return { collection: row.collection, row: row.row, entityId: row.entityId, recordVersion: row.recordVersion,
      currentVersion, active, status: outcome.toUpperCase() };
  });
  return { counts, lines };
}

export async function compareMasterImportBatch(db, actor, id, { status, collection, active, limit, cursor } = {}) {
  const keys = scope(actor);
  if (status !== undefined && !['UNCHANGED', 'REVISED', 'MISSING'].includes(status)) {
    fail(400, 'Informe uma situação válida para a comparação cadastral.', 'INVALID_MASTER_IMPORT_COMPARISON_STATUS');
  }
  if (collection !== undefined && !importCollections.includes(collection)) {
    fail(400, 'Informe uma coleção válida para a comparação cadastral.', 'INVALID_MASTER_IMPORT_COMPARISON_COLLECTION');
  }
  const activity = active === 'true' ? true : active === 'false' ? false : active;
  if (activity !== undefined && typeof activity !== 'boolean') {
    fail(400, 'Informe uma situação de atividade válida.', 'INVALID_MASTER_IMPORT_COMPARISON_ACTIVITY');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 linhas.', 'INVALID_MASTER_IMPORT_COMPARISON_LIMIT');
  }
  const anchor = typeof cursor === 'string' && /^[1-9]\d*$/.test(cursor) ? Number(cursor) : cursor;
  if (anchor !== undefined && (!Number.isSafeInteger(anchor) || anchor < 1)) {
    fail(400, 'Informe uma posição válida no lote para avançar.', 'INVALID_MASTER_IMPORT_COMPARISON_CURSOR');
  }
  const batch = await readBatch(db, keys, id);
  if (anchor > batch.rows.length) fail(400, 'Informe uma posição válida no lote para avançar.', 'INVALID_MASTER_IMPORT_COMPARISON_CURSOR');
  const report = { schemaVersion: 1, batchId: batch.id, batchStatus: batch.status, ...await compareBatchLines(db, keys[0], batch) };
  if (status === undefined && collection === undefined && activity === undefined && limit === undefined && anchor === undefined) return report;
  const matching = report.lines.map((line, index) => ({ line, position: index + 1 }))
    .filter(({ line }) => (status === undefined || line.status === status) && (collection === undefined || line.collection === collection)
      && (activity === undefined || line.active === activity));
  const remaining = anchor === undefined ? matching : matching.filter(line => line.position > anchor);
  const page = remaining.slice(0, size);
  const filters = { status: status ?? null, collection: collection ?? null, active: activity ?? null, limit: size,
    ...(anchor === undefined ? {} : { cursor: anchor }) };
  return { ...report, filters, lines: page.map(({ line }) => line), filteredCount: String(matching.length),
    nextCursor: remaining.length > size ? page.at(-1).position : null };
}

async function readBatchLinesAtCutoff(db, companyId, batch, cutoffDate) {
  const { rows } = await db.query(`SELECT line.data AS row, historical.id::text AS "cutoffEventId",
    historical.version AS "cutoffVersion", (historical.after_snapshot->'active') = 'true'::jsonb AS active
    FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS line(data, position)
    LEFT JOIN LATERAL (
      SELECT event.id, event.version, event.after_snapshot FROM erp_master_change event
      WHERE event.company_id = $1 AND event.entity_id = line.data->>'entityId'
        AND event.entity = CASE line.data->>'collection' WHEN 'partners' THEN 'partner' WHEN 'products' THEN 'product' END
        AND event.occurred_at < (($3::date + 1)::timestamp AT TIME ZONE 'UTC')
      ORDER BY event.version DESC LIMIT 1
    ) historical ON TRUE ORDER BY line.position`, [companyId, JSON.stringify(batch.rows), cutoffDate]);
  return rows.map(({ row, ...evidence }) => ({ ...row, ...evidence }));
}

async function readCutoverChangedFields(db, companyId, lines, cutoffDate) {
  const versions = lines.map(line => ({ origin: line.auditEventId, version: cutoffDate ? line.cutoffVersion : line.currentVersion }));
  const { rows } = await db.query(`SELECT CASE WHEN evaluated.id IS NULL THEN NULL ELSE ARRAY(
      SELECT field FROM unnest($3::text[]) AS fields(field)
      WHERE (origin.after_snapshot -> field) IS DISTINCT FROM (evaluated.after_snapshot -> field)
      ORDER BY field
    ) END AS "changedFields"
    FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS selection(data, position)
    LEFT JOIN erp_master_change origin ON origin.company_id = $1 AND origin.id = (selection.data->>'origin')::bigint
    LEFT JOIN erp_master_change evaluated ON evaluated.company_id = origin.company_id AND evaluated.entity = origin.entity
      AND evaluated.entity_id = origin.entity_id AND evaluated.version = (selection.data->>'version')::int
    ORDER BY selection.position`, [companyId, JSON.stringify(versions), comparableFields]);
  return lines.map((line, index) => ({ ...line, changedFields: rows[index].changedFields }));
}

function summarizeChangedFields(lines) {
  const byField = Object.fromEntries(comparableFields.map(field => [field, 0]));
  let unavailable = 0;
  let unchanged = 0;
  for (const { changedFields } of lines) {
    if (!changedFields) unavailable++;
    else if (!changedFields.length) unchanged++;
    else for (const field of changedFields) byField[field]++;
  }
  return { changed: lines.length - unavailable - unchanged, unchanged, unavailable, byField };
}

export function readMasterImportCutover(db, actor, id, selection = {}) {
  return readCutoverReport(db, actor, id, selection);
}

async function readCutoverReport(db, actor, id, {
  issue, collection, entityId, cutoffDate, detail, changedField, fieldSummary, limit, cursor,
}, expectedCounts) {
  const keys = scope(actor);
  if (issue !== undefined && !cutoverIssues.includes(issue)) {
    fail(400, 'Informe uma ocorrência válida da conferência de corte.', 'INVALID_MASTER_IMPORT_CUTOVER_ISSUE');
  }
  if (collection !== undefined && !['partners', 'products'].includes(collection)) {
    fail(400, 'Informe uma coleção válida da conferência de corte.', 'INVALID_MASTER_IMPORT_CUTOVER_COLLECTION');
  }
  const identifier = typeof entityId === 'string' ? entityId.trim() : '';
  if (entityId !== undefined && (collection === 'partners' ? !uuid.test(identifier) : !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(identifier))) {
    fail(400, 'Informe o SKU completo ou um UUID válido do parceiro.', 'INVALID_MASTER_IMPORT_CUTOVER_ENTITY_ID');
  }
  if (cutoffDate !== undefined && !isBusinessDate(cutoffDate)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_MASTER_IMPORT_CUTOFF_DATE');
  }
  if (detail !== undefined && detail !== '1') {
    fail(400, 'Use detail=1 para incluir os campos alterados.', 'INVALID_MASTER_IMPORT_CUTOVER_DETAIL');
  }
  if (changedField !== undefined && !comparableFields.includes(changedField)) {
    fail(400, 'Informe um campo válido para a conferência das alterações.', 'INVALID_MASTER_IMPORT_CUTOVER_CHANGED_FIELD');
  }
  if (fieldSummary !== undefined && fieldSummary !== '1') {
    fail(400, 'Use fieldSummary=1 para resumir as alterações por campo.', 'INVALID_MASTER_IMPORT_CUTOVER_FIELD_SUMMARY');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 ocorrências.', 'INVALID_MASTER_IMPORT_CUTOFF_LIMIT');
  }
  const anchor = typeof cursor === 'string' && /^[1-9]\d*$/.test(cursor) ? Number(cursor) : cursor;
  if (anchor !== undefined && (!Number.isSafeInteger(anchor) || anchor < 1)) {
    fail(400, 'Informe uma posição válida no lote para avançar.', 'INVALID_MASTER_IMPORT_CUTOFF_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const batch = await readBatch(db, keys, id);
  if (cutoffDate && batch.createdAt.toISOString().slice(0, 10) > cutoffDate) {
    fail(409, 'O lote foi importado depois da data de corte selecionada.', 'MASTER_IMPORT_BATCH_AFTER_CUTOFF');
  }
  if (anchor > batch.rows.length) fail(400, 'Informe uma posição válida no lote para avançar.', 'INVALID_MASTER_IMPORT_CUTOFF_CURSOR');
  const audit = await auditBatchLines(db, keys[0], batch, cutoffDate);
  const evidenceLines = cutoffDate ? await readBatchLinesAtCutoff(db, keys[0], batch, cutoffDate)
    : (await compareBatchLines(db, keys[0], batch)).lines;
  const byIssue = Object.fromEntries(cutoverIssues.map(code => [code, 0]));
  const collectionCounts = expectedCounts && Object.fromEntries(Object.entries(expectedCounts).map(([name, expected]) =>
    [name, { collection: name, expected, imported: 0, affected: 0, byIssue: { ...byIssue } }]));
  const affected = [];
  for (const [index, line] of evidenceLines.entries()) {
    const { auditEventId } = audit.lines[index];
    const version = cutoffDate ? line.cutoffVersion : line.currentVersion;
    const issues = [];
    if (auditEventId === null) issues.push('AUDIT_MISSING');
    if (version === null) issues.push('RECORD_MISSING');
    if (line.active === false) issues.push('RECORD_INACTIVE');
    if (version !== null && version !== line.recordVersion) issues.push('RECORD_REVISED');
    if (collectionCounts) {
      const counts = collectionCounts[line.collection];
      counts.imported++;
      if (issues.length) counts.affected++;
      for (const code of issues) counts.byIssue[code]++;
    }
    if (!issues.length) continue;
    for (const code of issues) byIssue[code]++;
    affected.push({ position: index + 1, collection: line.collection, row: line.row, entityId: line.entityId, recordVersion: line.recordVersion,
      ...(cutoffDate ? { cutoffVersion: version, cutoffEventId: line.cutoffEventId } : { currentVersion: version }), auditEventId, issues });
  }
  const batchStatus = cutoffDate && batch.reviewedAt?.toISOString().slice(0, 10) > cutoffDate ? 'PENDING' : batch.status;
  if (collectionCounts) {
    const collections = Object.values(collectionCounts).map(counts => {
      const delta = counts.imported - counts.expected;
      return { ...counts, delta, countStatus: delta === 0 ? 'MATCHES' : delta < 0 ? 'SHORTFALL' : 'EXCESS' };
    });
    const report = { schemaVersion: 1, batchId: batch.id, cutoffDate, batchStatus, collections,
      checks: {
        countsMatch: collections.every(counts => counts.delta === 0),
        originEvidenceComplete: audit.matched === batch.total,
        recordsWithoutOccurrences: affected.length === 0,
        independentReviewApproved: batchStatus === 'APPROVED',
      },
    };
    return { report, batchRows: batch.rows, auditLines: audit.lines };
  }
  const selected = affected.filter(line => (!issue || line.issues.includes(issue)) && (!collection || line.collection === collection)
    && (!identifier || line.entityId === (line.collection === 'partners' ? identifier.toLowerCase() : identifier.toUpperCase())));
  const summarize = fieldSummary === '1' || changedField !== undefined;
  const detailed = summarize && selected.length ? await readCutoverChangedFields(db, keys[0], selected, cutoffDate) : selected;
  const matching = changedField === undefined ? detailed : detailed.filter(line => line.changedFields?.includes(changedField));
  const remaining = anchor === undefined ? matching : matching.filter(line => line.position > anchor);
  const page = paged ? remaining.slice(0, size) : remaining;
  const lines = page.map(({ position, ...line }) => line);
  return { schemaVersion: 1, batchId: batch.id, batchStatus,
    filters: { issue: issue ?? null, collection: collection ?? null, ...(identifier ? { entityId: identifier } : {}),
      ...(cutoffDate ? { cutoffDate } : {}), ...(detail ? { detail } : {}),
      ...(changedField === undefined ? {} : { changedField }), ...(fieldSummary === undefined ? {} : { fieldSummary }),
      ...(limit === undefined ? {} : { limit: size }), ...(anchor === undefined ? {} : { cursor: anchor }) },
    summary: { total: batch.total, distinctAuditMatches: audit.matched, affected: affected.length, byIssue },
    ...(summarize ? { fieldSummary: summarizeChangedFields(detailed) } : {}),
    lines: detail && !summarize && lines.length ? await readCutoverChangedFields(db, keys[0], lines, cutoffDate) : lines,
    ...(paged ? { filteredCount: String(matching.length), nextCursor: remaining.length > size ? page.at(-1).position : null } : {}) };
}

function sourceCountSelection({ cutoffDate, expectedPartners, expectedProducts }) {
  const parseCount = value => typeof value === 'string' && /^(0|[1-9]\d{0,15})$/.test(value) ? Number(value) : value;
  const counts = { partners: parseCount(expectedPartners), products: parseCount(expectedProducts) };
  if (!isBusinessDate(cutoffDate) || Object.values(counts).some(count => !Number.isSafeInteger(count) || count < 0)) {
    fail(400, 'Informe a data de corte em UTC e as duas quantidades inteiras de origem, incluindo zero quando aplicável.',
      'INVALID_MASTER_IMPORT_SOURCE_COUNTS');
  }
  return { cutoffDate, counts };
}

export async function readMasterImportSourceCount(db, actor, id, selection = {}) {
  scope(actor);
  const { cutoffDate, counts } = sourceCountSelection(selection);
  const { report } = await readCutoverReport(db, actor, id, { cutoffDate }, counts);
  return report;
}

function sourceBatchIds(batchIds, minimum) {
  const ids = typeof batchIds === 'string' && batchIds.length <= 380
    ? batchIds.split(',').map(id => id.trim().toLowerCase()) : [];
  if (ids.length < minimum || ids.length > 10 || ids.some(id => id.length !== 36 || !uuid.test(id)) || new Set(ids).size !== ids.length) {
    fail(400, `Informe de ${minimum} a 10 identificadores de lotes distintos, separados por vírgula.`, 'INVALID_MASTER_IMPORT_SOURCE_BATCH_IDS');
  }
  return ids;
}

export async function readMasterImportGroupSourceCount(db, actor, selection = {}) {
  scope(actor);
  const { cutoffDate, counts } = sourceCountSelection(selection);
  const ids = sourceBatchIds(selection.batchIds, 2);
  const batchReports = [];
  const distinctIds = Object.fromEntries(importCollections.map(collection => [collection, new Set()]));
  for (const id of ids) {
    const { report, batchRows } = await readCutoverReport(db, actor, id, { cutoffDate }, counts);
    const { batchId, batchStatus, collections, checks } = report;
    for (const row of batchRows) distinctIds[row.collection].add(row.entityId);
    batchReports.push({ batchId, batchStatus, collections: collections.map(({ collection, imported, affected, byIssue }) =>
      ({ collection, imported, affected, byIssue })), originEvidenceComplete: checks.originEvidenceComplete });
  }
  const collections = importCollections.map(collection => {
    const rows = batchReports.flatMap(batch => batch.collections.filter(row => row.collection === collection));
    const importedRows = rows.reduce((total, row) => total + row.imported, 0);
    const uniqueRecords = distinctIds[collection].size;
    const expected = counts[collection];
    const delta = uniqueRecords - expected;
    const byIssue = Object.fromEntries(cutoverIssues.map(code => [code, rows.reduce((total, row) => total + row.byIssue[code], 0)]));
    return { collection, expected, importedRows, uniqueRecords, repeatedRows: importedRows - uniqueRecords, delta,
      countStatus: delta === 0 ? 'MATCHES' : delta < 0 ? 'SHORTFALL' : 'EXCESS',
      affectedRows: rows.reduce((total, row) => total + row.affected, 0), byIssue };
  });
  return { schemaVersion: 1, cutoffDate, collections, batches: batchReports, checks: {
    countsMatch: collections.every(row => row.delta === 0),
    noRepeatedRecords: collections.every(row => row.repeatedRows === 0),
    originEvidenceComplete: batchReports.every(batch => batch.originEvidenceComplete),
    recordsWithoutOccurrences: collections.every(row => row.affectedRows === 0),
    independentReviewApproved: batchReports.every(batch => batch.batchStatus === 'APPROVED'),
  } };
}

function sourceManifestKeys(partners, products) {
  const invalid = () => fail(400, 'Informe até 1.000 identificadores distintos com SKU, CNPJ ou NIF válido.', 'INVALID_MASTER_IMPORT_MANIFEST');
  if (!Array.isArray(partners) || !Array.isArray(products) || partners.length + products.length > 1000) invalid();
  const keys = {
    partners: partners.map(partner => {
      if (!partner || typeof partner !== 'object' || Array.isArray(partner)
        || Object.keys(partner).some(key => key !== 'taxCountry' && key !== 'taxId')) invalid();
      const { taxCountry = 'BR', taxId } = partner;
      if (taxCountry === 'BR' && isValidBrazilianCnpj(taxId)) return `BR:${normalizeBrazilianCnpj(taxId)}`;
      if (taxCountry === 'PT' && isValidPortugueseNif(taxId)) return `PT:${normalizePortugueseNif(taxId)}`;
      return invalid();
    }),
    products: products.map(value => {
      const sku = typeof value === 'string' ? value.trim().toUpperCase() : '';
      if (!/^[A-Z0-9][A-Z0-9._/-]{0,79}$/.test(sku)) invalid();
      return sku;
    }),
  };
  if (Object.values(keys).some(items => new Set(items).size !== items.length)) invalid();
  return keys;
}

export async function readMasterImportSourceManifest(db, actor, { cutoffDate, batchIds, partners, products } = {}) {
  const [companyId, branchId] = scope(actor);
  if (!isBusinessDate(cutoffDate)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_MASTER_IMPORT_CUTOFF_DATE');
  }
  const ids = sourceBatchIds(batchIds, 1);
  const expected = sourceManifestKeys(partners, products);
  const counts = { partners: expected.partners.length, products: expected.products.length };
  const batches = [];
  const lines = [];
  for (const id of ids) {
    const { report, auditLines } = await readCutoverReport(db, actor, id, { cutoffDate }, counts);
    const { batchId, batchStatus, checks: { originEvidenceComplete, recordsWithoutOccurrences, independentReviewApproved } } = report;
    batches.push({ batchId, batchStatus, originEvidenceComplete, recordsWithoutOccurrences, independentReviewApproved });
    lines.push(...auditLines.map(line => ({ ...line, batchId })));
  }
  const partnerEvents = lines.filter(line => line.collection === 'partners' && line.auditEventId !== null)
    .map(line => line.auditEventId);
  const { rows } = partnerEvents.length ? await db.query(`SELECT id::text,
      after_snapshot->>'taxCountry' AS country, after_snapshot->>'taxId' AS "taxId"
    FROM erp_master_change WHERE company_id = $1 AND id = ANY($2::bigint[])`, [companyId, partnerEvents]) : { rows: [] };
  const partnerKeys = new Map(rows.filter(({ country, taxId }) => country && taxId)
    .map(({ id, country, taxId }) => [id, `${country}:${taxId}`]));
  const collections = importCollections.map(collection => {
    const expectedSet = new Set(expected[collection]);
    const imported = new Set();
    const unexpectedImportRows = [];
    const unknownImportRows = [];
    const repeatedImportRows = [];
    for (const line of lines.filter(line => line.collection === collection)) {
      const key = collection === 'products' ? line.entityId : partnerKeys.get(line.auditEventId);
      const position = { batchId: line.batchId, row: line.row };
      if (key === undefined) {
        unknownImportRows.push(position);
        continue;
      }
      if (imported.has(key)) repeatedImportRows.push(position);
      imported.add(key);
      if (!expectedSet.has(key)) unexpectedImportRows.push(position);
    }
    const unmatchedSourceRows = expected[collection].flatMap((key, index) => imported.has(key) ? [] : [index + 1]);
    const status = unknownImportRows.length ? 'INCONCLUSIVE'
      : unmatchedSourceRows.length || unexpectedImportRows.length || repeatedImportRows.length ? 'DIVERGENT' : 'MATCHES';
    return { collection, status, expected: expectedSet.size, matched: expectedSet.size - unmatchedSourceRows.length,
      unmatchedSourceRows, unexpectedImportRows, unknownImportRows, repeatedImportRows };
  });
  return { schemaVersion: 1, companyId, branchId, cutoffDate, collections, batches, checks: {
    manifestMatches: collections.every(row => row.status === 'MATCHES'),
    originEvidenceComplete: batches.every(batch => batch.originEvidenceComplete),
    recordsWithoutOccurrences: batches.every(batch => batch.recordsWithoutOccurrences),
    independentReviewApproved: batches.every(batch => batch.independentReviewApproved),
  } };
}

const manifestEvidenceColumns = `evidence.id, evidence.source_reference AS "sourceReference", evidence.created_by AS "createdBy",
  evidence.created_at AS "createdAt", evidence.report->>'cutoffDate' AS "cutoffDate", review.decision, review.reason AS "reviewReason",
  review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt"`;
const manifestEvidenceScope = `WHERE evidence.company_id = $1 AND evidence.branch_id = $2
  AND (boundary.ends_at IS NULL OR evidence.created_at < boundary.ends_at)`;
const manifestEvidenceSource = `FROM erp_master_import_manifest_evidence evidence CROSS JOIN boundary
  LEFT JOIN erp_master_import_manifest_review review ON review.evidence_id = evidence.id
    AND (boundary.ends_at IS NULL OR review.reviewed_at < boundary.ends_at)`;
const manifestPageSize = 50;
const manifestReadinessChecks = new Set([
  'manifestMatches', 'originEvidenceComplete', 'recordsWithoutOccurrences', 'independentReviewApproved',
]);
const manifestResult = `CASE
  WHEN evidence.report->'collections' @> '[{"status":"INCONCLUSIVE"}]'::jsonb THEN 'INCONCLUSIVE'
  WHEN evidence.report->'collections' @> '[{"status":"DIVERGENT"}]'::jsonb THEN 'DIVERGENT'
  WHEN evidence.report->'checks'->>'manifestMatches' = 'true' THEN 'MATCHES'
  ELSE 'INCONCLUSIVE' END`;

function validateManifestRegistryCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de referência válida em UTC.', 'INVALID_MASTER_IMPORT_MANIFEST_AS_OF');
  }
}

export async function listMasterImportManifestEvidence(db, actor, {
  asOf, cutoffFrom, cutoffTo, createdFrom, createdTo, reviewedFrom, reviewedTo, status, result, failedCheck, cursor,
} = {}) {
  const keys = scope(actor);
  validateManifestRegistryCutoff(asOf);
  if ((cutoffFrom !== undefined && !isBusinessDate(cutoffFrom)) || (cutoffTo !== undefined && !isBusinessDate(cutoffTo))
    || (cutoffFrom && cutoffTo && cutoffFrom > cutoffTo)) {
    fail(400, 'Informe um intervalo válido para o corte original do manifesto em UTC.', 'INVALID_MASTER_IMPORT_MANIFEST_CUTOFF_WINDOW');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido para a data do parecer em UTC.', 'INVALID_MASTER_IMPORT_MANIFEST_REVIEW_WINDOW');
  }
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom)) || (createdTo !== undefined && !isBusinessDate(createdTo))
    || (createdFrom && createdTo && createdFrom > createdTo)) {
    fail(400, 'Informe um intervalo válido para a data de registro em UTC.', 'INVALID_MASTER_IMPORT_MANIFEST_CREATED_WINDOW');
  }
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação de parecer válida.', 'INVALID_MASTER_IMPORT_MANIFEST_STATUS');
  }
  if (result !== undefined && !['ALL', 'MATCHES', 'DIVERGENT', 'INCONCLUSIVE'].includes(result)) {
    fail(400, 'Informe um resultado válido da comparação do manifesto.', 'INVALID_MASTER_IMPORT_MANIFEST_RESULT');
  }
  if (failedCheck !== undefined && !manifestReadinessChecks.has(failedCheck)) {
    fail(400, 'Selecione uma verificação de prontidão válida.', 'INVALID_MASTER_IMPORT_MANIFEST_CHECK');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as evidências de manifesto.', 'INVALID_MASTER_IMPORT_MANIFEST_CURSOR');
  }
  const summarized = [asOf, cutoffFrom, cutoffTo, reviewedFrom, reviewedTo, status, result, failedCheck, createdFrom, createdTo]
    .some(value => value !== undefined);
  const dateWindows = `AND ($10::text IS NULL OR evidence.report->>'cutoffDate' >= $10)
        AND ($11::text IS NULL OR evidence.report->>'cutoffDate' <= $11)
        AND ($12::date IS NULL OR review.reviewed_at >= ($12::date::timestamp AT TIME ZONE 'UTC'))
        AND ($13::date IS NULL OR review.reviewed_at < (($13::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($14::date IS NULL OR evidence.created_at >= ($14::date::timestamp AT TIME ZONE 'UTC'))
        AND ($15::date IS NULL OR evidence.created_at < (($15::date + 1)::timestamp AT TIME ZONE 'UTC'))`;
  const { rows } = await db.query(`WITH boundary AS (
      SELECT (($3::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), anchor AS (
      SELECT evidence.created_at, evidence.id
      ${manifestEvidenceSource}
      ${manifestEvidenceScope} AND evidence.id = $5::uuid ${dateWindows}
    ), selected AS NOT MATERIALIZED (
      SELECT ${manifestEvidenceColumns}, CASE WHEN $8::text IS NOT NULL THEN ${manifestResult} END AS "manifestResult"
      ${manifestEvidenceSource}
      ${manifestEvidenceScope} AND ($4::text IS NULL OR ${reviewStatus} = $4)
        AND ($9::text IS NULL OR evidence.report->'checks'->$9::text = 'false'::jsonb)
        ${dateWindows}
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM selected WHERE $8::text IS NULL OR $8 = 'ALL' OR "manifestResult" = $8
    ), page AS (
      SELECT * FROM filtered
      WHERE $5::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $6
    ), metadata AS (
      SELECT $5::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor) AS "cursorFound",
        CASE WHEN $7::boolean THEN (SELECT count(*)::text FROM filtered) END AS total
    )
    SELECT page.*, metadata.* FROM metadata LEFT JOIN page ON true ORDER BY "createdAt" DESC, id DESC`,
  [...keys, asOf ?? null, status ?? null, cursor ?? null, manifestPageSize + 1, summarized, result ?? null, failedCheck ?? null,
    cutoffFrom ?? null, cutoffTo ?? null, reviewedFrom ?? null, reviewedTo ?? null, createdFrom ?? null, createdTo ?? null]);
  if (!rows[0].cursorFound) fail(404, 'Evidência de manifesto não encontrada.', 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND');
  const evidence = rows[0].id ? rows.slice(0, manifestPageSize).map(({ cursorFound, total, manifestResult, ...entry }) =>
    ({ ...entry, ...(result === undefined ? {} : { manifestResult }) })) : [];
  return { schemaVersion: 1, evidence, nextCursor: rows.length > manifestPageSize ? evidence.at(-1).id : null,
    ...(summarized ? { filters: { asOf: asOf ?? null, status: status ?? null,
      ...(cutoffFrom === undefined ? {} : { cutoffFrom }), ...(cutoffTo === undefined ? {} : { cutoffTo }),
      ...(createdFrom === undefined ? {} : { createdFrom }), ...(createdTo === undefined ? {} : { createdTo }),
      ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }),
      ...(result === undefined ? {} : { result }),
      ...(failedCheck === undefined ? {} : { failedCheck }) }, total: rows[0].total } : {}) };
}

export async function getMasterImportManifestEvidence(db, actor, id, { asOf } = {}) {
  const keys = scope(actor);
  validateManifestRegistryCutoff(asOf);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) {
    fail(404, 'Evidência de manifesto não encontrada.', 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND');
  }
  const { rows: [evidence] } = await db.query(`WITH boundary AS (
      SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    )
    SELECT ${manifestEvidenceColumns}, evidence.report ${manifestEvidenceSource}
    ${manifestEvidenceScope} AND evidence.id = $3`, [...keys, id, asOf ?? null]);
  if (!evidence) fail(404, 'Evidência de manifesto não encontrada.', 'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_FOUND');
  return asOf === undefined ? evidence : { ...evidence, asOf };
}

export async function createMasterImportManifestEvidence(client, actor, input = {}) {
  const keys = scope(actor, ['master_data']);
  const sourceReference = reference(input.sourceReference, 'a referência da extração', 160);
  const report = await readMasterImportSourceManifest(client, actor, input);
  const id = randomUUID();
  await client.query(`INSERT INTO erp_master_import_manifest_evidence (id, company_id, branch_id, source_reference, report, created_by)
    VALUES ($1,$2,$3,$4,$5,$6)`, [id, ...keys, sourceReference, report, actor.id]);
  return getMasterImportManifestEvidence(client, actor, id);
}

export async function reviewMasterImportManifestEvidence(client, actor, id, { decision, reason } = {}) {
  scope(actor, ['controller']);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'MASTER_IMPORT_RECONCILIATION_INVALID');
  const justification = reference(reason, 'a justificativa', 400);
  const evidence = await getMasterImportManifestEvidence(client, actor, id);
  if (evidence.createdBy === actor.id) fail(403, 'A conferência exige um responsável independente.', 'MASTER_IMPORT_RECONCILIATION_SEGREGATION');
  if (evidence.decision) fail(409, 'Esta evidência já recebeu uma decisão.', 'MASTER_IMPORT_MANIFEST_EVIDENCE_REVIEWED');
  const { manifestMatches, originEvidenceComplete, recordsWithoutOccurrences, independentReviewApproved } = evidence.report.checks;
  if (decision === 'approve' && !(manifestMatches && originEvidenceComplete && recordsWithoutOccurrences && independentReviewApproved)) {
    fail(409, 'A aprovação exige manifesto correspondente, trilha completa, cadastros sem ocorrências e lotes aprovados no corte.',
      'MASTER_IMPORT_MANIFEST_EVIDENCE_NOT_READY');
  }
  const { rowCount } = await client.query(`INSERT INTO erp_master_import_manifest_review (evidence_id, decision, reason, reviewed_by)
    VALUES ($1,$2,$3,$4) ON CONFLICT (evidence_id) DO NOTHING`, [id, decision, justification, actor.id]);
  if (!rowCount) fail(409, 'Esta evidência já recebeu uma decisão.', 'MASTER_IMPORT_MANIFEST_EVIDENCE_REVIEWED');
  return getMasterImportManifestEvidence(client, actor, id);
}

export async function compareMasterImportCutovers(db, actor, id, {
  from, to, collection, movement, limit, cursor,
} = {}) {
  scope(actor);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to) {
    fail(400, 'Informe as duas datas de corte em ordem, no formato AAAA-MM-DD.', 'INVALID_MASTER_IMPORT_CUTOVER_WINDOW');
  }
  const movements = ['added', 'resolved', 'persisting'];
  if (movement !== undefined && !movements.includes(movement)) {
    fail(400, 'Informe um movimento válido para as ocorrências.', 'INVALID_MASTER_IMPORT_CUTOVER_MOVEMENT');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  const anchor = typeof cursor === 'string' && /^[1-9]\d{0,2}$/.test(cursor) ? Number(cursor) : cursor;
  if (!Number.isInteger(size) || size < 1 || size > pageSize
    || (anchor !== undefined && (!Number.isInteger(anchor) || anchor < 1 || anchor > pageSize))) {
    fail(400, 'Informe um limite ou cursor válido para a comparação de corte.', 'INVALID_MASTER_IMPORT_CUTOVER_COMPARISON_PAGE');
  }
  const first = await readMasterImportCutover(db, actor, id, { collection, cutoffDate: from });
  const last = await readMasterImportCutover(db, actor, id, { collection, cutoffDate: to });
  const key = line => `${line.collection}:${line.row}`;
  const before = new Map(first.lines.map(line => [key(line), line]));
  const after = new Map(last.lines.map(line => [key(line), line]));
  const lines = Array.from(new Set([...before.keys(), ...after.keys()]), identifier => {
    const earlier = before.get(identifier);
    const later = after.get(identifier);
    const { collection: type, row, entityId } = later ?? earlier;
    const earlierIssues = earlier?.issues ?? [];
    const laterIssues = later?.issues ?? [];
    return { collection: type, row, entityId, added: laterIssues.filter(issue => !earlierIssues.includes(issue)),
      resolved: earlierIssues.filter(issue => !laterIssues.includes(issue)),
      persisting: earlierIssues.filter(issue => laterIssues.includes(issue)) };
  }).sort((left, right) => left.collection.localeCompare(right.collection) || left.row - right.row);
  if (anchor !== undefined && anchor > lines.length) {
    fail(400, 'Use um cursor do recorte da comparação de corte.', 'INVALID_MASTER_IMPORT_CUTOVER_COMPARISON_PAGE');
  }
  const counts = Object.fromEntries(movements.map(type => [type, lines.filter(line => line[type].length).length]));
  const matching = lines.map((line, index) => ({ line, position: index + 1 }))
    .filter(({ line }) => movement === undefined || line[movement].length);
  const remaining = matching.filter(({ position }) => position > (anchor ?? 0));
  const page = remaining.slice(0, size);
  return { schemaVersion: 1, batchId: first.batchId,
    filters: { from, to, collection: collection ?? null, movement: movement ?? null, limit: size, cursor: anchor ?? null },
    review: { from: first.batchStatus, to: last.batchStatus }, counts, filteredCount: String(matching.length),
    lines: page.map(({ line }) => line), nextCursor: remaining.length > size ? page.at(-1).position : null };
}

export async function compareMasterImportQuality(db, actor, id, { otherBatchId, cutoffDate } = {}) {
  scope(actor);
  if (typeof id !== 'string' || !uuid.test(id) || typeof otherBatchId !== 'string' || !uuid.test(otherBatchId)
      || otherBatchId.toLowerCase() === id.toLowerCase()
      || !isBusinessDate(cutoffDate)) {
    fail(400, 'Informe dois lotes distintos e uma data de corte válida no formato AAAA-MM-DD.',
      'INVALID_MASTER_IMPORT_QUALITY_COMPARISON');
  }
  const baseline = await readMasterImportCutover(db, actor, id, { cutoffDate, limit: 1 });
  const compared = await readMasterImportCutover(db, actor, otherBatchId, { cutoffDate, limit: 1 });
  function indicators(report) {
    const { total, distinctAuditMatches, affected, byIssue } = report.summary;
    return { AUDIT_MATCHED: distinctAuditMatches, AFFECTED: affected, ...byIssue };
  }
  const first = indicators(baseline);
  const second = indicators(compared);
  const basisPoints = (count, total) => total ? Math.round(count * 10000 / total) : null;
  const metrics = Object.entries(first).map(([code, baselineCount]) => {
    const comparedCount = second[code];
    const baselineBasisPoints = basisPoints(baselineCount, baseline.summary.total);
    const comparedBasisPoints = basisPoints(comparedCount, compared.summary.total);
    return { code, baselineCount, comparedCount, countDelta: comparedCount - baselineCount,
      baselineBasisPoints, comparedBasisPoints,
      basisPointDelta: baselineBasisPoints === null || comparedBasisPoints === null ? null : comparedBasisPoints - baselineBasisPoints };
  });
  const describe = report => ({ batchId: report.batchId, status: report.batchStatus, records: report.summary.total });
  return { schemaVersion: 1, cutoffDate, baseline: describe(baseline), compared: describe(compared), metrics };
}

export async function reviewMasterImportBatch(client, actor, id, { decision, reason, evidenceReference } = {}) {
  const keys = scope(actor, ['controller']);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'MASTER_IMPORT_RECONCILIATION_INVALID');
  const justification = reference(reason, 'a justificativa', 400);
  const evidence = reference(evidenceReference, 'a referência da conferência', 160);
  const batch = await readBatch(client, keys, id, true);
  if (batch.createdBy === actor.id) fail(403, 'A conferência exige um responsável independente.', 'MASTER_IMPORT_RECONCILIATION_SEGREGATION');
  if (batch.status !== 'PENDING') fail(409, 'Este lote já recebeu uma decisão.', 'MASTER_IMPORT_RECONCILIATION_REVIEWED');
  if (decision === 'approve') {
    const audit = await auditBatchLines(client, keys[0], batch);
    if (!audit.complete) fail(409, 'A trilha cadastral não confere com todas as linhas importadas.', 'MASTER_IMPORT_AUDIT_MISMATCH');
  }
  const { rowCount } = await client.query(`INSERT INTO erp_master_import_review (batch_id, decision, reason, evidence_reference, reviewed_by)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (batch_id) DO NOTHING`, [id, decision, justification, evidence, actor.id]);
  if (!rowCount) fail(409, 'Este lote já recebeu uma decisão.', 'MASTER_IMPORT_RECONCILIATION_REVIEWED');
  return readBatch(client, keys, id);
}
