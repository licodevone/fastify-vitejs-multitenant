import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { buildCrossBorderPreflight } from './cross-border.mjs';

const roles = ['controller', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cursorTime = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/;
const issueCodePattern = /^[A-Z][A-Z0-9_]{0,79}$/;
const registryLimit = 100;
const registryFields = `evidence.id, COALESCE(review.status, 'DRAFT') AS status,
  evidence.created_at AS "createdAt", review.reviewed_at AS "reviewedAt"`;
const evidenceDetails = `evidence.snapshot, evidence.created_by AS "createdBy", evidence.reason,
  review.reviewed_by AS "reviewedBy", review.reason AS "reviewReason"`;
const comparisonFields = {
  SOURCE: ['status', 'currency', 'totalMinor', 'createdAt', 'updatedAt'],
  PARTNER: ['id', 'name', 'country', 'version', 'versionAtLink'],
  ORIGIN: ['country', 'jurisdiction', 'timeZone'],
  DESTINATION: ['country', 'jurisdiction', 'timeZone'],
};
const evidenceSource = `FROM erp_cross_border_evidence evidence
  LEFT JOIN erp_cross_border_evidence_review review ON review.evidence_id = evidence.id`;
const evidenceScope = 'WHERE evidence.company_id = $1 AND evidence.branch_id = $2';

function scope(actor, allowed = roles) {
  if (!allowed.includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à evidência transfronteiriça.', 'CROSS_BORDER_EVIDENCE_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function recordId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) {
    fail(404, 'Evidência não encontrada nesta filial.', 'CROSS_BORDER_EVIDENCE_NOT_FOUND');
  }
  return id;
}

function readReason(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400) {
    fail(400, 'Informe justificativa de até 400 caracteres.', 'INVALID_CROSS_BORDER_EVIDENCE_REASON');
  }
  return value.trim();
}

function validateEvidenceCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de referência histórica válida em UTC.', 'INVALID_CROSS_BORDER_EVIDENCE_AS_OF');
  }
}

async function getScopedRecord(db, keys, asOf) {
  const { rows: [record] } = await db.query(
    `WITH boundary AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff)
     SELECT ${registryFields}, ${evidenceDetails}
     FROM erp_cross_border_evidence evidence CROSS JOIN boundary
     LEFT JOIN erp_cross_border_evidence_review review ON review.evidence_id = evidence.id
       AND (cutoff IS NULL OR review.reviewed_at < cutoff)
     ${evidenceScope} AND evidence.id = $3 AND (cutoff IS NULL OR evidence.created_at < cutoff)`,
    [...keys, asOf ?? null],
  );
  if (!record) fail(404, 'Evidência não encontrada nesta filial.', 'CROSS_BORDER_EVIDENCE_NOT_FOUND');
  return asOf === undefined ? record : { ...record, asOf };
}

async function readCrossBorderEvidenceRegistry(db, actor, {
  status, sourceKind, sourceId, businessFrom, businessTo, evidenceId, readiness, limit, cursor, issueCode, summarizeIssues,
  reviewedFrom, reviewedTo, partnerId, originCountry, destinationCountry, asOf, currency, summarizeAmounts,
  minCapturedMinor, maxCapturedMinor,
} = {}, includeDetails) {
  const keys = scope(actor);
  if (status !== undefined && !['DRAFT', 'APPROVED', 'RETURNED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as evidências.', 'INVALID_CROSS_BORDER_EVIDENCE_STATUS');
  }
  if ((sourceKind !== undefined && !['purchase', 'sales'].includes(sourceKind))
      || (sourceId !== undefined && (typeof sourceId !== 'string' || sourceId.length !== 36 || !uuid.test(sourceId)))) {
    fail(400, 'Informe o tipo do documento ou um UUID válido para filtrar as evidências.', 'INVALID_CROSS_BORDER_EVIDENCE_SOURCE');
  }
  if ((businessFrom !== undefined && !isBusinessDate(businessFrom)) || (businessTo !== undefined && !isBusinessDate(businessTo))
      || (businessFrom && businessTo && businessFrom > businessTo)) {
    fail(400, 'Informe um intervalo válido de datas de referência da conferência.', 'INVALID_CROSS_BORDER_EVIDENCE_DATE_RANGE');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
      || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de datas de revisão em UTC.', 'INVALID_CROSS_BORDER_EVIDENCE_REVIEW_RANGE');
  }
  validateEvidenceCutoff(asOf);
  if (evidenceId !== undefined && (typeof evidenceId !== 'string' || evidenceId.length !== 36 || !uuid.test(evidenceId))) {
    fail(400, 'Informe o UUID completo da evidência.', 'INVALID_CROSS_BORDER_EVIDENCE_ID');
  }
  if (partnerId !== undefined && (typeof partnerId !== 'string' || partnerId.length !== 36 || !uuid.test(partnerId))) {
    fail(400, 'Informe o UUID completo do parceiro.', 'INVALID_CROSS_BORDER_EVIDENCE_PARTNER');
  }
  if ([originCountry, destinationCountry].some(value => value !== undefined
    && (typeof value !== 'string' || value.length !== 2 || !/^[A-Z]{2}$/.test(value)))) {
    fail(400, 'Informe o país de origem ou destino com duas letras maiúsculas.', 'INVALID_CROSS_BORDER_EVIDENCE_COUNTRY');
  }
  if (readiness !== undefined && !['READY', 'INCOMPLETE'].includes(readiness)) {
    fail(400, 'Informe um resultado de conferência válido.', 'INVALID_CROSS_BORDER_EVIDENCE_READINESS');
  }
  if (issueCode !== undefined && (typeof issueCode !== 'string' || issueCode !== issueCode.trim() || !issueCodePattern.test(issueCode))) {
    fail(400, 'Informe um código de pendência válido.', 'INVALID_CROSS_BORDER_EVIDENCE_ISSUE');
  }
  if (summarizeIssues !== undefined && summarizeIssues !== '1') {
    fail(400, 'Use summarizeIssues=1 para consultar as contagens de pendências.', 'INVALID_CROSS_BORDER_EVIDENCE_ISSUE_SUMMARY');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda registrada com três letras maiúsculas.', 'INVALID_CROSS_BORDER_EVIDENCE_CURRENCY');
  }
  if (summarizeAmounts !== undefined && summarizeAmounts !== '1') {
    fail(400, 'Use summarizeAmounts=1 para resumir os valores capturados.', 'INVALID_CROSS_BORDER_EVIDENCE_AMOUNT_SUMMARY');
  }
  for (const bound of [minCapturedMinor, maxCapturedMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound.trim() !== bound || !/^(0|[1-9][0-9]{0,29})$/.test(bound))) {
      fail(400, 'Informe valores inteiros de até 30 dígitos em unidades monetárias mínimas.', 'INVALID_CROSS_BORDER_EVIDENCE_AMOUNT_RANGE');
    }
  }
  if (minCapturedMinor !== undefined && maxCapturedMinor !== undefined && BigInt(minCapturedMinor) > BigInt(maxCapturedMinor)) {
    fail(400, 'O valor capturado mínimo deve ser menor ou igual ao máximo.', 'INVALID_CROSS_BORDER_EVIDENCE_AMOUNT_RANGE');
  }
  const pageSize = limit === undefined ? registryLimit : Number(limit);
  if (limit !== undefined && (String(pageSize) !== limit || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > registryLimit)) {
    fail(400, 'Informe um limite de 1 a 100 evidências.', 'INVALID_CROSS_BORDER_EVIDENCE_LIMIT');
  }
  let cursorAt = null;
  let cursorId = null;
  if (cursor !== undefined) {
    const parts = typeof cursor === 'string' && cursor.length === 64 ? cursor.split('|') : [];
    if (parts.length !== 2 || !cursorTime.test(parts[0]) || !isBusinessDate(parts[0].slice(0, 10)) || !uuid.test(parts[1])) {
      fail(400, 'Informe um cursor válido para consultar as evidências.', 'INVALID_CROSS_BORDER_EVIDENCE_CURSOR');
    }
    cursorAt = parts[0];
    cursorId = parts[1].toLowerCase();
  }
  const paginated = limit !== undefined || cursor !== undefined;
  const id = sourceId?.toLowerCase();
  const selectedEvidence = evidenceId?.toLowerCase();
  const selectedPartner = partnerId?.toLowerCase();
  const ready = readiness === undefined ? null : readiness === 'READY';
  const includeIssueSummary = summarizeIssues === '1' || issueCode !== undefined;
  const includeAmountSummary = summarizeAmounts === '1' || currency !== undefined || minCapturedMinor !== undefined || maxCapturedMinor !== undefined;
  const { rows } = await db.query(
    `WITH cutoff AS (
      SELECT (($21::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), filtered AS (
     SELECT ${registryFields}, (evidence.snapshot @> '{"ready": true}') AS ready,
       CASE WHEN $23::boolean AND captured.currency ~ '^[A-Z]{3}$' THEN captured.currency END AS currency,
       valued.amount,
       CASE WHEN $15::boolean AND jsonb_typeof(evidence.snapshot->'issues') = 'array' THEN evidence.snapshot->'issues'
         ELSE '[]'::jsonb END AS captured_issues ${evidenceSource}
     AND ($21::date IS NULL OR review.reviewed_at < (SELECT ends_at FROM cutoff))
     CROSS JOIN LATERAL (SELECT evidence.snapshot #>> '{source,currency}' AS currency,
       evidence.snapshot #>> '{source,totalMinor}' AS amount) captured
     CROSS JOIN LATERAL (SELECT CASE WHEN $23::boolean AND captured.currency ~ '^[A-Z]{3}$' AND captured.amount ~ '^[1-9][0-9]{0,29}$'
       THEN captured.amount::numeric END AS amount) valued
     ${evidenceScope}
     AND ($21::date IS NULL OR evidence.created_at < (SELECT ends_at FROM cutoff))
     AND ($3::text IS NULL OR COALESCE(review.status, 'DRAFT') = $3)
     AND ($4::text IS NULL OR evidence.snapshot #>> '{source,kind}' = $4)
     AND ($5::text IS NULL OR evidence.snapshot #>> '{source,id}' = $5)
     AND ($6::text IS NULL OR (evidence.snapshot->>'businessDate') COLLATE "C" >= $6)
     AND ($7::text IS NULL OR (evidence.snapshot->>'businessDate') COLLATE "C" <= $7)
     AND ($8::uuid IS NULL OR evidence.id = $8)
     AND ($9::boolean IS NULL OR (evidence.snapshot @> '{"ready": true}') = $9)
     AND ($14::text IS NULL OR evidence.snapshot @> jsonb_build_object('issues', jsonb_build_array(jsonb_build_object('code', $14))))
     AND ($16::date IS NULL OR review.reviewed_at >= ($16::date::timestamp AT TIME ZONE 'UTC'))
     AND ($17::date IS NULL OR review.reviewed_at < (($17::date + 1)::timestamp AT TIME ZONE 'UTC'))
     AND ($18::text IS NULL OR evidence.snapshot #>> '{partner,id}' = $18)
     AND ($19::text IS NULL OR evidence.snapshot #>> '{endpoints,origin,country}' = $19)
     AND ($20::text IS NULL OR evidence.snapshot #>> '{endpoints,destination,country}' = $20)
     AND ($22::text IS NULL OR captured.currency = $22)
     AND ($24::numeric IS NULL OR valued.amount >= $24)
     AND ($25::numeric IS NULL OR valued.amount <= $25)
    ), page AS (
      SELECT id, status, "createdAt", "reviewedAt", ready FROM filtered
      WHERE ($10::timestamptz IS NULL OR ("createdAt", id) < ($10::timestamptz, $11::uuid))
      ORDER BY (NOT $13::boolean AND status = 'DRAFT') DESC, "createdAt" DESC, id DESC LIMIT $12
    ), counts AS (
      SELECT status, ready, count(*)::text AS count FROM filtered GROUP BY status, ready
    ), issues AS (
      SELECT issue.value->>'code' AS code, count(DISTINCT filtered.id)::text AS count
      FROM filtered CROSS JOIN LATERAL jsonb_array_elements(captured_issues) issue(value)
      WHERE jsonb_typeof(issue.value->'code') = 'string' GROUP BY 1
    ), amounts AS (
      SELECT currency, count(*)::text AS "captureCount", count(amount)::text AS "valuedCount",
        coalesce(sum(amount), 0)::text AS "capturedTotalMinor"
      FROM filtered WHERE $23::boolean GROUP BY currency
    )
    SELECT page.*, summary.values AS summary,
      CASE WHEN $15::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(issues) ORDER BY code), '[]') FROM issues) END AS "issueSummary",
      CASE WHEN $23::boolean THEN (SELECT coalesce(jsonb_agg(to_jsonb(amounts) ORDER BY currency NULLS LAST), '[]') FROM amounts) END AS "amountSummary",
      to_char(page."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
      ${includeDetails ? `, ${evidenceDetails}` : ''} FROM (
      SELECT coalesce(jsonb_agg(to_jsonb(counts) ORDER BY status, ready DESC), '[]') AS values FROM counts
    ) summary LEFT JOIN page ON true
    ${includeDetails ? `LEFT JOIN erp_cross_border_evidence evidence ON evidence.id = page.id
    LEFT JOIN erp_cross_border_evidence_review review ON review.evidence_id = page.id AND review.reviewed_at = page."reviewedAt"` : ''}
    ORDER BY (NOT $13::boolean AND page.status = 'DRAFT') DESC, page."createdAt" DESC, page.id DESC`,
    [...keys, status ?? null, sourceKind ?? null, id ?? null, businessFrom ?? null, businessTo ?? null,
      selectedEvidence ?? null, ready, cursorAt, cursorId, pageSize + 1, paginated, issueCode ?? null, includeIssueSummary,
      reviewedFrom ?? null, reviewedTo ?? null, selectedPartner ?? null, originCountry ?? null, destinationCountry ?? null, asOf ?? null,
      currency ?? null, includeAmountSummary, minCapturedMinor ?? null, maxCapturedMinor ?? null],
  );
  const filters = { status: status ?? null,
    ...Object.fromEntries(Object.entries({ sourceKind, sourceId: id, businessFrom, businessTo, reviewedFrom, reviewedTo, asOf,
      evidenceId: selectedEvidence, partnerId: selectedPartner, originCountry, destinationCountry, readiness, issueCode, summarizeIssues,
      currency, summarizeAmounts, minCapturedMinor, maxCapturedMinor })
      .filter(([, value]) => value !== undefined)),
    ...(paginated ? { limit: pageSize } : {}),
    ...(cursorAt ? { cursor: `${cursorAt}|${cursorId}` } : {}),
  };
  const records = rows[0].id ? rows.slice(0, pageSize).map(({ summary, issueSummary, amountSummary, ready, cursor_at, ...record }) => record) : [];
  const truncated = rows.length > pageSize;
  const last = rows[pageSize - 1];
  return { filters, report: { records, truncated, summary: rows[0].summary,
    ...(includeIssueSummary ? { issueSummary: rows[0].issueSummary } : {}),
    ...(includeAmountSummary ? { amountSummary: rows[0].amountSummary } : {}),
    ...(paginated ? { nextCursor: truncated ? `${last.cursor_at}|${last.id}` : null } : {}) } };
}

export async function listCrossBorderEvidence(db, actor, selection) {
  return (await readCrossBorderEvidenceRegistry(db, actor, selection, true)).report;
}

export async function exportCrossBorderEvidenceRegistry(db, actor, selection) {
  const { filters, report } = await readCrossBorderEvidenceRegistry(db, actor, selection, false);
  return { schemaVersion: 1, filters, ...report };
}

export async function getCrossBorderEvidence(db, actor, id, { asOf } = {}) {
  const keys = [...scope(actor), recordId(id)];
  validateEvidenceCutoff(asOf);
  return getScopedRecord(db, keys, asOf);
}

async function compareSnapshot(db, actor, keys, snapshot) {
  const { source, businessDate } = snapshot;
  const current = await buildCrossBorderPreflight(db, actor, { sourceKind: source.kind, sourceId: source.id, businessDate });
  const { rows: [comparison] } = await db.query(`SELECT snapshot = $4::jsonb AS unchanged,
    snapshot->'source' IS DISTINCT FROM ($4::jsonb)->'source' AS "sourceChanged",
    snapshot->'partner' IS DISTINCT FROM ($4::jsonb)->'partner' AS "partnerChanged",
    snapshot->'endpoints' IS DISTINCT FROM ($4::jsonb)->'endpoints' AS "endpointsChanged",
    snapshot->'issues' IS DISTINCT FROM ($4::jsonb)->'issues' AS "checksChanged"
    FROM erp_cross_border_evidence WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
  [...keys, current]);
  return { ...comparison, current, currentReady: current.ready, currentIssues: current.issues.map(issue => issue.code) };
}

function comparisonDetail(snapshot, current) {
  const values = record => ({
    SOURCE: record.source, PARTNER: record.partner,
    ORIGIN: record.endpoints?.origin, DESTINATION: record.endpoints?.destination,
  });
  const captured = values(snapshot);
  const latest = values(current);
  const scalar = value => value instanceof Date ? value.toISOString() : value ?? null;
  const changes = Object.entries(comparisonFields).flatMap(([section, fields]) => fields.flatMap(field => {
    const before = scalar(captured[section]?.[field]);
    const after = scalar(latest[section]?.[field]);
    return before === after ? [] : [{ section, field, before, after }];
  }));
  const capturedIssues = new Set(snapshot.issues.map(issue => issue.code));
  const currentIssues = new Set(current.issues.map(issue => issue.code));
  return { changes, addedIssues: [...currentIssues].filter(code => !capturedIssues.has(code)),
    removedIssues: [...capturedIssues].filter(code => !currentIssues.has(code)) };
}

const reviewBlocks = {
  CROSS_BORDER_EVIDENCE_ACCESS_DENIED: [403, 'Perfil sem acesso à evidência transfronteiriça.'],
  CROSS_BORDER_EVIDENCE_SEGREGATION: [403, 'A revisão deve ser independente.'],
  CROSS_BORDER_EVIDENCE_ALREADY_REVIEWED: [409, 'A evidência já foi revisada.'],
  CROSS_BORDER_EVIDENCE_NOT_READY: [409, 'Resolva as pendências e capture uma nova evidência.'],
  CROSS_BORDER_EVIDENCE_STALE: [409, 'Os dados da conferência mudaram. Capture uma nova evidência.'],
};

function evidenceReviewerBlocker(actor, record) {
  if (actor.role !== 'accounting_manager') return 'CROSS_BORDER_EVIDENCE_ACCESS_DENIED';
  if (actor.id === record.createdBy) return 'CROSS_BORDER_EVIDENCE_SEGREGATION';
  return record.status === 'DRAFT' ? null : 'CROSS_BORDER_EVIDENCE_ALREADY_REVIEWED';
}

function evidenceApprovalBlocker(record, comparisonStatus) {
  if (!record.snapshot.ready) return 'CROSS_BORDER_EVIDENCE_NOT_READY';
  if (comparisonStatus === 'SOURCE_UNAVAILABLE') return 'CROSS_BORDER_SOURCE_NOT_FOUND';
  return comparisonStatus === 'CHANGED' ? 'CROSS_BORDER_EVIDENCE_STALE' : null;
}

function rejectEvidenceReview(blocker) {
  if (blocker) fail(...reviewBlocks[blocker], blocker);
}

export async function compareCrossBorderEvidence(db, actor, id, { details = false, asOf, reviewActions } = {}) {
  const keys = [...scope(actor), recordId(id)];
  validateEvidenceCutoff(asOf);
  if (reviewActions !== undefined && reviewActions !== '1') {
    fail(400, 'Use reviewActions=1 para detalhar as opções de parecer.', 'INVALID_CROSS_BORDER_EVIDENCE_REVIEW_ACTIONS');
  }
  const record = await getScopedRecord(db, keys, asOf);
  const report = { schemaVersion: 1, evidenceId: record.id, reviewStatus: record.status,
    capturedReady: record.snapshot.ready, ...(asOf === undefined ? {} : { asOf, sourceBasis: 'CURRENT' }) };
  const reviewerBlocker = asOf === undefined ? evidenceReviewerBlocker(actor, record) : 'CROSS_BORDER_EVIDENCE_HISTORICAL_REVIEW';
  const actions = comparisonStatus => {
    const approvalBlocker = reviewerBlocker ?? evidenceApprovalBlocker(record, comparisonStatus);
    return { canApprove: approvalBlocker === null, ...(reviewActions === '1' ? { reviewActions: {
      approve: { allowed: approvalBlocker === null, blocker: approvalBlocker },
      return: { allowed: reviewerBlocker === null, blocker: reviewerBlocker },
    } } : {}) };
  };
  let comparison;
  try {
    comparison = await compareSnapshot(db, actor, keys, record.snapshot);
  } catch (error) {
    if (error.code !== 'CROSS_BORDER_SOURCE_NOT_FOUND') throw error;
    return { ...report, comparisonStatus: 'SOURCE_UNAVAILABLE', currentReady: null, currentIssues: [],
      changedSections: [], ...actions('SOURCE_UNAVAILABLE'), ...(details ? { detail: null } : {}) };
  }
  const { unchanged, sourceChanged, partnerChanged, endpointsChanged, checksChanged, current, currentReady, currentIssues } = comparison;
  const changedSections = [];
  if (sourceChanged) changedSections.push('SOURCE');
  if (partnerChanged) changedSections.push('PARTNER');
  if (endpointsChanged) changedSections.push('ENDPOINTS');
  if (checksChanged) changedSections.push('CHECKS');
  const comparisonStatus = unchanged ? 'MATCHED' : 'CHANGED';
  return { ...report, comparisonStatus, currentReady, currentIssues, changedSections, ...actions(comparisonStatus),
    ...(details ? { detail: comparisonDetail(record.snapshot, current) } : {}) };
}

export async function createCrossBorderEvidence(client, actor, payload) {
  const keys = [...scope(actor, ['controller']), randomUUID()];
  const { reason, ...input } = payload ?? {};
  const justification = readReason(reason);
  const snapshot = await buildCrossBorderPreflight(client, actor, input);
  await client.query(
    `INSERT INTO erp_cross_border_evidence (company_id, branch_id, id, snapshot, created_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`, [...keys, snapshot, actor.id, justification],
  );
  return getScopedRecord(client, keys);
}

export async function reviewCrossBorderEvidence(client, actor, id, payload) {
  const keys = [...scope(actor, ['accounting_manager']), recordId(id)];
  const { decision, reason } = payload ?? {};
  if (!['approve', 'return'].includes(decision) || Object.keys(payload).some(key => !['decision', 'reason'].includes(key))) {
    fail(400, 'Informe a decisão de revisão.', 'INVALID_CROSS_BORDER_EVIDENCE_DECISION');
  }
  const justification = readReason(reason);
  await client.query('SELECT id FROM erp_cross_border_evidence WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', keys);
  const record = await getScopedRecord(client, keys);
  rejectEvidenceReview(evidenceReviewerBlocker(actor, record));

  if (decision === 'approve') {
    rejectEvidenceReview(evidenceApprovalBlocker(record));
    const { unchanged } = await compareSnapshot(client, actor, keys, record.snapshot);
    rejectEvidenceReview(evidenceApprovalBlocker(record, unchanged ? 'MATCHED' : 'CHANGED'));
  }
  await client.query(
    `INSERT INTO erp_cross_border_evidence_review (evidence_id, status, reviewed_by, reason)
     VALUES ($1, $2, $3, $4)`, [id, decision === 'approve' ? 'APPROVED' : 'RETURNED', actor.id, justification],
  );
  return getScopedRecord(client, keys);
}

export async function exportCrossBorderEvidence(db, actor, id, selection) {
  const record = await getCrossBorderEvidence(db, actor, id, selection);
  if (record.status === 'DRAFT') fail(409, 'Revise a evidência antes de exportar.', 'CROSS_BORDER_EVIDENCE_NOT_REVIEWED');
  return { kind: 'INTERNAL_BR_PT_REVIEW_EVIDENCE', formatVersion: 1, record };
}
