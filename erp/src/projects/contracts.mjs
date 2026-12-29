import { randomUUID } from 'node:crypto';
import { findActiveCustomer } from '../master-data/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const pageSize = 100;
const measurementColumns = `id, contract_id AS "contractId", project_id AS "projectId", milestone_id AS "milestoneId",
  reference, to_char(measured_on, 'YYYY-MM-DD') AS "measuredOn", amount_minor::text AS "amountMinor",
  evidence_reference AS "evidenceReference", reason, status, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
export const contractCustomerAmendmentJoin = `LEFT JOIN erp_project_contract_customer_amendment amendment
    ON amendment.contract_id = contract.id`;
export const contractCustomerFields = `CASE WHEN coalesce(contract.customer_id, amendment.customer_id) IS NOT NULL THEN json_build_object(
      'id', coalesce(contract.customer_id, amendment.customer_id),
      'name', coalesce(contract.customer_name, amendment.customer_name),
      'version', coalesce(contract.customer_version, amendment.customer_version)
    ) END`;
export const contractCustomerAmendmentFields = `CASE WHEN amendment.contract_id IS NOT NULL THEN json_build_object(
      'createdBy', amendment.created_by, 'createdAt', amendment.created_at, 'reason', amendment.reason
    ) END`;
const cutoffAtEndOfDay = parameter => `SELECT ((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at`;
const measurementStatusAtCutoff = `CASE WHEN reviewed_at >= cutoff.ends_at THEN 'PENDING' ELSE status END`;
const measurementAtCutoff = `id, contract_id, project_id, milestone_id, reference, measured_on, amount_minor,
  evidence_reference, reason, created_by, created_at, ${measurementStatusAtCutoff} AS status,
  CASE WHEN cutoff.ends_at IS NULL OR reviewed_at < cutoff.ends_at THEN reviewed_by END AS reviewed_by,
  CASE WHEN cutoff.ends_at IS NULL OR reviewed_at < cutoff.ends_at THEN reviewed_at END AS reviewed_at,
  CASE WHEN cutoff.ends_at IS NULL OR reviewed_at < cutoff.ends_at THEN review_reason END AS review_reason`;
const contractQuery = `WITH cutoff AS (${cutoffAtEndOfDay('$4')})
  SELECT contract.id, contract.project_id AS "projectId", contract.currency, contract.reference,
    ${contractCustomerFields} AS customer, ${contractCustomerAmendmentFields} AS "customerAmendment",
    contract.agreed_minor::text AS "agreedMinor", balance.pending::text AS "pendingMinor",
    balance.approved::text AS "approvedMinor", (contract.agreed_minor - balance.pending - balance.approved)::text AS "availableMinor",
    contract.reason, contract.created_by AS "createdBy", contract.created_at AS "createdAt"
  FROM erp_project_contract contract CROSS JOIN cutoff
  ${contractCustomerAmendmentJoin}
    AND (cutoff.ends_at IS NULL OR amendment.created_at < cutoff.ends_at)
  CROSS JOIN LATERAL (SELECT
    COALESCE(sum(amount_minor) FILTER (WHERE effective_status = 'PENDING'), 0) AS pending,
    COALESCE(sum(amount_minor) FILTER (WHERE effective_status = 'APPROVED'), 0) AS approved
    FROM (SELECT amount_minor, ${measurementStatusAtCutoff} AS effective_status
      FROM erp_project_measurement WHERE contract_id = contract.id
        AND (cutoff.ends_at IS NULL OR created_at < cutoff.ends_at)) measurements
  ) balance
  WHERE contract.company_id = $1 AND contract.branch_id = $2 AND contract.project_id = $3
    AND (cutoff.ends_at IS NULL OR contract.created_at < cutoff.ends_at)`;

function scope(actor, projectId, roles = ['project_manager', 'controller']) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos contratos do projeto.', 'PROJECT_CONTRACT_ACCESS_DENIED');
  }
  if (typeof projectId !== 'string' || !uuid.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, projectId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_PROJECT_CONTRACT_INPUT');
  }
  return value.trim();
}

function positiveMinor(value) {
  const exact = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof exact !== 'string' || !/^[1-9]\d{0,15}$/.test(exact) || BigInt(exact) > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(400, 'Informe um valor positivo em unidades monetárias mínimas exatas.', 'INVALID_PROJECT_CONTRACT_AMOUNT');
  }
  return exact;
}

async function findProject(db, keys) {
  const { rows: [project] } = await db.query(`SELECT currency, to_char(due_date, 'YYYY-MM-DD') AS "dueDate"
    FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3`, keys);
  if (!project) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return project;
}

async function getContract(db, keys, asOf = null) {
  const { rows: [contract] } = await db.query(contractQuery, [...keys, asOf]);
  return contract ?? null;
}

function validateMeasurementReviewAction(reviewAction) {
  if (reviewAction !== undefined && reviewAction !== '1') {
    fail(400, 'Use reviewAction=1 para conferir a disponibilidade de revisão.', 'INVALID_PROJECT_MEASUREMENT_REVIEW_ACTION');
  }
}

function measurementReviewBlocker(actor, measurement) {
  if (actor.role !== 'controller') return 'PROJECT_CONTRACT_ACCESS_DENIED';
  if (measurement.createdBy === actor.id) return 'PROJECT_MEASUREMENT_SEGREGATION';
  return measurement.status === 'PENDING' ? null : 'PROJECT_MEASUREMENT_ALREADY_REVIEWED';
}

function describeMeasurementReview(actor, measurement, asOf) {
  const blocker = asOf === undefined ? measurementReviewBlocker(actor, measurement) : 'PROJECT_MEASUREMENT_HISTORICAL_READ_ONLY';
  return { allowed: blocker === null, blocker };
}

export async function listProjectContracts(db, actor, projectId, { status, limit, cursor, asOf, reviewAction } = {}) {
  const keys = scope(actor, projectId);
  validateMeasurementReviewAction(reviewAction);
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as medições.', 'INVALID_PROJECT_MEASUREMENT_STATUS');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) fail(400, 'Informe um limite entre 1 e 100 medições.', 'INVALID_PROJECT_MEASUREMENT_LIMIT');
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para as medições.', 'INVALID_PROJECT_MEASUREMENT_CURSOR');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida para o contrato.', 'INVALID_PROJECT_CONTRACT_CUTOFF');
  }
  const historical = asOf === undefined ? {} : { asOf };
  const paged = limit !== undefined || cursor !== undefined || asOf !== undefined;
  await findProject(db, keys);
  const contract = await getContract(db, keys, asOf);
  if (!contract && cursor === undefined) return { contract, measurements: [], truncated: false, ...historical,
    ...(paged ? { total: '0', nextCursor: null } : {}) };
  const { rows } = await db.query(`WITH cutoff AS (${cutoffAtEndOfDay('$9')}), scoped AS NOT MATERIALIZED (
      SELECT ${measurementAtCutoff}
      FROM erp_project_measurement CROSS JOIN cutoff
      WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND contract_id = $4
        AND (cutoff.ends_at IS NULL OR created_at < cutoff.ends_at)
    ), anchor AS (SELECT created_at, id FROM scoped WHERE id = $7::uuid), filtered AS NOT MATERIALIZED (
      SELECT * FROM scoped WHERE $6::text IS NULL OR status = $6
    ), page AS (
      SELECT ${measurementColumns} FROM filtered WHERE $7::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY created_at DESC, id DESC LIMIT $5
    ) SELECT page.*, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound", meta.total
    FROM (SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
    LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`,
  [...keys, contract?.id ?? null, size + 1, status ?? null, cursor ?? null, paged, asOf ?? null]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor de medição deste projeto.', 'INVALID_PROJECT_MEASUREMENT_CURSOR');
  const measurements = rows[0].id === null ? [] : rows.slice(0, size).map(({ cursorFound, total, ...row }) => ({ ...row,
    ...(reviewAction === '1' ? { reviewAction: describeMeasurementReview(actor, row, asOf) } : {}),
  }));
  const truncated = rows.length > size;
  return { contract, measurements, truncated, ...historical,
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? measurements.at(-1).id : null } : {}) };
}

export async function exportProjectContract(db, actor, projectId, { status, limit, cursor, asOf, reviewAction } = {}) {
  const report = await listProjectContracts(db, actor, projectId, { status, limit, cursor, asOf, reviewAction });
  const filters = { ...(status === undefined ? {} : { status }), ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }), ...(asOf === undefined ? {} : { asOf }),
    ...(reviewAction === undefined ? {} : { reviewAction }) };
  return { schemaVersion: 1, projectId: projectId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function exportProjectMeasurementDossier(db, actor, projectId, measurementId, { asOf, reviewAction } = {}) {
  const keys = scope(actor, projectId);
  validateMeasurementReviewAction(reviewAction);
  if (typeof measurementId !== 'string' || measurementId.length !== 36 || !uuid.test(measurementId)) {
    fail(404, 'Medição não encontrada neste projeto.', 'PROJECT_MEASUREMENT_NOT_FOUND');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida para o contrato.', 'INVALID_PROJECT_CONTRACT_CUTOFF');
  }
  const { rows: [report] } = await db.query(`WITH cutoff AS (${cutoffAtEndOfDay('$6')}), scoped AS (
    SELECT ${measurementAtCutoff} FROM erp_project_measurement CROSS JOIN cutoff
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4
      AND (cutoff.ends_at IS NULL OR created_at < cutoff.ends_at)
  ), measurement AS (
    SELECT ${measurementColumns} FROM scoped
  ) SELECT to_jsonb(measurement) AS measurement,
    jsonb_build_object('id', contract.id, 'reference', contract.reference, 'currency', contract.currency,
      'agreedMinor', contract.agreed_minor::text) AS contract,
    jsonb_build_object('id', milestone.id, 'name', milestone.name, 'dueDate', to_char(milestone.due_date, 'YYYY-MM-DD')) AS milestone,
    ARRAY(SELECT jsonb_build_object('id', billing.id, 'reference', billing.reference,
      'status', CASE WHEN billing.reviewed_at >= cutoff.ends_at THEN 'PENDING' ELSE billing.status END)
      FROM erp_project_billing billing WHERE billing.company_id = $1 AND billing.branch_id = $2
        AND billing.project_id = $3 AND billing.measurement_id = measurement.id
        AND (cutoff.ends_at IS NULL OR billing.created_at < cutoff.ends_at)
      ORDER BY billing.created_at DESC, billing.id DESC LIMIT $5) AS billings
    FROM measurement JOIN erp_project_contract contract ON contract.id = measurement."contractId"
    JOIN erp_project_milestone milestone ON milestone.id = measurement."milestoneId"
    CROSS JOIN cutoff`, [...keys, measurementId, pageSize + 1, asOf ?? null]);
  if (!report) fail(404, 'Medição não encontrada neste projeto.', 'PROJECT_MEASUREMENT_NOT_FOUND');
  const { billings, ...dossier } = report;
  return { schemaVersion: 1, projectId: projectId.toLowerCase(), ...dossier,
    ...(asOf === undefined ? {} : { asOf }),
    ...(reviewAction === '1' ? { reviewAction: describeMeasurementReview(actor, dossier.measurement, asOf) } : {}),
    billings: billings.slice(0, pageSize), billingsTruncated: billings.length > pageSize };
}

export async function createProjectContract(client, actor, projectId, { reference, agreedMinor, reason, customerId } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  const document = requiredText(reference, 'a referência do contrato', 120);
  const agreed = positiveMinor(agreedMinor);
  const justification = requiredText(reason, 'a justificativa', 400);
  const { currency } = await findProject(client, keys);
  const customer = customerId === undefined ? null : await findActiveCustomer(client, actor, customerId);
  const { rowCount } = await client.query(`INSERT INTO erp_project_contract
    (id, company_id, branch_id, project_id, currency, reference, agreed_minor, reason, created_by, customer_id, customer_name, customer_version)
    VALUES ($4,$1,$2,$3,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
  [...keys, randomUUID(), currency, document, agreed, justification, actor.id,
    customer?.id ?? null, customer?.name ?? null, customer?.version ?? null]);
  if (!rowCount) fail(409, 'Já existe contrato para este projeto ou com a referência informada.', 'PROJECT_CONTRACT_CONFLICT');
  return getContract(client, keys);
}

export async function linkProjectContractCustomer(client, actor, projectId, { customerId, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  const justification = requiredText(reason, 'a justificativa do aditamento', 400);
  await findProject(client, keys);
  const { rows: [contract] } = await client.query(`SELECT contract.id,
    coalesce(contract.customer_id, amendment.customer_id) AS "customerId"
    FROM erp_project_contract contract ${contractCustomerAmendmentJoin}
    WHERE contract.company_id = $1 AND contract.branch_id = $2 AND contract.project_id = $3`, keys);
  if (!contract) fail(409, 'Registre o contrato antes de vincular o tomador.', 'PROJECT_CONTRACT_REQUIRED');
  const alreadyLinked = () => fail(409, 'O contrato já tem um tomador vinculado.', 'PROJECT_CONTRACT_CUSTOMER_ALREADY_LINKED');
  if (contract.customerId) alreadyLinked();
  const customer = await findActiveCustomer(client, actor, customerId);
  const { rowCount } = await client.query(`INSERT INTO erp_project_contract_customer_amendment
    (company_id, branch_id, project_id, contract_id, customer_id, customer_name, customer_version, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (contract_id) DO NOTHING`,
  [...keys, contract.id, customer.id, customer.name, customer.version, justification, actor.id]);
  if (!rowCount) alreadyLinked();
  return getContract(client, keys);
}

export async function createProjectMeasurement(client, actor, projectId, { milestoneId, reference, measuredOn, amountMinor, evidenceReference, reason } = {}) {
  const keys = scope(actor, projectId, ['project_manager']);
  if (typeof milestoneId !== 'string' || !uuid.test(milestoneId) || !isBusinessDate(measuredOn)) {
    fail(400, 'Informe um marco e uma data válida para a medição.', 'INVALID_PROJECT_MEASUREMENT_INPUT');
  }
  const document = requiredText(reference, 'a referência da medição', 120);
  const amount = positiveMinor(amountMinor);
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const justification = requiredText(reason, 'a justificativa', 400);
  const { dueDate } = await findProject(client, keys);
  if (measuredOn > dueDate) fail(422, 'A data de medição deve respeitar o prazo do projeto.', 'PROJECT_MEASUREMENT_AFTER_DUE_DATE');
  const { rowCount: eligibleMilestone } = await client.query(`SELECT id FROM erp_project_milestone
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4`, [...keys, milestoneId]);
  if (!eligibleMilestone) fail(404, 'Marco não encontrado neste projeto.', 'PROJECT_MILESTONE_NOT_FOUND');
  const { rowCount: locked } = await client.query(`SELECT id FROM erp_project_contract
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 FOR UPDATE`, keys);
  if (!locked) fail(409, 'Registre o contrato antes de incluir uma medição.', 'PROJECT_CONTRACT_REQUIRED');

  // Read the cumulative balance after obtaining the lock and a new READ COMMITTED snapshot.
  const contract = await getContract(client, keys);
  if (BigInt(amount) > BigInt(contract.availableMinor)) {
    fail(409, 'A medição excede o saldo do contrato considerando as medições já registradas.', 'PROJECT_MEASUREMENT_EXCEEDS_CONTRACT');
  }
  const { rows: [measurement] } = await client.query(`INSERT INTO erp_project_measurement
    (id, company_id, branch_id, project_id, contract_id, milestone_id, reference, measured_on, amount_minor, evidence_reference, reason, created_by)
    VALUES ($4,$1,$2,$3,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING ${measurementColumns}`,
  [...keys, randomUUID(), contract.id, milestoneId, document, measuredOn, amount, evidence, justification, actor.id]);
  if (!measurement) fail(409, 'Já existe medição com essa referência no contrato.', 'PROJECT_MEASUREMENT_CONFLICT');
  return measurement;
}

export async function reviewProjectMeasurement(client, actor, projectId, measurementId, { decision, reason } = {}) {
  const keys = scope(actor, projectId, ['controller']);
  if (typeof measurementId !== 'string' || !uuid.test(measurementId)) fail(404, 'Medição não encontrada neste projeto.', 'PROJECT_MEASUREMENT_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição da medição.', 'INVALID_PROJECT_MEASUREMENT_DECISION');
  const justification = requiredText(reason, 'a justificativa da revisão', 400);
  const { rows: [record] } = await client.query(`SELECT ${measurementColumns} FROM erp_project_measurement
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4 FOR UPDATE`, [...keys, measurementId]);
  if (!record) fail(404, 'Medição não encontrada neste projeto.', 'PROJECT_MEASUREMENT_NOT_FOUND');
  const blocker = measurementReviewBlocker(actor, record);
  if (blocker === 'PROJECT_MEASUREMENT_SEGREGATION') fail(403, 'A revisão exige pessoa distinta de quem registrou a medição.', blocker);
  if (blocker === 'PROJECT_MEASUREMENT_ALREADY_REVIEWED') fail(409, 'A medição já foi revisada.', blocker);
  const { rows: [reviewed] } = await client.query(`UPDATE erp_project_measurement
    SET status = $5, reviewed_by = $6, reviewed_at = clock_timestamp(), review_reason = $7
    WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4 RETURNING ${measurementColumns}`,
  [...keys, measurementId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification]);
  return reviewed;
}
