import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { personas } from '../platform/organization.mjs';

const roles = ['quality_inspector', 'quality_manager', 'quality_operator', 'controller'];
const deadlines = ['OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_DEADLINE', 'CLOSED'];
const statuses = ['ASSIGNED', 'PENDING_REVIEW', 'REWORK', 'CLOSED'];
const pageSize = 100;
const historySize = 20;
const dossierHistorySize = 100;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const sources = `erp_purchase_quarantine_sample sample
  JOIN erp_purchase_quarantine_sample_review inspection ON inspection.sample_id = sample.id AND inspection.decision = 'REJECTED'
  JOIN erp_purchase_quarantine hold ON hold.id = sample.hold_id
  JOIN erp_purchase purchase ON purchase.id = hold.purchase_id AND purchase.company_id = hold.company_id AND purchase.branch_id = hold.branch_id`;
const sourceFields = `sample.id AS "sampleId", hold.id AS "holdId", hold.purchase_id AS "purchaseId", hold.sku,
  sample.revision AS "sampleRevision", sample.evidence_reference AS "sampleEvidenceReference",
  (sample.defective_count > sample.max_defective) AS "outsideLimit"`;
const history = limit => `SELECT treatment.id, treatment.revision, treatment.description, treatment.evidence_reference AS "evidenceReference",
    treatment.actor_id AS "actorId", treatment.recorded_at AS "recordedAt",
    review.decision, review.reason AS "reviewReason", review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt"
  FROM erp_supplier_corrective_treatment treatment LEFT JOIN erp_supplier_corrective_review review ON review.treatment_id = treatment.id
  WHERE treatment.action_id = action.id ORDER BY treatment.revision DESC LIMIT ${limit + 1}`;
const actionRows = limit => `SELECT action.id, ${sourceFields}, action.supplier_name AS "supplierName", action.assignee_id AS "assigneeId",
    action.reason, action.created_by AS "createdBy", action.created_at AS "createdAt",
    to_char(action.due_on, 'YYYY-MM-DD') AS "dueOn", action.due_on - erp_lot_business_date($1, $2) AS "dueOffset",
    CASE WHEN jsonb_array_length(evidence.treatments) = 0 THEN 'ASSIGNED'
         WHEN evidence.treatments->0->>'decision' IS NULL THEN 'PENDING_REVIEW'
         WHEN evidence.treatments->0->>'decision' = 'REWORK' THEN 'REWORK' ELSE 'CLOSED' END AS status,
    evidence.treatments
  FROM erp_supplier_corrective_action action
  JOIN (${sources}) ON sample.id = action.sample_id AND hold.company_id = action.company_id AND hold.branch_id = action.branch_id
  CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(to_jsonb(entry) ORDER BY entry.revision DESC), '[]') AS treatments FROM (${history(limit)}) entry
  ) evidence
  WHERE action.company_id = $1 AND action.branch_id = $2`;
const backlogRows = (predicate, limit = historySize) => `WITH actions AS (${actionRows(limit)} AND ${predicate})
  SELECT actions.*, CASE WHEN status = 'CLOSED' THEN 'CLOSED' WHEN "dueOffset" IS NULL THEN 'NO_DEADLINE'
    WHEN "dueOffset" < 0 THEN 'OVERDUE' WHEN "dueOffset" = 0 THEN 'DUE_TODAY' ELSE 'UPCOMING' END AS deadline
  FROM actions`;

function scope(actor, allowed = roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !allowed.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às ações corretivas de fornecedores.', 'SUPPLIER_CORRECTIVE_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'SUPPLIER_CORRECTIVE_INVALID_ID');
  return value;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'SUPPLIER_CORRECTIVE_INVALID_INPUT');
  }
  return value.trim();
}

function expose({ treatments, dueOffset, ...action }, limit = historySize) {
  return { ...action, daysUntilDue: action.status === 'CLOSED' ? null : dueOffset,
    treatments: treatments.slice(0, limit), historyTruncated: treatments.length > limit };
}

async function getAction(db, keys, id) {
  const { rows: [action] } = await db.query(backlogRows('action.id = $3'), [...keys, id]);
  if (!action) fail(404, 'Ação corretiva não encontrada nesta filial.', 'SUPPLIER_CORRECTIVE_NOT_FOUND');
  return expose(action);
}

async function lockAction(client, keys, id) {
  const { rowCount } = await client.query(
    'SELECT id FROM erp_supplier_corrective_action WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', [...keys, id]);
  if (!rowCount) fail(404, 'Ação corretiva não encontrada nesta filial.', 'SUPPLIER_CORRECTIVE_NOT_FOUND');
  return getAction(client, keys, id);
}

async function readSupplierCorrectiveActions(db, actor, { deadline = 'ALL', assigneeId, sku, sampleId, status, purchaseId } = {}) {
  const keys = scope(actor);
  if (deadline !== 'ALL' && !deadlines.includes(deadline)) fail(400, 'Informe um filtro de prazo válido.', 'SUPPLIER_CORRECTIVE_INVALID_DEADLINE');
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe uma situação de ação corretiva válida.', 'SUPPLIER_CORRECTIVE_INVALID_STATUS');
  }
  if (assigneeId !== undefined && (typeof assigneeId !== 'string' || !assigneeId.trim() || assigneeId.length > 160 || assigneeId.includes('\0'))) {
    fail(400, 'Informe um identificador de responsável com até 160 caracteres.', 'SUPPLIER_CORRECTIVE_INVALID_ASSIGNEE');
  }
  const product = sku === undefined ? undefined : requiredText(sku, 'o SKU completo', 120).toUpperCase();
  const sample = sampleId === undefined ? undefined : identifier(sampleId).toLowerCase();
  const purchase = purchaseId === undefined ? undefined : identifier(purchaseId).toLowerCase();
  const { rows } = await db.query(`SELECT * FROM (${backlogRows(
    `($3::text IS NULL OR action.assignee_id = $3) AND ($4::text IS NULL OR action.assignee_id = $4)
      AND ($8::text IS NULL OR hold.sku = $8) AND ($9::uuid IS NULL OR sample.id = $9)
      AND ($10::uuid IS NULL OR hold.purchase_id = $10)`,
  )}) backlog
    WHERE ($5 = 'ALL' OR backlog.deadline = $5) AND ($11::text IS NULL OR backlog.status = $11)
    ORDER BY array_position($6::text[], backlog.deadline), "dueOn" ASC NULLS LAST, "createdAt" DESC, id DESC
    LIMIT $7`, [...keys, actor.role === 'quality_operator' ? actor.id : null, assigneeId?.trim() ?? null, deadline, deadlines,
    pageSize + 1, product ?? null, sample ?? null, purchase ?? null, status ?? null]);
  const { rows: [{ businessDate }] } = await db.query(`SELECT to_char(erp_lot_business_date($1, $2), 'YYYY-MM-DD') AS "businessDate"`, keys);
  const filters = { deadline, ...Object.fromEntries(Object.entries({ assigneeId: assigneeId?.trim(), sku: product, sampleId: sample,
    status, purchaseId: purchase })
    .filter(([, value]) => value !== undefined)) };
  return { filters, actions: rows.slice(0, pageSize).map(action => expose(action)), businessDate, truncated: rows.length > pageSize };
}

export async function listSupplierCorrectiveActions(db, actor, selection) {
  const { actions, businessDate, truncated } = await readSupplierCorrectiveActions(db, actor, selection);
  const { rows: candidates } = actor.role === 'quality_manager' ? await db.query(`SELECT ${sourceFields},
    purchase.snapshot->>'supplier' AS "supplierName" FROM ${sources}
    WHERE hold.company_id = $1 AND hold.branch_id = $2
      AND NOT EXISTS (SELECT 1 FROM erp_supplier_corrective_action action WHERE action.sample_id = sample.id)
    ORDER BY inspection.reviewed_at DESC, sample.id DESC LIMIT $3`, [actor.companyId, actor.branchId, pageSize + 1]) : { rows: [] };
  return { actions, eligibleSamples: candidates.slice(0, pageSize), businessDate, truncated: truncated || candidates.length > pageSize };
}

export async function exportSupplierCorrectiveActions(db, actor, selection) {
  return { schemaVersion: 1, ...await readSupplierCorrectiveActions(db, actor, selection) };
}

export async function getSupplierCorrectiveActionDossier(db, actor, id) {
  const keys = scope(actor);
  identifier(id);
  const { rows: [row] } = await db.query(backlogRows('action.id = $3 AND ($4::text IS NULL OR action.assignee_id = $4)', dossierHistorySize),
    [...keys, id, actor.role === 'quality_operator' ? actor.id : null]);
  if (!row) fail(404, 'Ação corretiva não encontrada nesta filial.', 'SUPPLIER_CORRECTIVE_NOT_FOUND');
  const action = expose(row, dossierHistorySize);
  const { rows: [origin] } = await db.query(`SELECT
    to_char(erp_lot_business_date($1, $2), 'YYYY-MM-DD') AS "businessDate",
    jsonb_build_object('id', sample.id, 'revision', sample.revision, 'sampleSize', sample.sample_size::text,
      'maxDefective', sample.max_defective::text, 'defectiveCount', sample.defective_count::text,
      'method', sample.method, 'evidenceReference', sample.evidence_reference, 'createdBy', sample.created_by,
      'createdAt', sample.created_at, 'status', inspection.decision, 'reviewReason', inspection.reason,
      'reviewedBy', inspection.reviewed_by, 'reviewedAt', inspection.reviewed_at) AS sample,
    jsonb_build_object('id', hold.id, 'purchaseId', hold.purchase_id, 'receiptId', hold.receipt_id, 'sku', hold.sku,
      'quantity', hold.quantity::text, 'evidenceReference', hold.evidence_reference, 'reason', hold.reason,
      'createdBy', hold.created_by, 'createdAt', hold.created_at, 'status', CASE WHEN release.hold_id IS NULL THEN 'HELD' ELSE 'RELEASED' END,
      'releasedBy', release.released_by, 'releasedAt', release.released_at, 'releaseReason', release.release_reason) AS retention
    FROM ${sources} LEFT JOIN erp_purchase_quarantine_release release ON release.hold_id = hold.id
    WHERE hold.company_id = $1 AND hold.branch_id = $2 AND sample.id = $3`, [...keys, action.sampleId]);
  return { schemaVersion: 1, action, ...origin, historyTruncated: action.historyTruncated };
}

export async function createSupplierCorrectiveAction(client, actor, { sampleId, assigneeId, reason, dueOn } = {}) {
  const keys = scope(actor, ['quality_manager']);
  identifier(sampleId);
  const explanation = requiredText(reason, 'a justificativa', 400);
  if (dueOn !== undefined && dueOn !== null && !isBusinessDate(dueOn)) {
    fail(400, 'Informe o vencimento no formato AAAA-MM-DD.', 'SUPPLIER_CORRECTIVE_INVALID_DUE_ON');
  }
  if (!personas.some(person => person.id === assigneeId && person.role === 'quality_operator'
    && person.companyId === actor.companyId && person.branchId === actor.branchId && person.id !== actor.id)) {
    fail(400, 'Selecione um operador de qualidade desta filial.', 'SUPPLIER_CORRECTIVE_INVALID_ASSIGNEE');
  }
  const { rows: [source] } = await client.query(`SELECT purchase.snapshot->>'supplier' AS supplier FROM ${sources}
    WHERE hold.company_id = $1 AND hold.branch_id = $2 AND sample.id = $3`, [...keys, sampleId]);
  if (!source) fail(404, 'Amostra rejeitada não encontrada nesta filial.', 'SUPPLIER_CORRECTIVE_SAMPLE_NOT_FOUND');
  const id = randomUUID();
  const result = await client.query(`INSERT INTO erp_supplier_corrective_action
      (company_id,branch_id,sample_id,id,supplier_name,assignee_id,reason,created_by,due_on)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (sample_id) DO NOTHING`,
  [...keys, sampleId, id, source.supplier, assigneeId, explanation, actor.id, dueOn ?? null]);
  if (!result.rowCount) fail(409, 'A amostra já tem uma ação corretiva.', 'SUPPLIER_CORRECTIVE_CONFLICT');
  return getAction(client, keys, id);
}

export async function treatSupplierCorrectiveAction(client, actor, id, { description, evidenceReference } = {}) {
  const keys = scope(actor, ['quality_operator']);
  identifier(id);
  const treatment = requiredText(description, 'a descrição da tratativa', 400);
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const action = await lockAction(client, keys, id);
  if (action.assigneeId !== actor.id) fail(403, 'A tratativa exige o operador designado.', 'SUPPLIER_CORRECTIVE_ASSIGNMENT_REQUIRED');
  if (!['ASSIGNED', 'REWORK'].includes(action.status)) fail(409, 'A ação corretiva não aceita nova tratativa neste estado.', 'SUPPLIER_CORRECTIVE_BAD_STATE');
  await client.query(`INSERT INTO erp_supplier_corrective_treatment (id,action_id,revision,description,evidence_reference,actor_id)
    VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), id, (action.treatments[0]?.revision ?? 0) + 1, treatment, evidence, actor.id]);
  return getAction(client, keys, id);
}

export async function reviewSupplierCorrectiveAction(client, actor, id, { decision, reason } = {}) {
  const keys = scope(actor, ['quality_manager']);
  identifier(id);
  if (!['approve', 'rework'].includes(decision)) fail(400, 'Informe aprovação ou nova tratativa.', 'SUPPLIER_CORRECTIVE_INVALID_DECISION');
  const explanation = requiredText(reason, 'o parecer', 400);
  const action = await lockAction(client, keys, id);
  if (action.status !== 'PENDING_REVIEW') fail(409, 'A ação corretiva não está em revisão.', 'SUPPLIER_CORRECTIVE_BAD_STATE');
  const [latest] = action.treatments;
  if (latest.actorId === actor.id) fail(403, 'A revisão exige outra pessoa.', 'SUPPLIER_CORRECTIVE_SEGREGATION');
  await client.query(`INSERT INTO erp_supplier_corrective_review (treatment_id,author_id,decision,reason,reviewed_by)
    VALUES ($1,$2,$3,$4,$5)`, [latest.id, latest.actorId, decision === 'approve' ? 'APPROVED' : 'REWORK', explanation, actor.id]);
  return getAction(client, keys, id);
}
