import { randomUUID } from 'node:crypto';
import { normalizeBrazilianCnpj, isValidBrazilianCnpj } from '../localization/index.mjs';
import { isValidPortugueseNif, normalizePortugueseNif } from '../localization/portugal.mjs';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const skuFormat = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const partnerMetadataFields = 'id, tax_country AS "taxCountry", kind, active, version';
const partnerFields = `${partnerMetadataFields}, name, tax_id AS "taxId"`;
const productFields = 'sku, name, unit, active, version';
const auditSummaryQuery = `SELECT jsonb_build_object(
  'matched', (count(*) FILTER (WHERE "auditStatus" = 'MATCHED'))::text,
  'missing', (count(*) FILTER (WHERE "auditStatus" = 'MISSING'))::text,
  'divergent', (count(*) FILTER (WHERE "auditStatus" = 'DIVERGENT'))::text) FROM filtered`;
const auditDateRange = (from, to) => `AND (${from}::date IS NULL OR "auditRecordedAt" >= (${from}::date::timestamp AT TIME ZONE 'UTC'))
  AND (${to}::date IS NULL OR "auditRecordedAt" < ((${to}::date + 1)::timestamp AT TIME ZONE 'UTC'))`;
const auditAge = (minimum, maximum) => `CASE WHEN coalesce(${minimum}::integer, ${maximum}::integer) IS NOT NULL
  THEN floor(extract(epoch FROM (statement_timestamp() - change.occurred_at)) / 86400)::integer END`;

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_MASTER_DATA');
  }
  return value.trim().normalize('NFC');
}

function validateTaxId(value, country) {
  if (country === 'PT') {
    if (!isValidPortugueseNif(value)) fail(400, 'Informe um NIF português válido na verificação estrutural.', 'INVALID_NIF');
    return normalizePortugueseNif(value);
  }
  if (country !== 'BR') fail(400, 'O cadastro fiscal aceita Brasil ou Portugal.', 'INVALID_TAX_COUNTRY');
  if (!isValidBrazilianCnpj(value)) fail(400, 'Informe um CNPJ válido.', 'INVALID_CNPJ');
  return normalizeBrazilianCnpj(value);
}

function validateSku(value) {
  const sku = text(value, 'o SKU', 80);
  if (!skuFormat.test(sku)) fail(400, 'Use letras maiúsculas, dígitos e os separadores permitidos no SKU.', 'INVALID_SKU');
  return sku;
}

function kind(value) {
  if (!['supplier', 'customer', 'both'].includes(value)) fail(400, 'Informe o tipo do parceiro.', 'INVALID_PARTNER_KIND');
  return value;
}

export function normalizePartnerDraft(payload) {
  const taxCountry = payload.taxCountry ?? 'BR';
  return { name: text(payload.name, 'a razão social', 160), taxId: validateTaxId(payload.taxId, taxCountry), taxCountry, kind: kind(payload.kind) };
}

export function normalizeProductDraft(payload) {
  return { sku: validateSku(payload.sku), name: text(payload.name, 'o nome', 160), unit: text(payload.unit, 'a unidade', 12) };
}

function allowWrite(actor) {
  if (actor.role !== 'master_data') fail(403, 'Perfil sem permissão para alterar os cadastros.', 'MASTER_DATA_ACCESS_DENIED');
}

function revision(payload, previous) {
  if (payload.version !== previous.version) fail(409, 'O cadastro mudou. Recarregue os dados e tente novamente.', 'STALE_MASTER_DATA');
  if (Object.hasOwn(payload, 'active') && typeof payload.active !== 'boolean') {
    fail(400, 'Informe se o cadastro deve permanecer ativo.', 'INVALID_MASTER_DATA');
  }
}

async function audit(client, actor, entity, entityId, before, after) {
  await client.query(
    `INSERT INTO erp_master_change (company_id, entity, entity_id, version, actor_id, before_snapshot, after_snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actor.companyId, entity, entityId, after.version, actor.id, before, after],
  );
  return after;
}

function catalogActive(value) {
  if (value === undefined) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  fail(400, 'Informe uma situação válida para o cadastro.', 'INVALID_CATALOG_ACTIVE');
}

function catalogAuditAge(value) {
  return typeof value === 'string' && /^(0|[1-9]\d{0,4})$/.test(value) ? Number(value) : value;
}

function catalogAuditFilters({ auditCoverage, auditStatus, auditFrom, auditTo, minAuditAgeDays, maxAuditAgeDays }) {
  if (auditCoverage !== undefined && auditCoverage !== '1') {
    fail(400, 'Use auditCoverage=1 para incluir a cobertura da trilha.', 'INVALID_CATALOG_AUDIT_COVERAGE');
  }
  if (auditStatus !== undefined && !['MATCHED', 'MISSING', 'DIVERGENT'].includes(auditStatus)) {
    fail(400, 'Informe uma situação válida da trilha do cadastro.', 'INVALID_CATALOG_AUDIT_STATUS');
  }
  if ((auditFrom !== undefined && !isBusinessDate(auditFrom)) || (auditTo !== undefined && !isBusinessDate(auditTo))
    || (auditFrom !== undefined && auditTo !== undefined && auditFrom > auditTo)) {
    fail(400, 'Informe datas válidas em ordem crescente para o registro da trilha em UTC.', 'INVALID_CATALOG_AUDIT_WINDOW');
  }
  const minimum = catalogAuditAge(minAuditAgeDays);
  const maximum = catalogAuditAge(maxAuditAgeDays);
  if ([minimum, maximum].some(age => age !== undefined && (!Number.isInteger(age) || age < 0 || age > 36500))
    || (minimum !== undefined && maximum !== undefined && minimum > maximum)) {
    fail(400, 'Informe uma faixa de idade válida de 0 a 36500 dias completos para a trilha.', 'INVALID_CATALOG_AUDIT_AGE');
  }
  return { ...(auditCoverage === undefined ? {} : { auditCoverage }), ...(auditStatus === undefined ? {} : { auditStatus }),
    ...(auditFrom === undefined ? {} : { auditFrom }), ...(auditTo === undefined ? {} : { auditTo }),
    ...(minimum === undefined ? {} : { minAuditAgeDays: minimum }), ...(maximum === undefined ? {} : { maxAuditAgeDays: maximum }) };
}

function partnerRegistryFilters(cursor, { id, kind: partnerKind, taxCountry, active, name, limit, ...audit }) {
  if (cursor !== null && (typeof cursor !== 'string' || !uuid.test(cursor))) fail(400, 'Cursor inválido.', 'INVALID_CURSOR');
  if (id !== undefined && (typeof id !== 'string' || !uuid.test(id))) fail(400, 'Informe um UUID de parceiro válido.', 'INVALID_CATALOG_PARTNER_ID');
  if (taxCountry !== undefined && !['BR', 'PT'].includes(taxCountry)) fail(400, 'Informe um país fiscal válido.', 'INVALID_TAX_COUNTRY');
  if (typeof name === 'string' && name.includes('\0')) fail(400, 'Informe um trecho de nome válido.', 'INVALID_MASTER_DATA');
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (limit !== undefined && (!Number.isInteger(size) || size < 1 || size > 100)) {
    fail(400, 'Informe um limite de 1 a 100 parceiros.', 'INVALID_CATALOG_PARTNER_LIMIT');
  }
  return { cursor: cursor?.toLowerCase() ?? null, ...(id === undefined ? {} : { id: id.toLowerCase() }),
    ...(partnerKind === undefined ? {} : { kind: kind(partnerKind) }), ...(taxCountry === undefined ? {} : { taxCountry }),
    ...(active === undefined ? {} : { active: catalogActive(active) }),
    ...(name === undefined ? {} : { name: text(name, 'um trecho do nome', 160) }), ...(limit === undefined ? {} : { limit: size }),
    ...catalogAuditFilters(audit) };
}

async function readPartnerPage(pool, actor, {
  cursor, id, kind: partnerKind, taxCountry, active, name, limit, auditCoverage, auditStatus, auditFrom, auditTo, minAuditAgeDays, maxAuditAgeDays,
}, columns) {
  const size = limit ?? 100;
  const aged = minAuditAgeDays !== undefined || maxAuditAgeDays !== undefined;
  const dated = auditFrom !== undefined || auditTo !== undefined || aged;
  const includeAudit = auditCoverage === '1' || auditStatus !== undefined || dated;
  const counted = limit !== undefined || dated;
  const { rows } = await pool.query(
    `WITH selected AS NOT MATERIALIZED (
       SELECT ${columns}, company_id FROM erp_partner WHERE company_id = $1
         AND ($3::uuid IS NULL OR id = $3) AND ($4::text IS NULL OR kind = $4)
         AND ($5::text IS NULL OR tax_country = $5) AND ($6::boolean IS NULL OR active = $6)
         AND ($7::text IS NULL OR strpos(lower(name), lower($7)) > 0)
     ), checked AS NOT MATERIALIZED (
       SELECT p.*, change.occurred_at AS "auditRecordedAt", ${auditAge('$14', '$15')} AS "auditAgeDays",
         CASE WHEN $10::boolean THEN CASE WHEN change.id IS NULL THEN 'MISSING'
         WHEN change.after_snapshot @> jsonb_build_object('id', p.id, 'taxCountry', p."taxCountry",
           'kind', p.kind, 'active', p.active, 'version', p.version) THEN 'MATCHED' ELSE 'DIVERGENT' END END AS "auditStatus"
       FROM selected p LEFT JOIN erp_master_change change ON $10::boolean AND change.company_id = p.company_id
         AND change.entity = 'partner' AND change.entity_id = p.id::text AND change.version = p.version
     ), filtered AS NOT MATERIALIZED (
       SELECT * FROM checked WHERE ($11::text IS NULL OR "auditStatus" = $11) ${auditDateRange('$12', '$13')}
         AND ($14::integer IS NULL OR "auditAgeDays" >= $14)
         AND ($15::integer IS NULL OR "auditAgeDays" BETWEEN 0 AND $15)
     ), page AS (
       SELECT * FROM filtered WHERE $2::uuid IS NULL OR id > $2 ORDER BY id LIMIT $8
     ) SELECT page.*, counts.total, counts."auditSummary" FROM (
       SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
         CASE WHEN $10::boolean THEN (${auditSummaryQuery}) END AS "auditSummary"
     ) counts LEFT JOIN page ON true ORDER BY id`,
    [actor.companyId, cursor, id ?? null, partnerKind ?? null, taxCountry ?? null, active ?? null, name ?? null, size + 1,
      counted, includeAudit, auditStatus ?? null, auditFrom ?? null, auditTo ?? null, minAuditAgeDays ?? null, maxAuditAgeDays ?? null],
  );
  const partners = rows[0].id ? rows.slice(0, size).map(({ company_id, total, auditSummary, auditStatus, auditRecordedAt, auditAgeDays, ...partner }) =>
    ({ ...partner, ...(includeAudit ? { auditStatus } : {}), ...(dated ? { auditRecordedAt } : {}),
      ...(aged ? { auditAgeDays } : {}) })) : [];
  const nextCursor = rows.length > size ? partners.at(-1).id : null;
  return { partners, nextCursor, ...(includeAudit ? { auditSummary: rows[0].auditSummary } : {}),
    ...(counted ? { total: rows[0].total } : {}) };
}

export async function listPartners(pool, actor, cursor = null, selection = {}) {
  return readPartnerPage(pool, actor, partnerRegistryFilters(cursor, selection), partnerFields);
}

export async function exportPartnerRegistry(pool, actor, { cursor = null, ...selection } = {}) {
  const filters = partnerRegistryFilters(cursor, selection);
  const page = await readPartnerPage(pool, actor, filters, partnerMetadataFields);
  const { name, ...metadataFilters } = filters;
  return { schemaVersion: 1, filters: { ...metadataFilters, ...(name === undefined ? {} : { nameSearchApplied: true }) }, ...page };
}

function productRegistryFilters(cursor, { sku, name, active, unit, limit, ...audit }) {
  if (typeof name === 'string' && name.includes('\0')) fail(400, 'Informe um trecho de nome válido.', 'INVALID_MASTER_DATA');
  if (typeof unit === 'string' && unit.includes('\0')) fail(400, 'Informe uma unidade válida.', 'INVALID_MASTER_DATA');
  const auditFilters = catalogAuditFilters(audit);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (limit !== undefined && (!Number.isInteger(size) || size < 1 || size > 100)) {
    fail(400, 'Informe um limite de 1 a 100 produtos.', 'INVALID_CATALOG_PRODUCT_LIMIT');
  }
  return { cursor: cursor === null ? null : validateSku(cursor), ...(sku === undefined ? {} : { sku: validateSku(sku) }),
    ...(name === undefined ? {} : { name: text(name, 'um trecho do nome', 160) }),
    ...(active === undefined ? {} : { active: catalogActive(active) }),
    ...auditFilters,
    ...(unit === undefined ? {} : { unit: text(unit, 'a unidade', 12) }), ...(limit === undefined ? {} : { limit: size }) };
}

async function readProductPage(pool, actor, {
  cursor, sku, name, active, unit, limit, auditCoverage, auditStatus, auditFrom, auditTo, minAuditAgeDays, maxAuditAgeDays,
}) {
  const size = limit ?? 100;
  const aged = minAuditAgeDays !== undefined || maxAuditAgeDays !== undefined;
  const dated = auditFrom !== undefined || auditTo !== undefined || aged;
  const includeAudit = auditCoverage === '1' || auditStatus !== undefined || dated;
  const counted = limit !== undefined || dated;
  const { rows } = await pool.query(
    `WITH selected AS NOT MATERIALIZED (
       SELECT ${productFields}, company_id FROM erp_product WHERE company_id = $1
         AND ($3::text IS NULL OR sku = $3) AND ($4::text IS NULL OR strpos(lower(name), lower($4)) > 0)
         AND ($5::boolean IS NULL OR active = $5) AND ($6::text IS NULL OR lower(unit) = lower($6))
     ), checked AS NOT MATERIALIZED (
       SELECT p.sku, p.name, p.unit, p.active, p.version, change.occurred_at AS "auditRecordedAt",
         ${auditAge('$13', '$14')} AS "auditAgeDays",
         CASE WHEN $9::boolean THEN CASE WHEN change.id IS NULL THEN 'MISSING'
           WHEN change.after_snapshot @> jsonb_build_object('sku', p.sku, 'name', p.name, 'unit', p.unit,
             'active', p.active, 'version', p.version) THEN 'MATCHED' ELSE 'DIVERGENT' END END AS "auditStatus"
       FROM selected p LEFT JOIN erp_master_change change ON $9::boolean AND change.company_id = p.company_id
         AND change.entity = 'product' AND change.entity_id = p.sku AND change.version = p.version
     ), filtered AS NOT MATERIALIZED (
       SELECT * FROM checked WHERE ($10::text IS NULL OR "auditStatus" = $10) ${auditDateRange('$11', '$12')}
         AND ($13::integer IS NULL OR "auditAgeDays" >= $13)
         AND ($14::integer IS NULL OR "auditAgeDays" BETWEEN 0 AND $14)
     ), page AS (
       SELECT * FROM filtered WHERE $2::text IS NULL OR sku > $2 ORDER BY sku LIMIT $7
     ) SELECT page.*, counts.total, counts."auditSummary" FROM (
       SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
         CASE WHEN $9::boolean THEN (${auditSummaryQuery}) END AS "auditSummary"
     ) counts LEFT JOIN page ON true ORDER BY sku`,
    [actor.companyId, cursor, sku ?? null, name ?? null, active ?? null, unit ?? null, size + 1, counted,
      includeAudit, auditStatus ?? null, auditFrom ?? null, auditTo ?? null, minAuditAgeDays ?? null, maxAuditAgeDays ?? null],
  );
  const products = rows[0].sku ? rows.slice(0, size).map(({ total, auditSummary, auditStatus, auditRecordedAt, auditAgeDays, ...product }) =>
    ({ ...product, ...(includeAudit ? { auditStatus } : {}), ...(dated ? { auditRecordedAt } : {}),
      ...(aged ? { auditAgeDays } : {}) })) : [];
  return { products, nextCursor: rows.length > size ? products.at(-1).sku : null,
    ...(includeAudit ? { auditSummary: rows[0].auditSummary } : {}),
    ...(counted ? { total: rows[0].total } : {}) };
}

export async function listProducts(pool, actor, cursor = null, selection = {}) {
  return readProductPage(pool, actor, productRegistryFilters(cursor, selection));
}

export async function exportProductRegistry(pool, actor, { cursor = null, ...selection } = {}) {
  const filters = productRegistryFilters(cursor, selection);
  const page = await readProductPage(pool, actor, filters);
  return { schemaVersion: 1, filters, ...page };
}

function assertDossierAccess(actor) {
  if (!['master_data', 'controller'].includes(actor?.role) || !actor.companyId) {
    fail(403, 'Perfil sem permissão para consultar dossiês de cadastro.', 'MASTER_DATA_ACCESS_DENIED');
  }
}

const partnerSnapshot = column => `CASE WHEN ${column} IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object(
  'id', ${column}->'id', 'taxCountry', ${column}->'taxCountry', 'kind', ${column}->'kind',
  'active', ${column}->'active', 'version', ${column}->'version')) END`;

async function readDossier(db, companyId, entity, id, { asOf } = {}) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_MASTER_DATA_DOSSIER_CUTOFF');
  }
  const partner = entity === 'partner';
  const registry = partner ? `SELECT ${partnerMetadataFields} FROM erp_partner WHERE company_id = $1 AND id = $2::uuid`
    : `SELECT ${productFields} FROM erp_product WHERE company_id = $1 AND sku = $2`;
  const before = partner ? partnerSnapshot('before_snapshot') : 'before_snapshot';
  const after = partner ? partnerSnapshot('after_snapshot') : 'after_snapshot';
  const { rows: [row] } = await db.query(`WITH current_record AS (${registry}), history AS (
    SELECT version, actor_id, occurred_at, ${before} AS before_record, ${after} AS after_record
    FROM erp_master_change WHERE company_id = $1 AND entity = $3 AND entity_id = $4
      AND ($5::date IS NULL OR occurred_at < (($5::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ORDER BY version DESC LIMIT 101
  )
    SELECT CASE WHEN $5::date IS NULL THEN to_jsonb(current_record)
      ELSE (SELECT after_record FROM history ORDER BY version DESC LIMIT 1) END AS record, ARRAY(
      SELECT jsonb_build_object('version', version, 'actorId', actor_id, 'occurredAt', occurred_at,
        'before', before_record, 'after', after_record)
      FROM history ORDER BY version DESC
    ) AS history FROM current_record`, [companyId, id, entity, id, asOf ?? null]);
  if (!row && partner) fail(404, 'Parceiro não encontrado.', 'PARTNER_NOT_FOUND');
  if (!row) fail(404, 'Produto não encontrado.', 'PRODUCT_NOT_FOUND');
  if (!row.record) fail(404, 'Nenhuma versão registrada até a data de corte.', 'MASTER_DATA_CUTOFF_VERSION_NOT_FOUND');
  return { schemaVersion: 1, [entity]: row.record, history: row.history.slice(0, 100), historyTruncated: row.history.length > 100,
    ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportPartnerDossier(db, actor, id, selection) {
  assertDossierAccess(actor);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(404, 'Parceiro não encontrado.', 'PARTNER_NOT_FOUND');
  return readDossier(db, actor.companyId, 'partner', id.toLowerCase(), selection);
}

export async function exportProductDossier(db, actor, sku, selection) {
  assertDossierAccess(actor);
  return readDossier(db, actor.companyId, 'product', validateSku(sku), selection);
}

function readComparisonVersion(value, errorCode) {
  const version = typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && value === String(Number(value))
    ? Number(value) : value;
  if (!Number.isInteger(version) || version < 1 || version > 2147483647) {
    fail(400, 'Informe versões inteiras e positivas do cadastro.', errorCode);
  }
  return version;
}

async function readComparison(db, actor, entity, id, { fromVersion, toVersion } = {}) {
  const partner = entity === 'partner';
  const prefix = partner ? 'PARTNER' : 'PRODUCT';
  const invalidVersion = `INVALID_${prefix}_COMPARISON_VERSION`;
  const from = readComparisonVersion(fromVersion, invalidVersion);
  const to = readComparisonVersion(toVersion, invalidVersion);
  if (from >= to) fail(400, 'A versão inicial deve ser anterior à versão final.', invalidVersion);
  const registry = partner ? 'erp_partner WHERE company_id = $1 AND id = $2::uuid'
    : 'erp_product WHERE company_id = $1 AND sku = $2';
  const snapshot = partner ? partnerSnapshot('change.after_snapshot') : 'change.after_snapshot';
  const { rows: [row] } = await db.query(`WITH selected AS (
    SELECT change.version, ${snapshot} AS snapshot, change.occurred_at, change.after_snapshot->'name' AS name
    FROM erp_master_change change WHERE company_id = $1 AND entity = $3 AND entity_id = $4
      AND version IN ($5, $6)
  )
  SELECT version AS "currentVersion", ARRAY(
    SELECT jsonb_build_object('version', version, $3::text, snapshot, 'occurredAt', occurred_at)
    FROM selected ORDER BY version
  ) AS versions,
  (SELECT name FROM selected WHERE version = $5) IS DISTINCT FROM (SELECT name FROM selected WHERE version = $6) AS "nameChanged"
  FROM ${registry}`, [actor.companyId, id, entity, id, from, to]);
  if (!row) fail(404, partner ? 'Parceiro não encontrado.' : 'Produto não encontrado.', `${prefix}_NOT_FOUND`);
  if (row.versions.length !== 2) fail(404, 'Versão sem registro na trilha do cadastro.', `${prefix}_VERSION_NOT_FOUND`);
  const [before, after] = row.versions;
  const fields = partner ? ['taxCountry', 'kind', 'active'] : ['name', 'unit', 'active'];
  const changes = fields.filter(field => before[entity][field] !== after[entity][field])
    .map(field => ({ field, before: before[entity][field], after: after[entity][field] }));
  return { schemaVersion: 1, companyId: actor.companyId, [partner ? 'partnerId' : 'sku']: id,
    currentVersion: row.currentVersion, before, after, changes, ...(partner ? { nameChanged: row.nameChanged } : {}) };
}

export async function compareProductVersions(db, actor, value, selection) {
  assertDossierAccess(actor);
  return readComparison(db, actor, 'product', validateSku(value), selection);
}

export async function comparePartnerVersions(db, actor, id, selection) {
  assertDossierAccess(actor);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(404, 'Parceiro não encontrado.', 'PARTNER_NOT_FOUND');
  return readComparison(db, actor, 'partner', id.toLowerCase(), selection);
}

export async function createPartner(client, actor, payload) {
  allowWrite(actor);
  const { name, taxId, taxCountry, kind: partnerKind } = normalizePartnerDraft(payload);
  const { rows: [partner] } = await client.query(
    `INSERT INTO erp_partner (id, company_id, name, tax_id, tax_country, kind) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING
     RETURNING ${partnerFields}`,
    [randomUUID(), actor.companyId, name, taxId, taxCountry, partnerKind],
  );
  if (!partner) fail(409, 'Já existe um parceiro com este identificador fiscal na empresa.', 'DUPLICATE_PARTNER');
  return audit(client, actor, 'partner', partner.id, null, partner);
}

export async function revisePartner(client, actor, id, payload) {
  allowWrite(actor);
  if (!uuid.test(id)) fail(404, 'Parceiro não encontrado.', 'PARTNER_NOT_FOUND');
  const { rows: [previous] } = await client.query(
    `SELECT ${partnerFields} FROM erp_partner WHERE company_id = $1 AND id = $2 FOR UPDATE`, [actor.companyId, id],
  );
  if (!previous) fail(404, 'Parceiro não encontrado.', 'PARTNER_NOT_FOUND');
  revision(payload, previous);
  const { rows: [partner] } = await client.query(
    `UPDATE erp_partner SET name = $3, kind = $4, active = $5, version = version + 1, updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2 RETURNING ${partnerFields}`,
    [actor.companyId, id, text(payload.name ?? previous.name, 'a razão social', 160), kind(payload.kind ?? previous.kind), payload.active ?? previous.active],
  );
  return audit(client, actor, 'partner', id, previous, partner);
}

export async function createProduct(client, actor, payload) {
  allowWrite(actor);
  const { sku, name, unit } = normalizeProductDraft(payload);
  const { rows: [product] } = await client.query(
    `INSERT INTO erp_product (company_id, sku, name, unit) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING
     RETURNING ${productFields}`,
    [actor.companyId, sku, name, unit],
  );
  if (!product) fail(409, 'Já existe um produto com este SKU na empresa.', 'DUPLICATE_PRODUCT');
  return audit(client, actor, 'product', product.sku, null, product);
}

export async function reviseProduct(client, actor, sku, payload) {
  allowWrite(actor);
  sku = validateSku(sku);
  const { rows: [previous] } = await client.query(
    `SELECT ${productFields} FROM erp_product WHERE company_id = $1 AND sku = $2 FOR UPDATE`, [actor.companyId, sku],
  );
  if (!previous) fail(404, 'Produto não encontrado.', 'PRODUCT_NOT_FOUND');
  revision(payload, previous);
  const { rows: [product] } = await client.query(
    `UPDATE erp_product SET name = $3, active = $4, version = version + 1, updated_at = clock_timestamp()
     WHERE company_id = $1 AND sku = $2 RETURNING ${productFields}`,
    [actor.companyId, sku, text(payload.name ?? previous.name, 'o nome', 160), payload.active ?? previous.active],
  );
  return audit(client, actor, 'product', sku, previous, product);
}

export async function findActiveSupplier(client, actor, id) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400, 'Informe um fornecedor cadastrado válido.', 'INVALID_SUPPLIER_ID');
  const { rows: [partner] } = await client.query(
    `SELECT ${partnerFields} FROM erp_partner WHERE company_id = $1 AND id = $2 FOR SHARE`, [actor.companyId, id],
  );
  if (!partner) fail(404, 'Fornecedor não encontrado.', 'SUPPLIER_NOT_FOUND');
  if (!partner.active || partner.kind === 'customer') fail(409, 'O parceiro não está disponível como fornecedor.', 'INVALID_SUPPLIER');
  return { id: partner.id, name: partner.name, taxId: partner.taxId, taxCountry: partner.taxCountry, version: partner.version };
}

export async function findActiveCustomer(client, actor, id) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400, 'Informe um cliente cadastrado válido.', 'INVALID_CUSTOMER_ID');
  const { rows: [customer] } = await client.query(
    'SELECT id, name, version, active, kind FROM erp_partner WHERE company_id = $1 AND id = $2 FOR SHARE', [actor.companyId, id]);
  if (!customer) fail(404, 'Cliente não encontrado.', 'CUSTOMER_NOT_FOUND');
  if (!customer.active || customer.kind === 'supplier') fail(409, 'O parceiro não está ativo como cliente.', 'INVALID_CUSTOMER');
  return { id: customer.id, name: customer.name, version: customer.version };
}

export async function listActiveCustomers(db, actor, search = '', country = null) {
  if (!['sales', 'crm_agent', 'crm_manager', 'billing', 'project_manager'].includes(actor.role)) {
    fail(403, 'Perfil sem acesso à seleção de clientes.', 'CUSTOMER_ACCESS_DENIED');
  }
  if (typeof search !== 'string' || search.length > 160) fail(400, 'Informe uma busca de até 160 caracteres.', 'INVALID_CUSTOMER_SEARCH');
  const { rows } = await db.query(
    `SELECT id, name FROM erp_partner WHERE company_id = $1 AND active AND kind IN ('customer', 'both')
     AND ($2 = '' OR position(lower($2) IN lower(name)) > 0)
     AND ($3::text IS NULL OR tax_country = $3) ORDER BY name, id LIMIT 100`, [actor.companyId, search.trim(), country],
  );
  return rows;
}

export async function listActiveSuppliers(db, actor, search = '') {
  if (actor.role !== 'requester') fail(403, 'Perfil sem acesso à seleção de fornecedores.', 'SUPPLIER_ACCESS_DENIED');
  if (typeof search !== 'string' || search.length > 160) fail(400, 'Informe uma busca de até 160 caracteres.', 'INVALID_SUPPLIER_SEARCH');
  const { rows } = await db.query(
    `SELECT id, name FROM erp_partner WHERE company_id = $1 AND active AND kind IN ('supplier', 'both')
     AND ($2 = '' OR position(lower($2) IN lower(name)) > 0) ORDER BY name, id LIMIT 100`, [actor.companyId, search.trim()],
  );
  return rows;
}
