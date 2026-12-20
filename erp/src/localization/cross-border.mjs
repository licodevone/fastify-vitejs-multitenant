import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { isValidBrazilianCnpj } from './brasil.mjs';
import { isValidPortugueseNif } from './portugal.mjs';

const sourceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sourcesSql = `
WITH documents AS (
  SELECT id, updated_at, snapshot, 'purchase' AS kind, snapshot->'supplierPartner' AS link
  FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR $3 = 'purchase') AND ($4::uuid IS NULL OR id = $4)
  UNION ALL
  SELECT id, updated_at, snapshot, 'sales' AS kind, snapshot->'customerPartner' AS link
  FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR $3 = 'sales') AND ($4::uuid IS NULL OR id = $4)
)
SELECT document.id AS "sourceId", document.kind AS "sourceKind", document.snapshot->>'status' AS status,
       document.snapshot->>'currency' AS currency, document.snapshot->>'totalMinor' AS "totalMinor",
       document.snapshot->'timeline'->0->>'occurredAt' AS "createdAt", document.updated_at AS "updatedAt",
       branch.jurisdiction, policy.time_zone AS "branchTimeZone", document.link->>'id' AS "linkedPartnerId",
       document.link->'version' AS "versionAtLink", partner.id AS "partnerId", partner.name AS "partnerName",
       partner.tax_country AS "partnerCountry", partner.tax_id AS "partnerTaxId", partner.version AS "partnerVersion",
       partner.active AS "partnerActive", partner.kind AS "partnerKind"
FROM documents document
JOIN erp_branch branch ON branch.company_id = $1 AND branch.id = $2
LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
LEFT JOIN erp_partner partner ON partner.company_id = $1 AND partner.id::text = document.link->>'id'`;

function scope(actor) {
  if (!['controller', 'accounting_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à conferência transfronteiriça.', 'CROSS_BORDER_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function country(jurisdiction) {
  return /^(BR|PT)(?:-[A-Z0-9]+)?$/.exec(jurisdiction)?.[1] ?? null;
}

function compatiblePartner(row) {
  return row.partnerKind === 'both' || row.partnerKind === (row.sourceKind === 'purchase' ? 'supplier' : 'customer');
}

function localDate(instant, zone) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

export async function listCrossBorderSources(db, actor) {
  const { rows } = await db.query(`${sourcesSql}
    WHERE partner.active AND document.snapshot->>'status' <> 'CANCELLED'
      AND ((branch.jurisdiction ~ '^BR(-[A-Z0-9]+)?$' AND partner.tax_country = 'PT')
        OR (branch.jurisdiction ~ '^PT(-[A-Z0-9]+)?$' AND partner.tax_country = 'BR'))
      AND (partner.kind = 'both' OR (document.kind = 'purchase' AND partner.kind = 'supplier')
        OR (document.kind = 'sales' AND partner.kind = 'customer'))
    ORDER BY document.updated_at DESC, document.kind, document.id LIMIT 101`, [...scope(actor), null, null]);
  return {
    sources: rows.slice(0, 100).map(({ sourceId, sourceKind, status, currency, partnerName, partnerCountry }) => ({
      sourceId, sourceKind, status, currency, partnerName, partnerCountry,
    })),
    truncated: rows.length > 100,
  };
}

export async function buildCrossBorderPreflight(db, actor, payload = {}) {
  const keys = scope(actor);
  const { sourceKind, sourceId, businessDate } = payload;
  if (!['purchase', 'sales'].includes(sourceKind) || typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId)
    || !isBusinessDate(businessDate) || Object.keys(payload).some(key => !['sourceKind', 'sourceId', 'businessDate'].includes(key))) {
    fail(400, 'Informe a origem e a data de referência da conferência.', 'INVALID_CROSS_BORDER_PREFLIGHT');
  }
  const { rows: [row] } = await db.query(sourcesSql, [...keys, sourceKind, sourceId]);
  if (!row) fail(404, 'Origem não encontrada nesta filial.', 'CROSS_BORDER_SOURCE_NOT_FOUND');

  const branchCountry = country(row.jurisdiction);
  const branchTimeZone = branchCountry === 'PT' ? 'Europe/Lisbon' : row.branchTimeZone ?? 'America/Sao_Paulo';
  const branchEndpoint = { country: branchCountry, jurisdiction: row.jurisdiction, timeZone: branchCountry ? branchTimeZone : null };
  const partnerEndpoint = { country: row.partnerCountry, jurisdiction: row.partnerCountry,
    timeZone: row.partnerCountry === 'PT' ? 'Europe/Lisbon' : row.partnerCountry === 'BR' ? 'America/Sao_Paulo' : null };
  const endpoints = sourceKind === 'purchase' ? { origin: partnerEndpoint, destination: branchEndpoint }
    : { origin: branchEndpoint, destination: partnerEndpoint };

  const issues = [];
  if (!row.linkedPartnerId) issues.push({ code: 'MISSING_PARTNER_LINK' });
  else if (!row.partnerId || !row.partnerActive || !compatiblePartner(row)) issues.push({ code: 'PARTNER_UNAVAILABLE' });
  if (!branchCountry || !row.partnerCountry || branchCountry === row.partnerCountry) issues.push({ code: 'UNSUPPORTED_CORRIDOR' });
  if (row.partnerId) {
    const valid = row.partnerCountry === 'PT' ? isValidPortugueseNif(row.partnerTaxId) : isValidBrazilianCnpj(row.partnerTaxId);
    if (!valid) issues.push({ code: 'INVALID_PARTNER_TAX_ID_STRUCTURE' });
    if (row.versionAtLink !== row.partnerVersion) issues.push({ code: 'PARTNER_VERSION_CHANGED' });
  }
  if (row.status === 'CANCELLED' || !row.status) issues.push({ code: 'SOURCE_UNAVAILABLE' });
  if (!['BRL', 'EUR'].includes(row.currency)) issues.push({ code: 'UNSUPPORTED_CURRENCY' });
  if (!/^[1-9][0-9]*$/.test(row.totalMinor ?? '')) issues.push({ code: 'INVALID_SOURCE_TOTAL' });
  const instant = new Date(row.createdAt ?? NaN);
  if (!Number.isFinite(instant.valueOf())) issues.push({ code: 'MISSING_SOURCE_DATE' });
  else if (branchCountry && businessDate < localDate(instant, branchTimeZone)) issues.push({ code: 'DATE_BEFORE_SOURCE' });

  return {
    kind: 'INTERNAL_BR_PT_PREFLIGHT', ready: issues.length === 0, issues, businessDate, endpoints,
    source: { id: row.sourceId, kind: row.sourceKind, status: row.status,
      currency: row.currency, totalMinor: row.totalMinor, createdAt: row.createdAt, updatedAt: row.updatedAt },
    partner: row.partnerId ? { id: row.partnerId, name: row.partnerName, country: row.partnerCountry,
      version: row.partnerVersion, versionAtLink: row.versionAtLink } : null,
  };
}
