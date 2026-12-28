import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { contractCustomerAmendmentFields, contractCustomerAmendmentJoin, contractCustomerFields } from './contracts.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const periodPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const accountPattern = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const pageSize = 100;
const billingStatuses = ['PENDING', 'APPROVED', 'REJECTED'];
const customerStatuses = ['ACTIVE', 'INACTIVE', 'MISSING'];
const fiscalReferenceStatuses = ['MISSING', ...billingStatuses];
const customerStatusField = `CASE
    WHEN coalesce(contract.customer_id, amendment.customer_id) IS NULL THEN 'MISSING'
    WHEN customer.active AND customer.kind IN ('customer', 'both') THEN 'ACTIVE'
    ELSE 'INACTIVE' END`;
const effectiveCustomerJoin = `${contractCustomerAmendmentJoin}
  LEFT JOIN erp_partner customer ON customer.company_id = contract.company_id
    AND customer.id = coalesce(contract.customer_id, amendment.customer_id)`;
const fiscalReferenceFields = `id, reference, reason, status, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const draftsQuery = `SELECT draft.id, draft.project_id AS "projectId", draft.measurement_id AS "measurementId",
    measurement.reference AS "measurementReference", draft.reference, contract.currency, measurement.amount_minor::text AS "amountMinor",
    draft.reason, draft.status, draft.created_by AS "createdBy", draft.created_at AS "createdAt",
    draft.reviewed_by AS "reviewedBy", draft.reviewed_at AS "reviewedAt", draft.review_reason AS "reviewReason"
  FROM erp_project_billing draft
  JOIN erp_project_measurement measurement ON measurement.id = draft.measurement_id
  JOIN erp_project_contract contract ON contract.id = measurement.contract_id
  WHERE draft.company_id = $1 AND draft.branch_id = $2 AND draft.project_id = $3`;

function requireBillingRole(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à preparação comercial do projeto.', 'PROJECT_BILLING_ACCESS_DENIED');
  }
}

function scope(actor, projectId, roles = ['project_manager', 'controller']) {
  requireBillingRole(actor, roles);
  if (typeof projectId !== 'string' || !uuid.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, projectId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_PROJECT_BILLING_INPUT');
  }
  return value.trim();
}

async function findDraft(db, keys, id, lock = false) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Preparação comercial não encontrada neste projeto.', 'PROJECT_BILLING_NOT_FOUND');
  const { rows: [draft] } = await db.query(`${draftsQuery} AND draft.id = $4${lock ? ' FOR UPDATE OF draft' : ''}`, [...keys, id]);
  if (!draft) fail(404, 'Preparação comercial não encontrada neste projeto.', 'PROJECT_BILLING_NOT_FOUND');
  return draft;
}

function requireApprovedDraft(draft) {
  if (draft.status !== 'APPROVED') {
    fail(409, 'A conferência exige uma preparação de cobrança aprovada.', 'PROJECT_BILLING_NOT_APPROVED');
  }
}

export async function listProjectBilling(db, actor, projectId, { status, period, measurementId, reference, limit, cursor } = {}) {
  const keys = scope(actor, projectId);
  if (status !== undefined && !billingStatuses.includes(status)) {
    fail(400, 'Informe uma situação válida para a preparação comercial.', 'PROJECT_BILLING_INVALID_STATUS');
  }
  if (period !== undefined && (typeof period !== 'string' || !periodPattern.test(period))) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'PROJECT_BILLING_INVALID_PERIOD');
  }
  if (measurementId !== undefined && (typeof measurementId !== 'string' || measurementId.length !== 36 || !uuid.test(measurementId))) {
    fail(400, 'Informe o UUID completo da medição.', 'PROJECT_BILLING_INVALID_MEASUREMENT');
  }
  const term = reference === undefined ? null : requiredText(reference, 'um trecho da referência comercial', 120);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 preparações.', 'PROJECT_BILLING_INVALID_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as preparações.', 'PROJECT_BILLING_INVALID_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const periodStart = period === undefined ? null : `${period}-01`;
  const { rowCount } = await db.query(`SELECT 1 FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3`, keys);
  if (!rowCount) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  const [drafts, measurements] = await Promise.all([
    db.query(`WITH anchor AS (
      SELECT created_at, id FROM erp_project_billing WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $7::uuid
    ), filtered AS NOT MATERIALIZED (
      ${draftsQuery} AND ($4::text IS NULL OR draft.status = $4)
      AND ($5::date IS NULL OR (measurement.measured_on >= $5::date AND measurement.measured_on < $5::date + interval '1 month'))
      AND ($9::uuid IS NULL OR draft.measurement_id = $9)
      AND ($10::text IS NULL OR strpos(lower(draft.reference), lower($10)) > 0)
    ), page AS (
      SELECT * FROM filtered WHERE $7::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $6
    ) SELECT page.*, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound", meta."draftCount"
      FROM (SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS "draftCount") meta
      LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`,
    [...keys, status ?? null, periodStart, size + 1, cursor ?? null, paged, measurementId ?? null, term]),
    db.query(`SELECT measurement.id, measurement.reference, measurement.amount_minor::text AS "amountMinor", contract.currency
      FROM erp_project_measurement measurement JOIN erp_project_contract contract ON contract.id = measurement.contract_id
      WHERE measurement.company_id = $1 AND measurement.branch_id = $2 AND measurement.project_id = $3 AND measurement.status = 'APPROVED'
        AND NOT EXISTS (SELECT 1 FROM erp_project_billing draft WHERE draft.measurement_id = measurement.id AND draft.status <> 'REJECTED')
      ORDER BY measurement.measured_on DESC, measurement.id DESC LIMIT $4`, [...keys, pageSize + 1]),
  ]);
  const { cursorFound, draftCount } = drafts.rows[0];
  if (!cursorFound) fail(400, 'Use um cursor de preparação deste projeto.', 'PROJECT_BILLING_INVALID_CURSOR');
  const draftPage = drafts.rows[0].id === null ? [] : drafts.rows.slice(0, size).map(({ cursorFound, draftCount, ...draft }) => draft);
  const moreDrafts = drafts.rowCount > size;
  const measurementsTruncated = measurements.rowCount > pageSize;
  return { drafts: draftPage, eligibleMeasurements: measurements.rows.slice(0, pageSize), truncated: moreDrafts || measurementsTruncated,
    ...(paged ? { draftCount, nextCursor: moreDrafts ? draftPage.at(-1).id : null, measurementsTruncated } : {}) };
}

export async function exportProjectBilling(db, actor, projectId, { status, period, measurementId, reference, limit, cursor } = {}) {
  const report = await listProjectBilling(db, actor, projectId, { status, period, measurementId, reference, limit, cursor });
  return { schemaVersion: 1, projectId: projectId.toLowerCase(),
    filters: { status: status ?? null, ...(period === undefined ? {} : { period }),
      ...(measurementId === undefined ? {} : { measurementId: measurementId.toLowerCase() }),
      ...(reference === undefined ? {} : { reference: reference.trim() }),
      ...(limit === undefined ? {} : { limit: Number(limit) }), ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }) }, ...report };
}

function fiscalBillingBlockers(customerStatus, approvedReference) {
  const blockers = [];
  if (customerStatus === 'MISSING') {
    blockers.push({ code: 'CUSTOMER_NOT_LINKED', description: 'O contrato do projeto não possui vínculo com o tomador.' });
  } else if (customerStatus === 'INACTIVE') {
    blockers.push({ code: 'CUSTOMER_INACTIVE', description: 'O tomador vinculado não está ativo como cliente no cadastro atual.' });
  }
  if (approvedReference) {
    blockers.push({ code: 'FISCAL_OPERATION_INTEGRATION_REQUIRED',
      description: 'A referência declarada foi aprovada. A operação fiscal ainda exige integração com o emissor.' });
  } else {
    blockers.push({ code: 'FISCAL_OPERATION_NOT_LINKED', description: 'A cobrança do projeto ainda precisa de uma referência fiscal aprovada.' });
  }
  return blockers;
}

export async function listProjectBillingFiscalQueue(db, actor, {
  period, customerStatus, fiscalReferenceStatus, fiscalReferenceFrom, fiscalReferenceTo, projectId, billingId, reference,
  reviewTiming, minPendingReviewDays, cursor, limit = 50,
} = {}) {
  requireBillingRole(actor, ['controller']);
  if (period !== undefined && (typeof period !== 'string' || !periodPattern.test(period))) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'PROJECT_BILLING_INVALID_PERIOD');
  }
  if (customerStatus !== undefined && !customerStatuses.includes(customerStatus)) {
    fail(400, 'Informe um estado válido para o tomador.', 'PROJECT_BILLING_INVALID_CUSTOMER_STATUS');
  }
  if (fiscalReferenceStatus !== undefined && !fiscalReferenceStatuses.includes(fiscalReferenceStatus)) {
    fail(400, 'Informe uma situação válida para a referência fiscal.', 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_STATUS');
  }
  if ((fiscalReferenceFrom !== undefined && !isBusinessDate(fiscalReferenceFrom))
    || (fiscalReferenceTo !== undefined && !isBusinessDate(fiscalReferenceTo))
    || (fiscalReferenceFrom !== undefined && fiscalReferenceTo !== undefined && fiscalReferenceFrom > fiscalReferenceTo)) {
    fail(400, 'Informe um intervalo válido de declaração fiscal em UTC, no formato AAAA-MM-DD.', 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_RANGE');
  }
  if (projectId !== undefined && (typeof projectId !== 'string' || !uuid.test(projectId))) {
    fail(400, 'Informe um código válido de projeto.', 'PROJECT_BILLING_INVALID_QUEUE_PROJECT');
  }
  if (billingId !== undefined && (typeof billingId !== 'string' || billingId.length !== 36 || !uuid.test(billingId))) {
    fail(400, 'Informe um UUID válido da preparação de cobrança.', 'PROJECT_BILLING_INVALID_QUEUE_BILLING');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido da fila.', 'PROJECT_BILLING_INVALID_QUEUE_CURSOR');
  }
  if (reviewTiming !== undefined && reviewTiming !== '1') {
    fail(400, 'Use reviewTiming=1 para consultar os prazos de revisão da declaração.', 'PROJECT_BILLING_INVALID_REVIEW_TIMING');
  }
  const minimumDays = typeof minPendingReviewDays === 'string' && /^(0|[1-9]\d{0,9})$/.test(minPendingReviewDays)
    ? Number(minPendingReviewDays) : minPendingReviewDays;
  if (minimumDays !== undefined && (!Number.isInteger(minimumDays) || minimumDays < 0 || minimumDays > 2147483647)) {
    fail(400, 'Informe um número inteiro não negativo de dias de espera.', 'PROJECT_BILLING_INVALID_MIN_PENDING_REVIEW_DAYS');
  }
  const includeTiming = reviewTiming === '1' || minimumDays !== undefined;
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite inteiro entre 1 e 100.', 'PROJECT_BILLING_INVALID_QUEUE_LIMIT');
  }
  const periodStart = period === undefined ? null : `${period}-01`;
  const normalizedProjectId = projectId?.toLowerCase() ?? null;
  const normalizedCursor = cursor?.toLowerCase() ?? null;
  const normalizedBillingId = billingId?.toLowerCase() ?? null;
  const referenceTerm = reference === undefined ? undefined : requiredText(reference, 'o trecho da referência comercial', 120);
  const { rows: [result] } = await db.query(`WITH reference_clock AS (
    SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS today
    ), filtered AS (
    SELECT draft.id, draft.project_id AS "projectId", draft.reference,
      to_char(measurement.measured_on, 'YYYY-MM') AS period, ${customerStatusField} AS "customerStatus",
      coalesce(fiscal.status, 'MISSING') AS "fiscalReferenceStatus",
      to_char(fiscal.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "fiscalReferenceDeclaredOn",
      CASE WHEN $13::boolean AND fiscal.status = 'PENDING' THEN timing.pending_days END AS "pendingReviewDays",
      CASE WHEN $13::boolean AND fiscal.reviewed_at IS NOT NULL
        THEN greatest(0, (fiscal.reviewed_at AT TIME ZONE 'UTC')::date - timing.declared_on) END AS "reviewDurationDays"
    FROM erp_project_billing draft
    JOIN erp_project_measurement measurement ON measurement.company_id = draft.company_id
      AND measurement.branch_id = draft.branch_id AND measurement.project_id = draft.project_id
      AND measurement.id = draft.measurement_id
    JOIN erp_project_contract contract ON contract.company_id = measurement.company_id
      AND contract.branch_id = measurement.branch_id AND contract.project_id = measurement.project_id
      AND contract.id = measurement.contract_id
    ${effectiveCustomerJoin}
    LEFT JOIN LATERAL (
      SELECT reference.status, reference.created_at, reference.reviewed_at FROM erp_project_billing_fiscal_reference reference
      WHERE reference.billing_id = draft.id ORDER BY reference.sequence DESC LIMIT 1
    ) fiscal ON true
    CROSS JOIN reference_clock
    CROSS JOIN LATERAL (
      SELECT (fiscal.created_at AT TIME ZONE 'UTC')::date AS declared_on,
        greatest(0, reference_clock.today - (fiscal.created_at AT TIME ZONE 'UTC')::date) AS pending_days
    ) timing
    WHERE draft.company_id = $1 AND draft.branch_id = $2 AND draft.status = 'APPROVED'
      AND ($3::date IS NULL OR (measurement.measured_on >= $3::date AND measurement.measured_on < $3::date + interval '1 month'))
      AND ($4::text IS NULL OR (${customerStatusField}) = $4)
      AND ($5::text IS NULL OR coalesce(fiscal.status, 'MISSING') = $5)
      AND ($6::uuid IS NULL OR draft.project_id = $6)
      AND ($9::date IS NULL OR fiscal.created_at >= ($9::date::timestamp AT TIME ZONE 'UTC'))
      AND ($10::date IS NULL OR fiscal.created_at < (($10::date + 1)::timestamp AT TIME ZONE 'UTC'))
      AND ($11::uuid IS NULL OR draft.id = $11)
      AND ($12::text IS NULL OR strpos(lower(draft.reference), lower($12)) > 0)
      AND ($14::integer IS NULL OR (fiscal.status = 'PENDING' AND timing.pending_days >= $14))
    ), page AS (
      SELECT * FROM filtered WHERE ($7::uuid IS NULL OR id > $7)
      ORDER BY id LIMIT $8
    ), groups AS (
      SELECT "customerStatus", "fiscalReferenceStatus", count(*) AS count, max("pendingReviewDays") AS pending_days
      FROM filtered GROUP BY "customerStatus", "fiscalReferenceStatus"
    )
    SELECT (SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY id), '[]'::jsonb) FROM page) AS rows,
      jsonb_build_object('total', coalesce(sum(count), 0)::text, 'groups', coalesce(jsonb_agg(
        jsonb_build_object('customerStatus', "customerStatus", 'fiscalReferenceStatus', "fiscalReferenceStatus", 'count', count::text)
        ORDER BY "customerStatus", "fiscalReferenceStatus"), '[]'::jsonb)) AS summary,
      max(pending_days) AS "maxPendingReviewDays",
      to_char((SELECT today FROM reference_clock), 'YYYY-MM-DD') AS "reviewReferenceDate"
    FROM groups`, [actor.companyId, actor.branchId, periodStart, customerStatus ?? null,
    fiscalReferenceStatus ?? null, normalizedProjectId, normalizedCursor, size + 1, fiscalReferenceFrom ?? null, fiscalReferenceTo ?? null,
    normalizedBillingId, referenceTerm ?? null, includeTiming, minimumDays ?? null]);
  const { rows, summary } = result;
  const truncated = rows.length > size;
  const page = rows.slice(0, size).map(({ pendingReviewDays, reviewDurationDays, ...row }) => ({
    ...row, ...(includeTiming ? { pendingReviewDays, reviewDurationDays } : {}),
    fiscalBlockerCodes: fiscalBillingBlockers(row.customerStatus, row.fiscalReferenceStatus === 'APPROVED').map(blocker => blocker.code),
  }));
  return {
    filters: { period: period ?? null, customerStatus: customerStatus ?? null, cursor: normalizedCursor, limit: size,
      ...(fiscalReferenceStatus === undefined ? {} : { fiscalReferenceStatus }),
      ...(fiscalReferenceFrom === undefined ? {} : { fiscalReferenceFrom }),
      ...(fiscalReferenceTo === undefined ? {} : { fiscalReferenceTo }),
      ...(includeTiming ? { reviewTiming: '1' } : {}),
      ...(minimumDays === undefined ? {} : { minPendingReviewDays: minimumDays }),
      ...(billingId === undefined ? {} : { billingId: normalizedBillingId }),
      ...(referenceTerm === undefined ? {} : { reference: referenceTerm }),
      ...(projectId === undefined ? {} : { projectId: normalizedProjectId }) },
    ...(includeTiming ? { reviewReferenceDate: result.reviewReferenceDate } : {}),
    rows: page, summary: includeTiming ? { ...summary, maxPendingReviewDays: result.maxPendingReviewDays } : summary,
    truncated, nextCursor: truncated ? page.at(-1).id : null,
  };
}

export async function exportProjectBillingFiscalQueue(db, actor, filters) {
  return { schemaVersion: 1, ...await listProjectBillingFiscalQueue(db, actor, filters) };
}

export async function getProjectBillingReadiness(db, actor, projectId, billingId) {
  const keys = scope(actor, projectId);
  const draft = await findDraft(db, keys, billingId);
  requireApprovedDraft(draft);
  const { rows: [{ contract, measurement, customerStatus, fiscalReference }] } = await db.query(
    `SELECT json_build_object(
       'id', contract.id, 'reference', contract.reference, 'currency', contract.currency,
       'agreedMinor', contract.agreed_minor::text, 'customer', ${contractCustomerFields},
       'customerAmendment', ${contractCustomerAmendmentFields}
     ) AS contract, json_build_object(
       'id', measurement.id, 'reference', measurement.reference, 'milestoneId', measurement.milestone_id,
       'measuredOn', measurement.measured_on::text, 'amountMinor', measurement.amount_minor::text,
       'evidenceReference', measurement.evidence_reference, 'status', measurement.status,
       'reason', measurement.reason, 'createdBy', measurement.created_by, 'createdAt', measurement.created_at,
       'reviewedBy', measurement.reviewed_by, 'reviewedAt', measurement.reviewed_at, 'reviewReason', measurement.review_reason
     ) AS measurement,
     ${customerStatusField} AS "customerStatus",
     (SELECT row_to_json(fiscal) FROM (
        SELECT ${fiscalReferenceFields} FROM erp_project_billing_fiscal_reference
        WHERE billing_id = $5 ORDER BY sequence DESC LIMIT 1
      ) fiscal) AS "fiscalReference"
     FROM erp_project_measurement measurement
     JOIN erp_project_contract contract ON contract.company_id = measurement.company_id
       AND contract.branch_id = measurement.branch_id AND contract.project_id = measurement.project_id
       AND contract.id = measurement.contract_id
     ${effectiveCustomerJoin}
     WHERE measurement.company_id = $1 AND measurement.branch_id = $2
       AND measurement.project_id = $3 AND measurement.id = $4`, [...keys, draft.measurementId, draft.id],
  );
  return {
    schemaVersion: 1,
    draft,
    contract,
    measurement,
    fiscalReference,
    readiness: {
      fiscal: {
        status: 'BLOCKED',
        blockers: fiscalBillingBlockers(customerStatus, fiscalReference?.status === 'APPROVED'),
      },
      accounting: {
        status: 'BLOCKED',
        blockers: [
          { code: 'ACCOUNTING_SOURCE_NOT_INTEGRATED', description: 'A cobrança do projeto ainda não é uma origem integrada ao razão.' },
        ],
      },
    },
  };
}

export async function inspectProjectBillingServiceEvidence(db, actor, projectId, billingId) {
  const [companyId, branchId] = scope(actor, projectId, ['controller']);
  const { draft, contract, measurement, fiscalReference, readiness } = await getProjectBillingReadiness(db, actor, projectId, billingId);
  const report = {
    schemaVersion: 1, billingId: draft.id, reference: fiscalReference?.reference ?? null,
    expected: { customerId: contract.customer?.id ?? null, currency: draft.currency, amountMinor: draft.amountMinor,
      measuredOn: measurement.measuredOn },
    serviceDraft: null, differences: [],
  };
  if (fiscalReference?.status !== 'APPROVED') return { ...report, status: 'REFERENCE_REQUIRED' };
  const { rows: [service] } = await db.query(`SELECT id, status, currency, amount_minor::text AS "amountMinor",
    performed_on::text AS "performedOn", environment, verification, customer_snapshot->>'id' AS "customerId",
    EXISTS (SELECT 1 FROM erp_project_billing_fiscal_reference other
      WHERE other.company_id = $1 AND other.branch_id = $2 AND other.status = 'APPROVED'
        AND other.billing_id <> $4 AND lower(other.reference) = lower($3)) AS "referenceReused"
    FROM erp_service_fiscal_draft
    WHERE company_id = $1 AND branch_id = $2 AND lower(reference) = lower($3)`,
  [companyId, branchId, fiscalReference.reference, draft.id]);
  if (!service) return { ...report, status: 'SERVICE_DRAFT_NOT_FOUND' };
  const { customerId, referenceReused, ...serviceDraft } = service;
  const { expected, differences } = report;
  if (!expected.customerId || customerId !== expected.customerId) differences.push('CUSTOMER');
  if (readiness.fiscal.blockers.some(({ code }) => code === 'CUSTOMER_INACTIVE')) differences.push('CUSTOMER_INACTIVE');
  if (service.currency !== expected.currency) differences.push('CURRENCY');
  if (service.amountMinor !== expected.amountMinor) differences.push('AMOUNT');
  if (service.status !== 'READY') differences.push('SERVICE_STATUS');
  if (referenceReused) differences.push('REFERENCE_REUSED');
  return { ...report, status: differences.length ? 'DIVERGENT' : 'MATCHED', serviceDraft };
}

export async function listProjectBillingFiscalReferences(db, actor, projectId, billingId, { status, cursor, limit = 50 } = {}) {
  const keys = scope(actor, projectId);
  if (status !== undefined && !billingStatuses.includes(status)) {
    fail(400, 'Informe uma situação válida da referência fiscal.', 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_STATUS');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Informe um cursor válido para o histórico fiscal.', 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_CURSOR');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite inteiro entre 1 e 100.', 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_LIMIT');
  }
  const draft = await findDraft(db, keys, billingId);
  requireApprovedDraft(draft);
  const { rows } = await db.query(`SELECT ${fiscalReferenceFields}, sequence::text
    FROM erp_project_billing_fiscal_reference
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND billing_id = $4
      AND ($5::text IS NULL OR status = $5) AND ($6::bigint IS NULL OR sequence < $6)
    ORDER BY erp_project_billing_fiscal_reference.sequence DESC LIMIT $7`,
  [...keys, draft.id, status ?? null, cursor ?? null, size + 1]);
  const truncated = rows.length > size;
  const page = rows.slice(0, size);
  return {
    projectId: projectId.toLowerCase(), billingId: draft.id, filters: { status: status ?? null, cursor: cursor ?? null, limit: size },
    references: page.map(({ sequence, ...reference }) => reference), truncated, nextCursor: truncated ? page.at(-1).sequence : null,
  };
}

export async function exportProjectBillingFiscalReferences(db, actor, projectId, billingId, filters) {
  return { schemaVersion: 1, ...await listProjectBillingFiscalReferences(db, actor, projectId, billingId, filters) };
}

export async function createProjectBillingFiscalReference(db, actor, projectId, billingId, { reference, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  const declaration = requiredText(reference, 'a referência interna da operação fiscal', 160);
  const justification = requiredText(reason, 'a justificativa', 400);
  const draft = await findDraft(db, keys, billingId);
  requireApprovedDraft(draft);
  const { rows: [result] } = await db.query(`INSERT INTO erp_project_billing_fiscal_reference
      (company_id, branch_id, project_id, billing_id, id, reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (billing_id) WHERE status <> 'REJECTED' DO NOTHING
    RETURNING ${fiscalReferenceFields}`, [...keys, draft.id, randomUUID(), declaration, justification, actor.id]);
  if (!result) fail(409, 'Já existe uma referência fiscal em revisão ou aprovada para a preparação.', 'PROJECT_BILLING_FISCAL_REFERENCE_CONFLICT');
  return result;
}

export async function reviewProjectBillingFiscalReference(db, actor, projectId, billingId, referenceId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (typeof referenceId !== 'string' || !uuid.test(referenceId)) {
    fail(404, 'Referência fiscal não encontrada nesta preparação.', 'PROJECT_BILLING_FISCAL_REFERENCE_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe aprovação ou rejeição da referência fiscal.', 'INVALID_PROJECT_BILLING_FISCAL_REFERENCE_DECISION');
  }
  const justification = requiredText(reason, 'a justificativa da revisão', 400);
  const draft = await findDraft(db, keys, billingId);
  requireApprovedDraft(draft);
  const referenceKeys = [...keys, draft.id, referenceId];
  const { rows: [current] } = await db.query(`SELECT ${fiscalReferenceFields} FROM erp_project_billing_fiscal_reference
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND billing_id = $4 AND id = $5 FOR UPDATE`, referenceKeys);
  if (!current) fail(404, 'Referência fiscal não encontrada nesta preparação.', 'PROJECT_BILLING_FISCAL_REFERENCE_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'A revisão exige pessoa distinta de quem declarou a referência.', 'PROJECT_BILLING_FISCAL_REFERENCE_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A referência fiscal já recebeu uma decisão.', 'PROJECT_BILLING_FISCAL_REFERENCE_REVIEWED');
  const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
  const { rows: [result] } = await db.query(`UPDATE erp_project_billing_fiscal_reference
    SET status = $6, reviewed_by = $7, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $8
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND billing_id = $4 AND id = $5
    RETURNING ${fiscalReferenceFields}`, [...referenceKeys, status, actor.id, justification]);
  return result;
}

export async function previewProjectBillingPosting(db, actor, projectId, billingId, { period, debitAccount, creditAccount } = {}) {
  const [companyId] = scope(actor, projectId, ['controller']);
  if (typeof period !== 'string' || !periodPattern.test(period)) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'PROJECT_BILLING_INVALID_PERIOD');
  }
  if (typeof debitAccount !== 'string' || typeof creditAccount !== 'string'
    || !accountPattern.test(debitAccount) || !accountPattern.test(creditAccount) || debitAccount === creditAccount) {
    fail(400, 'Informe códigos distintos para as contas de débito e crédito.', 'PROJECT_BILLING_INVALID_POSTING_ACCOUNTS');
  }

  const evidence = await getProjectBillingReadiness(db, actor, projectId, billingId);
  if (evidence.readiness.fiscal.blockers.some(({ code }) => code === 'CUSTOMER_NOT_LINKED' || code === 'CUSTOMER_INACTIVE')) {
    fail(409, 'A prévia contábil exige um tomador ativo no cadastro da empresa.', 'PROJECT_BILLING_CUSTOMER_REQUIRED');
  }
  const { rows: [periodRow] } = await db.query('SELECT status FROM erp_accounting_period WHERE company_id = $1 AND period = $2',
    [companyId, `${period}-01`]);
  if (periodRow?.status !== 'OPEN') {
    fail(409, 'A prévia contábil exige uma competência existente e aberta.', 'PROJECT_BILLING_PERIOD_NOT_OPEN');
  }
  const { rows: accounts } = await db.query(`SELECT code, type FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable`, [companyId, [debitAccount, creditAccount]]);
  const accountTypes = new Map(accounts.map(({ code, type }) => [code, type]));
  if (accountTypes.get(debitAccount) !== 'ASSET' || accountTypes.get(creditAccount) !== 'REVENUE') {
    fail(409, 'Use uma conta de ativo para o débito e uma conta de receita para o crédito, ambas ativas e postáveis.',
      'PROJECT_BILLING_POSTING_ACCOUNTS_UNAVAILABLE');
  }
  const { currency, amountMinor } = evidence.draft;
  return { ...evidence, mode: 'SCENARIO', status: 'BLOCKED', period, currency, amountMinor, lines: [
    { account: debitAccount, debitMinor: amountMinor, creditMinor: '0' },
    { account: creditAccount, debitMinor: '0', creditMinor: amountMinor },
  ] };
}

export async function createProjectBilling(client, actor, projectId, { measurementId, reference, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  if (typeof measurementId !== 'string' || !uuid.test(measurementId)) fail(404, 'Medição não encontrada neste projeto.', 'PROJECT_MEASUREMENT_NOT_FOUND');
  const document = requiredText(reference, 'a referência comercial', 120);
  const justification = requiredText(reason, 'a justificativa', 400);
  const { rows: [measurement] } = await client.query(`SELECT status FROM erp_project_measurement
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4`, [...keys, measurementId]);
  if (!measurement) fail(404, 'Medição não encontrada neste projeto.', 'PROJECT_MEASUREMENT_NOT_FOUND');
  if (measurement.status !== 'APPROVED') fail(409, 'A preparação comercial exige uma medição aprovada.', 'PROJECT_BILLING_MEASUREMENT_NOT_APPROVED');

  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_project_billing
    (id, company_id, branch_id, project_id, measurement_id, reference, reason, created_by)
    VALUES ($5,$1,$2,$3,$4,$6,$7,$8) ON CONFLICT DO NOTHING`, [...keys, measurementId, id, document, justification, actor.id]);
  if (!rowCount) fail(409, 'Já existe preparação em revisão ou aprovada para a medição, ou a referência comercial está em uso.', 'PROJECT_BILLING_CONFLICT');
  return findDraft(client, keys, id);
}

export async function reviewProjectBilling(client, actor, projectId, billingId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição da preparação.', 'INVALID_PROJECT_BILLING_DECISION');
  const justification = requiredText(reason, 'a justificativa da revisão', 400);
  const draft = await findDraft(client, keys, billingId, true);
  if (draft.createdBy === actor.id) fail(403, 'A revisão exige pessoa distinta de quem registrou a preparação.', 'PROJECT_BILLING_SEGREGATION');
  if (draft.status !== 'PENDING') fail(409, 'A preparação já foi revisada.', 'PROJECT_BILLING_ALREADY_REVIEWED');

  await client.query(`UPDATE erp_project_billing SET status = $5, reviewed_by = $6,
    reviewed_at = GREATEST(clock_timestamp(), created_at), review_reason = $7
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4`,
  [...keys, billingId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification]);
  return findDraft(client, keys, billingId);
}
