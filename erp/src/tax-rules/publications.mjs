import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = ['tax_rule_maker', 'tax_rule_checker', 'controller', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pageSize = 100;
const statuses = new Set(['PENDING', 'CONFIRMED', 'REJECTED']);
const utcDayEnd = parameter => `((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC')`;
const publicationStatus = cutoffEnd => cutoffEnd
  ? `CASE WHEN publication.reviewed_at >= ${cutoffEnd} THEN 'PENDING' ELSE publication.status END`
  : 'publication.status';

function validateCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'TAX_CATALOG_PUBLICATION_INVALID_CUTOFF');
  }
}

function validateReviewAction(reviewAction) {
  if (reviewAction !== undefined && reviewAction !== '1') {
    fail(400, 'Use reviewAction=1 para consultar a opção de revisão da publicação.', 'INVALID_TAX_CATALOG_PUBLICATION_REVIEW_ACTION');
  }
}

function publicationReviewBlocker(actor, record, asOf) {
  if (asOf !== undefined) return 'TAX_CATALOG_PUBLICATION_HISTORICAL_READ_ONLY';
  if (actor.role !== 'tax_rule_checker') return 'TAX_CATALOG_PUBLICATION_DENIED';
  if (record.createdBy === actor.id) return 'TAX_CATALOG_PUBLICATION_SEGREGATION';
  return record.status === 'PENDING' ? null : 'TAX_CATALOG_PUBLICATION_ALREADY_REVIEWED';
}

function withReviewAction(actor, publication, reviewAction, asOf) {
  if (reviewAction === undefined) return publication;
  const blocker = publicationReviewBlocker(actor, publication, asOf);
  return { ...publication, reviewAction: { allowed: blocker === null, blocker } };
}

function publicationProjection(cutoffEnd) {
  const reviewField = field => cutoffEnd
    ? `CASE WHEN publication.reviewed_at >= ${cutoffEnd} THEN NULL ELSE publication.${field} END`
    : `publication.${field}`;
  return `SELECT publication.id, publication.rule_version_id AS "ruleVersionId", version.rule_key AS "ruleKey",
    version.version, rule.jurisdiction, version.source_reference AS "sourceReference", publication.environment,
    publication.regulatory_change_id AS "regulatoryChangeId", publication.reference,
    publication.evidence_reference AS "evidenceReference", publication.reason, ${publicationStatus(cutoffEnd)} AS status,
    publication.created_by AS "createdBy", publication.created_at AS "createdAt", ${reviewField('reviewed_by')} AS "reviewedBy",
    ${reviewField('reviewed_at')} AS "reviewedAt", ${reviewField('review_reason')} AS "reviewReason"
  FROM erp_tax_catalog_publication publication
  JOIN erp_tax_rule_version version ON version.id = publication.rule_version_id AND version.company_id = publication.company_id
  JOIN erp_tax_rule rule ON rule.company_id = version.company_id AND rule.rule_key = version.rule_key
  WHERE publication.company_id = $1 AND publication.branch_id = $2`;
}

function scope(actor, allowed = roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !allowed.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à publicação do catálogo de testes.', 'TAX_CATALOG_PUBLICATION_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) {
    fail(400, 'Informe um identificador válido para a publicação.', 'INVALID_TAX_CATALOG_PUBLICATION');
  }
  return value;
}

function text(value, label, max) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max || /[\u0000-\u001f\u007f]/.test(normalized)) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_TAX_CATALOG_PUBLICATION');
  }
  return normalized;
}

function inputFields(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    fail(400, 'Use os campos do registro de publicação em ambiente de testes.', 'INVALID_TAX_CATALOG_PUBLICATION');
  }
}

async function findPublication(db, scopeKeys, id, lock = false) {
  const { rows: [publication] } = await db.query(`${publicationProjection()} AND publication.id = $3${lock ? ' FOR UPDATE OF publication' : ''}`, [...scopeKeys, id]);
  if (!publication) fail(404, 'Publicação não encontrada nesta filial.', 'TAX_CATALOG_PUBLICATION_NOT_FOUND');
  return publication;
}

async function readTaxCatalogPublications(db, actor, {
  ruleVersionId, status, regulatoryChangeId, reference, cursor, limit, asOf, reviewedFrom, reviewedTo, reviewAction, summary,
} = {}) {
  const params = scope(actor);
  const version = ruleVersionId === undefined ? null : identifier(ruleVersionId).toLowerCase();
  const change = regulatoryChangeId === undefined ? undefined : identifier(regulatoryChangeId).toLowerCase();
  const term = reference === undefined ? undefined : text(reference, 'o trecho da referência da publicação', 120);
  const after = cursor === undefined ? undefined : identifier(cursor).toLowerCase();
  const requestedSize = limit === undefined ? pageSize : limit;
  const size = typeof requestedSize === 'string' && /^[1-9]\d{0,2}$/.test(requestedSize) ? Number(requestedSize) : requestedSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 publicações.', 'TAX_CATALOG_PUBLICATION_INVALID_LIMIT');
  }
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar as publicações.', 'TAX_CATALOG_PUBLICATION_INVALID_STATUS');
  }
  validateCutoff(asOf);
  validateReviewAction(reviewAction);
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar as contagens de publicação.', 'TAX_CATALOG_PUBLICATION_INVALID_SUMMARY');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de datas do parecer em UTC.', 'TAX_CATALOG_PUBLICATION_INVALID_REVIEW_RANGE');
  }
  const cutoffEnd = utcDayEnd('$9');
  const cutoff = asOf && cutoffEnd;
  const { rows } = await db.query(`WITH scoped AS NOT MATERIALIZED (
    ${publicationProjection(cutoff)} AND ($3::uuid IS NULL OR publication.rule_version_id = $3)
    AND ($4::text IS NULL OR (${publicationStatus(cutoff)}) = $4)
    AND ($6::uuid IS NULL OR publication.regulatory_change_id = $6)
    AND ($7::text IS NULL OR strpos(lower(publication.reference), lower($7)) > 0)
    AND ($9::date IS NULL OR publication.created_at < ${cutoffEnd})
    AND ($10::date IS NULL OR publication.reviewed_at >= ($10::date::timestamp AT TIME ZONE 'UTC'))
    AND ($11::date IS NULL OR publication.reviewed_at < (($11::date + 1)::timestamp AT TIME ZONE 'UTC'))
    AND (($10::date IS NULL AND $11::date IS NULL) OR $9::date IS NULL OR publication.reviewed_at < ${cutoffEnd})
  ), page AS (
    SELECT * FROM scoped WHERE ($8::uuid IS NULL OR ("createdAt", id) < (
      SELECT anchor.created_at, anchor.id FROM erp_tax_catalog_publication anchor
      WHERE anchor.company_id = $1 AND anchor.branch_id = $2 AND anchor.id = $8
        ${asOf ? `AND anchor.created_at < ${cutoffEnd}` : ''}
    ))
    ORDER BY "createdAt" DESC, id DESC LIMIT $5
  )
  SELECT page.*, totals.summary FROM (
    SELECT CASE WHEN $12::boolean THEN (
      SELECT jsonb_build_object('total', count(*)::text,
        'pending', (count(*) FILTER (WHERE status = 'PENDING'))::text,
        'confirmed', (count(*) FILTER (WHERE status = 'CONFIRMED'))::text,
        'rejected', (count(*) FILTER (WHERE status = 'REJECTED'))::text)
      FROM scoped
    ) END AS summary
  ) totals LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`, [
    ...params, version, status ?? null, size + 1, change ?? null, term ?? null, after ?? null,
    asOf ?? null, reviewedFrom ?? null, reviewedTo ?? null, summary === '1',
  ]);
  const filters = { ruleVersionId: version,
    ...Object.fromEntries(Object.entries({ status, regulatoryChangeId: change, reference: term, cursor: after, asOf, reviewedFrom, reviewedTo, reviewAction, summary,
      limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  const publications = rows[0].id === null ? [] : rows.slice(0, size)
    .map(({ summary: _summary, ...publication }) => withReviewAction(actor, publication, reviewAction, asOf));
  const truncated = rows.length > size;
  return { filters, registry: { publications, truncated, ...(truncated ? { nextCursor: publications.at(-1).id } : {}),
    ...(summary === '1' ? { summary: rows[0].summary } : {}) } };
}

export async function listTaxCatalogPublications(db, actor, selection) {
  return (await readTaxCatalogPublications(db, actor, selection)).registry;
}

export async function exportTaxCatalogPublications(db, actor, selection) {
  const { filters, registry } = await readTaxCatalogPublications(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

export async function exportTaxCatalogPublicationDossier(db, actor, id, { asOf, reviewAction } = {}) {
  const scopeKeys = scope(actor);
  validateCutoff(asOf);
  validateReviewAction(reviewAction);
  const params = [...scopeKeys, identifier(id)];
  const cutoffEnd = asOf && utcDayEnd('$4');
  if (cutoffEnd) params.push(asOf);
  // A linked change has already been approved. Its only subsequent transition records activation.
  const linkedStatus = cutoffEnd ? `CASE WHEN change.status = 'ACTIVATION_RECORDED' AND EXISTS (
    SELECT 1 FROM erp_regulatory_change_event event
    WHERE event.change_id = change.id AND event.action = 'record_activation' AND event.occurred_at >= ${cutoffEnd}
  ) THEN 'APPROVED' ELSE change.status END` : 'change.status';
  const { rows: [record] } = await db.query(`WITH selected AS (${publicationProjection(cutoffEnd)} AND publication.id = $3
      ${cutoffEnd ? `AND publication.created_at < ${cutoffEnd}` : ''})
    SELECT selected.*, (SELECT jsonb_build_object('id', change.id, 'title', change.title, 'jurisdiction', change.jurisdiction,
      'effectiveDate', to_char(change.effective_date, 'YYYY-MM-DD'), 'status', ${linkedStatus})
      FROM erp_regulatory_change change WHERE change.id = selected."regulatoryChangeId"
        AND change.company_id = $1 AND change.branch_id = $2) AS "linkedRegulatoryChange"
    FROM selected`, params);
  if (!record) fail(404, 'Publicação não encontrada nesta filial.', 'TAX_CATALOG_PUBLICATION_NOT_FOUND');
  const { linkedRegulatoryChange, ...publication } = record;
  return { schemaVersion: 1, ...(asOf === undefined ? {} : { asOf }),
    publication: withReviewAction(actor, publication, reviewAction, asOf), linkedRegulatoryChange };
}

export async function createTaxCatalogPublication(client, actor, input) {
  const params = scope(actor, ['tax_rule_maker']);
  inputFields(input, ['ruleVersionId', 'regulatoryChangeId', 'reference', 'evidenceReference', 'reason']);
  const versionId = identifier(input.ruleVersionId);
  const changeId = input.regulatoryChangeId == null ? null : identifier(input.regulatoryChangeId);
  const reference = text(input.reference, 'a referência da publicação', 120);
  const evidence = text(input.evidenceReference, 'a referência da evidência', 160);
  const reason = text(input.reason, 'a justificativa', 400);
  const { rows: [version] } = await client.query(`SELECT version.status, version.source_kind, version.environment, rule.jurisdiction
    FROM erp_tax_rule_version version JOIN erp_tax_rule rule USING (company_id, rule_key)
    WHERE version.company_id = $1 AND version.id = $2 FOR SHARE OF version`, [actor.companyId, versionId]);
  if (!version) fail(404, 'Versão de regra não encontrada.', 'TAX_RULE_VERSION_NOT_FOUND');
  if (version.status !== 'APPROVED' || version.source_kind !== 'synthetic' || version.environment !== 'sandbox') {
    fail(409, 'A publicação exige uma versão sintética aprovada para testes.', 'TAX_CATALOG_RULE_NOT_ELIGIBLE');
  }
  if (changeId) {
    const { rows: [change] } = await client.query(`SELECT status, jurisdiction FROM erp_regulatory_change
      WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE`, [...params, changeId]);
    if (!change) fail(404, 'Mudança regulatória não encontrada nesta filial.', 'REGULATORY_CHANGE_NOT_FOUND');
    if (!['APPROVED', 'ACTIVATION_RECORDED'].includes(change.status) || change.jurisdiction !== version.jurisdiction) {
      fail(409, 'Vincule uma mudança aprovada da mesma jurisdição da regra.', 'TAX_CATALOG_REGULATORY_CHANGE_INELIGIBLE');
    }
  }
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_tax_catalog_publication
    (id, company_id, branch_id, rule_version_id, regulatory_change_id, reference, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
  [id, ...params, versionId, changeId, reference, evidence, reason, actor.id]);
  if (!rowCount) fail(409, 'Já existe uma publicação vigente, pendente ou com a mesma referência.', 'TAX_CATALOG_PUBLICATION_CONFLICT');
  return findPublication(client, params, id);
}

export async function reviewTaxCatalogPublication(client, actor, id, input) {
  const params = scope(actor, ['tax_rule_checker']);
  inputFields(input, ['decision', 'reason']);
  if (!['confirm', 'reject'].includes(input.decision)) fail(400, 'Informe confirmação ou rejeição.', 'INVALID_TAX_CATALOG_REVIEW');
  const reason = text(input.reason, 'a justificativa da revisão', 400);
  const record = await findPublication(client, params, identifier(id), true);
  const blocker = publicationReviewBlocker(actor, record);
  if (blocker === 'TAX_CATALOG_PUBLICATION_SEGREGATION') fail(403, 'A publicação exige revisão independente.', blocker);
  if (blocker === 'TAX_CATALOG_PUBLICATION_ALREADY_REVIEWED') fail(409, 'A publicação já foi revisada.', blocker);
  await client.query(`UPDATE erp_tax_catalog_publication SET status = $4, reviewed_by = $5,
      reviewed_at = GREATEST(clock_timestamp(), created_at), review_reason = $6
    WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
  [...params, id, input.decision === 'confirm' ? 'CONFIRMED' : 'REJECTED', actor.id, reason]);
  return findPublication(client, params, id);
}
