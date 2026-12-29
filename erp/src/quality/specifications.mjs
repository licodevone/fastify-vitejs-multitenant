import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const skuFormat = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuidFormat = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const readRoles = ['quality_inspector', 'quality_manager', 'quality_operator'];
const statuses = ['DRAFT', 'ACTIVE', 'RETIRED'];
const pageSize = 100;
const fields = `id, sku, revision, min_sample_quantity AS "minSampleQuantity", max_defective_quantity AS "maxDefectiveQuantity",
  created_by AS "createdBy", created_at AS "createdAt", creation_reason AS "creationReason",
  activated_by AS "activatedBy", activated_at AS "activatedAt", activation_reason AS "activationReason",
  retired_by AS "retiredBy", retired_at AS "retiredAt", retirement_reason AS "retirementReason"`;

function authorize(actor, roles = readRoles) {
  if (!roles.includes(actor?.role) || !actor?.id || !actor?.companyId || !actor?.branchId) {
    fail(403, 'Perfil sem acesso às especificações de qualidade.', 'QUALITY_SPECIFICATION_ACCESS_DENIED');
  }
}

function validateSku(sku) {
  if (typeof sku !== 'string' || !skuFormat.test(sku)) fail(400, 'Informe um SKU válido.', 'INVALID_QUALITY_SPECIFICATION_SKU');
  return sku;
}

function reasonText(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa com até 400 caracteres.', 'INVALID_QUALITY_SPECIFICATION_REASON');
  }
  return reason.trim();
}

function expose(row) {
  return { ...row, minSampleQuantity: Number(row.minSampleQuantity), maxDefectiveQuantity: Number(row.maxDefectiveQuantity) };
}

function scope(actor, sku) {
  return [actor.companyId, actor.branchId, sku];
}

async function lockSpecificationScope(client, scope) {
  await client.query('SELECT pg_advisory_xact_lock(115180, hashtext($1))', ['quality-specification:' + JSON.stringify(scope)]);
}

function requestedRevision(revision) {
  if (revision === undefined) return undefined;
  const value = typeof revision === 'string' && /^[1-9][0-9]{0,9}$/.test(revision) && revision.trim() === revision
    ? Number(revision) : revision;
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
    fail(400, 'Informe um número inteiro de revisão entre 1 e 2147483647.', 'INVALID_QUALITY_SPECIFICATION_REVISION');
  }
  return value;
}

export async function listQualitySpecifications(db, actor, { sku, status, revision, cursor, limit = pageSize, asOf, summary } = {}) {
  authorize(actor);
  const selectedRevision = requestedRevision(revision);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_QUALITY_SPECIFICATION_CUTOFF');
  }
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe uma situação válida para as especificações.', 'INVALID_QUALITY_SPECIFICATION_STATUS');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar os totais das especificações.', 'INVALID_QUALITY_SPECIFICATION_SUMMARY');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuidFormat.test(cursor))) {
    fail(400, 'Informe um cursor válido para as especificações.', 'INVALID_QUALITY_SPECIFICATION_CURSOR');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 especificações.', 'INVALID_QUALITY_SPECIFICATION_LIMIT');
  }
  const { rows: [report] } = await db.query(
    `WITH cutoff AS (
      SELECT ($7::date + 1)::timestamp AT TIME ZONE 'UTC' AS until
    ), anchor AS (
      SELECT created_at, id FROM erp_quality_specification CROSS JOIN cutoff
      WHERE company_id = $1 AND branch_id = $2 AND id = $5 AND (until IS NULL OR created_at < until)
    ), scoped AS NOT MATERIALIZED (
      SELECT ${fields}, historical.status
      FROM erp_quality_specification AS specification CROSS JOIN cutoff
      CROSS JOIN LATERAL (SELECT CASE WHEN until IS NULL THEN specification.status
        WHEN retired_at < until THEN 'RETIRED' WHEN activated_at < until THEN 'ACTIVE' ELSE 'DRAFT' END AS status) historical
      WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR sku = $3)
        AND (until IS NULL OR created_at < until)
        AND ($4::text IS NULL OR historical.status = $4)
        AND ($9::integer IS NULL OR revision = $9)
    ), page AS (
      SELECT * FROM scoped WHERE ($5::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor))
      ORDER BY "createdAt" DESC, id DESC LIMIT $6
    )
    SELECT ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      coalesce((SELECT jsonb_agg(page ORDER BY "createdAt" DESC, id DESC) FROM page), '[]') AS specifications,
      CASE WHEN $8::boolean THEN (SELECT jsonb_build_object('total', count(*)::text,
        'draft', (count(*) FILTER (WHERE status = 'DRAFT'))::text,
        'active', (count(*) FILTER (WHERE status = 'ACTIVE'))::text,
        'retired', (count(*) FILTER (WHERE status = 'RETIRED'))::text)
      FROM scoped) END AS summary`,
    [...scope(actor, sku === undefined ? null : validateSku(sku)), status ?? null, cursor ?? null, size + 1, asOf ?? null,
      summary === '1', selectedRevision ?? null],
  );
  if (!report.cursorFound) fail(400, 'Use um cursor de especificação desta filial.', 'INVALID_QUALITY_SPECIFICATION_CURSOR');
  const specifications = report.specifications.slice(0, size).map(row => {
    const activated = row.status !== 'DRAFT';
    const retired = row.status === 'RETIRED';
    return expose({
      ...row, createdAt: new Date(row.createdAt),
      activatedAt: activated ? new Date(row.activatedAt) : null,
      activatedBy: activated ? row.activatedBy : null, activationReason: activated ? row.activationReason : null,
      retiredAt: retired ? new Date(row.retiredAt) : null,
      retiredBy: retired ? row.retiredBy : null, retirementReason: retired ? row.retirementReason : null,
    });
  });
  const truncated = report.specifications.length > size;
  return { specifications, truncated, ...(truncated ? { nextCursor: specifications.at(-1).id } : {}),
    ...(summary === '1' ? { summary: report.summary } : {}) };
}

export async function exportQualitySpecifications(db, actor, { sku, status, revision, cursor, limit, asOf, summary } = {}) {
  const registry = await listQualitySpecifications(db, actor, { sku, status, revision, cursor, limit, asOf, summary });
  const filters = { sku: sku ?? null,
    ...Object.fromEntries(Object.entries({ status, asOf, summary, revision: revision === undefined ? undefined : Number(revision),
      cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : Number(limit) })
      .filter(([, value]) => value !== undefined)) };
  return { schemaVersion: 1, filters, ...registry };
}

export async function readQualitySpecificationDossier(db, actor, id) {
  authorize(actor);
  if (typeof id !== 'string' || id.length !== 36 || !uuidFormat.test(id)) {
    fail(400, 'Identificador de especificação inválido.', 'INVALID_QUALITY_SPECIFICATION_ID');
  }
  const { rows: [report] } = await db.query(`WITH selected AS (
    SELECT ${fields}, status FROM erp_quality_specification WHERE company_id = $1 AND branch_id = $2 AND id = $3
  ) SELECT to_jsonb(selected) AS specification, to_jsonb(previous) AS "previousRevision", to_jsonb(usage) AS usage
    FROM selected LEFT JOIN LATERAL (
      SELECT id, revision, min_sample_quantity AS "minSampleQuantity", max_defective_quantity AS "maxDefectiveQuantity"
      FROM erp_quality_specification WHERE company_id = $1 AND branch_id = $2 AND sku = selected.sku AND revision < selected.revision
      ORDER BY revision DESC LIMIT 1
    ) previous ON true CROSS JOIN LATERAL (
      SELECT count(*)::text AS "inspectionCount", (count(*) FILTER (WHERE result = 'FAIL'))::text AS "failureCount",
        coalesce(sum(inspected_quantity), 0)::text AS "inspectedQuantity", coalesce(sum(defective_quantity), 0)::text AS "defectiveQuantity"
      FROM erp_quality_inspection WHERE company_id = $1 AND branch_id = $2 AND sku = selected.sku AND specification_id = $3
    ) usage`, [actor.companyId, actor.branchId, id]);
  if (!report) fail(404, 'Especificação não encontrada nesta filial.', 'QUALITY_SPECIFICATION_NOT_FOUND');
  const specification = expose(report.specification);
  const previousRevision = report.previousRevision ? expose(report.previousRevision) : null;
  const variation = previousRevision ? {
    minSampleQuantity: specification.minSampleQuantity - previousRevision.minSampleQuantity,
    maxDefectiveQuantity: specification.maxDefectiveQuantity - previousRevision.maxDefectiveQuantity,
  } : null;
  return { schemaVersion: 1, specification, previousRevision, variation, usage: report.usage };
}

export async function createQualitySpecification(client, actor, payload) {
  authorize(actor, ['quality_inspector']);
  const { minSampleQuantity, maxDefectiveQuantity } = payload;
  const target = scope(actor, validateSku(payload.sku));
  const reason = reasonText(payload.reason);
  if (Object.keys(payload).some(key => !['sku', 'minSampleQuantity', 'maxDefectiveQuantity', 'reason'].includes(key)) ||
      !Number.isSafeInteger(minSampleQuantity) || minSampleQuantity < 1 ||
      !Number.isSafeInteger(maxDefectiveQuantity) || maxDefectiveQuantity < 0 || maxDefectiveQuantity >= minSampleQuantity) {
    fail(400, 'Informe critérios inteiros com tolerância menor que a amostra mínima.', 'INVALID_QUALITY_SPECIFICATION_CRITERIA');
  }
  await lockSpecificationScope(client, target);
  const { rowCount } = await client.query(
    'SELECT 1 FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR SHARE', [actor.companyId, payload.sku],
  );
  if (!rowCount) fail(404, 'Produto ativo não encontrado na empresa.', 'QUALITY_SPECIFICATION_PRODUCT_NOT_FOUND');
  const { rows: [row] } = await client.query(
    `INSERT INTO erp_quality_specification
        (company_id, branch_id, sku, id, revision, min_sample_quantity, max_defective_quantity, created_by, creation_reason)
     SELECT $1, $2, $3, $4, coalesce(max(revision), 0) + 1, $5, $6, $7, $8 FROM erp_quality_specification
     WHERE company_id = $1 AND branch_id = $2 AND sku = $3 RETURNING ${fields}, status`,
    [...target, randomUUID(), minSampleQuantity, maxDefectiveQuantity, actor.id, reason],
  );
  return expose(row);
}

export async function actOnQualitySpecification(client, actor, id, action, payload) {
  authorize(actor, ['quality_manager']);
  if (!['activate', 'retire'].includes(action)) fail(404, 'Ação de especificação não encontrada.', 'INVALID_QUALITY_SPECIFICATION_ACTION');
  if (typeof id !== 'string' || !uuidFormat.test(id)) fail(400, 'Identificador de especificação inválido.', 'INVALID_QUALITY_SPECIFICATION_ID');
  const reason = reasonText(payload.reason);
  const { rows: [identity] } = await client.query('SELECT sku FROM erp_quality_specification WHERE company_id = $1 AND branch_id = $2 AND id = $3',
    [actor.companyId, actor.branchId, id]);
  if (!identity) fail(404, 'Especificação não encontrada nesta filial.', 'QUALITY_SPECIFICATION_NOT_FOUND');
  const target = scope(actor, identity.sku);
  await lockSpecificationScope(client, target);
  const { rows: [current] } = await client.query(`SELECT ${fields}, status FROM erp_quality_specification WHERE id = $1`, [id]);
  if (current.status !== (action === 'activate' ? 'DRAFT' : 'ACTIVE')) {
    fail(409, 'Situação incompatível com a decisão sobre esta revisão.', 'QUALITY_SPECIFICATION_STATE_CONFLICT');
  }
  let replacementTime = null;
  if (action === 'activate') {
    if (current.createdBy === actor.id) fail(403, 'A ativação requer um revisor independente.', 'QUALITY_SPECIFICATION_INDEPENDENCE_REQUIRED');
    const { rowCount } = await client.query(
      `SELECT 1 FROM erp_quality_specification WHERE company_id = $1 AND branch_id = $2 AND sku = $3
       AND revision > $4 AND status <> 'DRAFT' LIMIT 1`, [...target, current.revision],
    );
    if (rowCount) fail(409, 'Uma revisão mais recente já esteve vigente.', 'QUALITY_SPECIFICATION_SUPERSEDED');
    const { rows: [previous] } = await client.query(
      `UPDATE erp_quality_specification
       SET status = 'RETIRED', retired_by = $4, retired_at = clock_timestamp(), retirement_reason = $5
       WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND status = 'ACTIVE' RETURNING retired_at::text`,
      [...target, actor.id, `Substituída pela revisão ${current.revision}.`],
    );
    replacementTime = previous?.retired_at ?? null;
  }
  const changes = action === 'activate'
    ? "status = 'ACTIVE', activated_by = $2, activated_at = coalesce($4::timestamptz, clock_timestamp()), activation_reason = $3"
    : "status = 'RETIRED', retired_by = $2, retired_at = coalesce($4::timestamptz, clock_timestamp()), retirement_reason = $3";
  const { rows: [saved] } = await client.query(
    `UPDATE erp_quality_specification SET ${changes} WHERE id = $1 RETURNING ${fields}, status`, [id, actor.id, reason, replacementTime],
  );
  return expose(saved);
}

export async function lockActiveQualitySpecification(client, actor, sku, id) {
  if (id !== undefined && (typeof id !== 'string' || !uuidFormat.test(id))) {
    fail(400, 'Identificador de especificação inválido.', 'INVALID_QUALITY_SPECIFICATION_ID');
  }
  const target = scope(actor, sku);
  await lockSpecificationScope(client, target);
  const { rows: [row] } = await client.query(
    `SELECT ${fields}, status FROM erp_quality_specification
     WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND status = 'ACTIVE'`, target,
  );
  if (id !== undefined && id.toLowerCase() !== row?.id) {
    fail(409, 'A especificação mudou ou não está vigente para o SKU. Atualize a ordem.', 'QUALITY_SPECIFICATION_NOT_ACTIVE');
  }
  return row ? expose(row) : null;
}
