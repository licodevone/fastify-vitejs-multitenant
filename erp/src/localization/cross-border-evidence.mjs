import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { buildCrossBorderPreflight } from './cross-border.mjs';

const roles = ['controller', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const registryFields = `evidence.id, COALESCE(review.status, 'DRAFT') AS status,
  evidence.created_at AS "createdAt", review.reviewed_at AS "reviewedAt"`;
const evidenceFields = `${registryFields}, evidence.snapshot, evidence.created_by AS "createdBy",
  evidence.reason, review.reviewed_by AS "reviewedBy", review.reason AS "reviewReason"`;
const scopedRecords = `FROM erp_cross_border_evidence evidence
  LEFT JOIN erp_cross_border_evidence_review review ON review.evidence_id = evidence.id
  WHERE evidence.company_id = $1 AND evidence.branch_id = $2`;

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

async function getScopedRecord(db, keys) {
  const { rows: [record] } = await db.query(
    `SELECT ${evidenceFields} ${scopedRecords} AND evidence.id = $3`, keys,
  );
  if (!record) fail(404, 'Evidência não encontrada nesta filial.', 'CROSS_BORDER_EVIDENCE_NOT_FOUND');
  return record;
}

async function readCrossBorderEvidenceRegistry(db, actor, { status, sourceKind, sourceId, businessFrom, businessTo } = {}, fields) {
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
  const id = sourceId?.toLowerCase();
  const { rows } = await db.query(
    `SELECT ${fields} ${scopedRecords}
     AND ($3::text IS NULL OR COALESCE(review.status, 'DRAFT') = $3)
     AND ($4::text IS NULL OR evidence.snapshot #>> '{source,kind}' = $4)
     AND ($5::text IS NULL OR evidence.snapshot #>> '{source,id}' = $5)
     AND ($6::text IS NULL OR (evidence.snapshot->>'businessDate') COLLATE "C" >= $6)
     AND ($7::text IS NULL OR (evidence.snapshot->>'businessDate') COLLATE "C" <= $7)
     ORDER BY (review.status IS NULL) DESC, evidence.created_at DESC, evidence.id DESC LIMIT 101`,
    [...keys, status ?? null, sourceKind ?? null, id ?? null, businessFrom ?? null, businessTo ?? null],
  );
  const filters = { status: status ?? null,
    ...Object.fromEntries(Object.entries({ sourceKind, sourceId: id, businessFrom, businessTo }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { records: rows.slice(0, 100), truncated: rows.length > 100 } };
}

export async function listCrossBorderEvidence(db, actor, selection) {
  return (await readCrossBorderEvidenceRegistry(db, actor, selection, evidenceFields)).report;
}

export async function exportCrossBorderEvidenceRegistry(db, actor, selection) {
  const { filters, report } = await readCrossBorderEvidenceRegistry(db, actor, selection, registryFields);
  return { schemaVersion: 1, filters, ...report };
}

export async function getCrossBorderEvidence(db, actor, id) {
  return getScopedRecord(db, [...scope(actor), recordId(id)]);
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
  return { ...comparison, currentReady: current.ready, currentIssues: current.issues.map(issue => issue.code) };
}

export async function compareCrossBorderEvidence(db, actor, id) {
  const keys = [...scope(actor), recordId(id)];
  const record = await getScopedRecord(db, keys);
  const report = { schemaVersion: 1, evidenceId: record.id, reviewStatus: record.status,
    capturedReady: record.snapshot.ready };
  let comparison;
  try {
    comparison = await compareSnapshot(db, actor, keys, record.snapshot);
  } catch (error) {
    if (error.code !== 'CROSS_BORDER_SOURCE_NOT_FOUND') throw error;
    return { ...report, comparisonStatus: 'SOURCE_UNAVAILABLE', currentReady: null, currentIssues: [],
      changedSections: [], canApprove: false };
  }
  const { unchanged, sourceChanged, partnerChanged, endpointsChanged, checksChanged, currentReady, currentIssues } = comparison;
  const changedSections = [];
  if (sourceChanged) changedSections.push('SOURCE');
  if (partnerChanged) changedSections.push('PARTNER');
  if (endpointsChanged) changedSections.push('ENDPOINTS');
  if (checksChanged) changedSections.push('CHECKS');
  return { ...report, comparisonStatus: unchanged ? 'MATCHED' : 'CHANGED', currentReady, currentIssues, changedSections,
    canApprove: unchanged && record.snapshot.ready && record.status === 'DRAFT'
      && actor.role === 'accounting_manager' && actor.id !== record.createdBy };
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
  if (record.createdBy === actor.id) fail(403, 'A revisão deve ser independente.', 'CROSS_BORDER_EVIDENCE_SEGREGATION');
  if (record.status !== 'DRAFT') fail(409, 'A evidência já foi revisada.', 'CROSS_BORDER_EVIDENCE_ALREADY_REVIEWED');

  if (decision === 'approve') {
    if (!record.snapshot.ready) fail(409, 'Resolva as pendências e capture uma nova evidência.', 'CROSS_BORDER_EVIDENCE_NOT_READY');
    const { unchanged } = await compareSnapshot(client, actor, keys, record.snapshot);
    if (!unchanged) fail(409, 'Os dados da conferência mudaram. Capture uma nova evidência.', 'CROSS_BORDER_EVIDENCE_STALE');
  }
  await client.query(
    `INSERT INTO erp_cross_border_evidence_review (evidence_id, status, reviewed_by, reason)
     VALUES ($1, $2, $3, $4)`, [id, decision === 'approve' ? 'APPROVED' : 'RETURNED', actor.id, justification],
  );
  return getScopedRecord(client, keys);
}

export async function exportCrossBorderEvidence(db, actor, id) {
  const record = await getCrossBorderEvidence(db, actor, id);
  if (record.status === 'DRAFT') fail(409, 'Revise a evidência antes de exportar.', 'CROSS_BORDER_EVIDENCE_NOT_REVIEWED');
  return { kind: 'INTERNAL_BR_PT_REVIEW_EVIDENCE', formatVersion: 1, record };
}
