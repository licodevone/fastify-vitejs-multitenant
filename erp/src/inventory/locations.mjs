import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const pageSize = 100;
const readers = ['controller', 'warehouse'];
const pattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const coverageStatuses = new Set(['ASSIGNED', 'UNASSIGNED']);
const countAddressStatuses = new Set(['UNCHANGED', 'CHANGED', 'ASSIGNED_AFTER_OPENING', 'UNASSIGNED']);
const countResults = new Set(['UNCOUNTED', 'MATCH', 'SHORTAGE', 'SURPLUS']);
const locationColumns = `id, code, name, zone, reason, created_by AS "createdBy", created_at AS "createdAt"`;
const assignmentQuery = `SELECT assignment.sku, assignment.location_id AS "locationId", location.code AS "locationCode",
    location.name AS "locationName", location.zone, assignment.reason, assignment.assigned_by AS "assignedBy",
    assignment.assigned_at AS "assignedAt", assignment.revision
  FROM erp_stock_location_assignment assignment JOIN erp_stock_location location
    ON location.company_id = assignment.company_id AND location.branch_id = assignment.branch_id AND location.id = assignment.location_id
  WHERE assignment.company_id = $1 AND assignment.branch_id = $2`;

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso a esta operação de endereçamento.', 'STOCK_LOCATION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_STOCK_LOCATION_TEXT');
  }
  return value.trim();
}

function normalizedCode(value, label) {
  const code = requiredText(value, label, 80).toUpperCase();
  if (!pattern.test(code)) fail(400, `Informe um código válido para ${label}.`, 'INVALID_STOCK_LOCATION_CODE');
  return code;
}

async function readStockLocationRegistry(db, actor, { sku, code, zone } = {}) {
  const params = scope(actor);
  const product = sku === undefined ? null : normalizedCode(sku, 'o SKU');
  const address = code === undefined ? null : normalizedCode(code, 'o endereço');
  const area = zone === undefined ? null : requiredText(zone, 'a zona', 80);
  const { rows: [result] } = await db.query(`WITH locations AS (
      SELECT ${locationColumns} FROM erp_stock_location WHERE company_id = $1 AND branch_id = $2
        AND ($5::text IS NULL OR code = $5) AND ($6::text IS NULL OR zone COLLATE "C" = $6)
        ORDER BY code LIMIT $4
    ), revisions AS (
      ${assignmentQuery} AND ($3::text IS NULL OR assignment.sku = $3)
    ), current_assignments AS (
      SELECT DISTINCT ON (sku) * FROM revisions ORDER BY sku, revision DESC
    ), assignments AS (
      SELECT * FROM current_assignments WHERE ($5::text IS NULL OR "locationCode" = $5) AND ($6::text IS NULL OR zone COLLATE "C" = $6)
        ORDER BY sku LIMIT $4
    )
    SELECT ARRAY(SELECT row_to_json(locations) FROM locations ORDER BY code) AS locations,
           ARRAY(SELECT row_to_json(assignments) FROM assignments ORDER BY sku) AS assignments`,
  [...params, product, pageSize + 1, address, area]);
  const registry = {
    locations: result.locations.slice(0, pageSize), assignments: result.assignments.slice(0, pageSize),
    truncated: result.locations.length > pageSize || result.assignments.length > pageSize,
  };
  return { filters: { sku: product, code: address, zone: area }, registry };
}

export async function listStockLocations(db, actor, filters) {
  return (await readStockLocationRegistry(db, actor, filters)).registry;
}

export async function exportStockLocationRegistry(db, actor, selection) {
  const { filters, registry } = await readStockLocationRegistry(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

export async function listStockLocationCoverage(db, actor, { sku, zone, status, limit = pageSize, afterSku } = {}) {
  const params = scope(actor);
  const product = sku === undefined ? null : normalizedCode(sku, 'o SKU');
  const area = zone === undefined ? null : requiredText(zone, 'a zona', 80);
  const size = typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((status !== undefined && !coverageStatuses.has(status)) || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe uma situação de endereçamento e um limite de 1 a 100 válidos.', 'INVALID_STOCK_LOCATION_COVERAGE_FILTER');
  }
  if (afterSku !== undefined && (typeof afterSku !== 'string' || afterSku.includes('\0'))) {
    fail(400, 'Informe um cursor válido para a cobertura de endereços.', 'INVALID_STOCK_LOCATION_COVERAGE_CURSOR');
  }

  const { rows: [result] } = await db.query(`WITH coverage AS (
    SELECT position.sku, position.on_hand::text AS "onHand", position.reserved::text AS reserved,
      CASE WHEN current_location.revision IS NULL THEN 'UNASSIGNED' ELSE 'ASSIGNED' END AS "addressStatus",
      current_location."locationCode", current_location."locationName", current_location.zone, current_location.revision
    FROM erp_stock_position position
    LEFT JOIN LATERAL (
      ${assignmentQuery} AND assignment.sku = position.sku ORDER BY assignment.revision DESC LIMIT 1
    ) current_location ON true
    WHERE position.company_id = $1 AND position.branch_id = $2 AND ($3::text IS NULL OR position.sku = $3)
      AND ($4::text IS NULL OR current_location.zone COLLATE "C" = $4)
  ), page AS (
    SELECT * FROM coverage WHERE ($5::text IS NULL OR "addressStatus" = $5)
      AND ($7::text IS NULL OR sku COLLATE "C" > $7)
    ORDER BY sku COLLATE "C" LIMIT $6
  )
  SELECT coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY sku COLLATE "C") FROM page), '[]') AS positions,
    (SELECT jsonb_build_object('assigned', count(*) FILTER (WHERE "addressStatus" = 'ASSIGNED')::text,
      'unassigned', count(*) FILTER (WHERE "addressStatus" = 'UNASSIGNED')::text, 'total', count(*)::text) FROM coverage) AS summary`,
  [...params, product, area, status ?? null, size + 1, afterSku ?? null]);
  const positions = result.positions.slice(0, size);
  const truncated = result.positions.length > size;
  return { positions, summary: result.summary, truncated, ...(truncated ? { nextCursor: positions.at(-1).sku } : {}) };
}

export async function exportStockLocationCoverage(db, actor, filters) {
  const coverage = await listStockLocationCoverage(db, actor, filters);
  return { schemaVersion: 1, ...coverage };
}

export async function listStockCountLocationReview(db, actor, {
  sku, status, openingLocationCode, currentLocationCode, countResult, afterSku, limit = pageSize,
} = {}) {
  const params = scope(actor);
  const product = sku === undefined ? null : requiredText(sku, 'o SKU', 120);
  const openingCode = openingLocationCode === undefined ? null : normalizedCode(openingLocationCode, 'o endereço na abertura');
  const currentCode = currentLocationCode === undefined ? null : normalizedCode(currentLocationCode, 'o endereço atual');
  if (afterSku !== undefined && (typeof afterSku !== 'string' || !afterSku.trim() || afterSku.length > 120 || afterSku.includes('\0'))) {
    fail(400, 'Informe um cursor de SKU válido para a conferência de contagens.', 'INVALID_STOCK_COUNT_LOCATION_REVIEW_CURSOR');
  }
  const cursor = afterSku ?? null;
  const size = typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((status !== undefined && !countAddressStatuses.has(status)) || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe uma situação de conferência e um limite de 1 a 100 válidos.', 'INVALID_STOCK_COUNT_LOCATION_REVIEW_FILTER');
  }
  if (countResult !== undefined && !countResults.has(countResult)) {
    fail(400, 'Informe um resultado válido para a contagem.', 'INVALID_STOCK_COUNT_LOCATION_RESULT');
  }
  const { rows: [report] } = await db.query(`WITH classified AS (
    SELECT count_row.id AS "countId", count_row.sku, count_row.status AS "countStatus",
      count_row.opened_at AS "openedAt", to_jsonb(opened_address) AS "openingAddress",
      to_jsonb(current_address) AS "currentAddress",
      count_row.expected_on_hand::text AS "expectedOnHand", count_row.counted_quantity::text AS "countedQuantity",
      (count_row.counted_quantity - count_row.expected_on_hand)::text AS "varianceQuantity",
      CASE WHEN count_row.counted_quantity IS NULL THEN 'UNCOUNTED'
        WHEN count_row.counted_quantity < count_row.expected_on_hand THEN 'SHORTAGE'
        WHEN count_row.counted_quantity > count_row.expected_on_hand THEN 'SURPLUS'
        ELSE 'MATCH' END AS "countResult",
      CASE WHEN current_address.revision IS NULL THEN 'UNASSIGNED'
        WHEN opened_address.revision IS NULL THEN 'ASSIGNED_AFTER_OPENING'
        WHEN opened_address.revision <> current_address.revision THEN 'CHANGED'
        ELSE 'UNCHANGED' END AS status
    FROM erp_inventory_count count_row
    LEFT JOIN LATERAL (
      ${assignmentQuery} AND assignment.sku = count_row.sku AND assignment.assigned_at <= count_row.opened_at
        ORDER BY assignment.revision DESC LIMIT 1
    ) opened_address ON true
    LEFT JOIN LATERAL (
      ${assignmentQuery} AND assignment.sku = count_row.sku ORDER BY assignment.revision DESC LIMIT 1
    ) current_address ON true
    WHERE count_row.company_id = $1 AND count_row.branch_id = $2 AND count_row.status IN ('OPEN', 'COUNTED')
      AND ($3::text IS NULL OR count_row.sku = $3)
      AND ($7::text IS NULL OR opened_address."locationCode" = $7)
      AND ($8::text IS NULL OR current_address."locationCode" = $8)
  ), selected AS (
    SELECT * FROM classified WHERE ($9::text IS NULL OR "countResult" = $9)
  ), summary AS (
    SELECT status, count(*)::text AS "count" FROM selected GROUP BY status
  ), page AS (
    SELECT * FROM selected WHERE ($4::text IS NULL OR status = $4) AND ($5::text IS NULL OR sku COLLATE "C" > $5)
    ORDER BY sku COLLATE "C" LIMIT $6
  )
  SELECT ARRAY(SELECT to_jsonb(summary) FROM summary ORDER BY status) AS summary,
    ARRAY(SELECT to_jsonb(page) FROM page ORDER BY sku COLLATE "C") AS counts`,
  [...params, product, status ?? null, cursor, size + 1, openingCode, currentCode, countResult ?? null]);
  const counts = report.counts.slice(0, size);
  const truncated = report.counts.length > size;
  return { schemaVersion: 1, filters: { sku: product, status: status ?? null, afterSku: cursor, limit: size,
    ...(openingCode === null ? {} : { openingLocationCode: openingCode }),
    ...(currentCode === null ? {} : { currentLocationCode: currentCode }),
    ...(countResult === undefined ? {} : { countResult }) },
    summary: report.summary, counts, truncated, nextCursor: truncated ? counts.at(-1).sku : null };
}

export async function createStockLocation(client, actor, { code, name, zone, reason } = {}) {
  const params = scope(actor, ['controller']);
  const { rows: [location] } = await client.query(`INSERT INTO erp_stock_location
    (company_id, branch_id, id, code, name, zone, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (company_id, branch_id, code) DO NOTHING RETURNING ${locationColumns}`,
  [...params, randomUUID(), normalizedCode(code, 'o endereço'), requiredText(name, 'o nome', 160), requiredText(zone, 'a zona', 80),
    requiredText(reason, 'a justificativa', 400), actor.id]);
  if (!location) fail(409, 'Já existe um endereço com este código na filial.', 'STOCK_LOCATION_DUPLICATE_CODE');
  return location;
}

async function readStockLocationHistory(db, actor, { sku } = {}) {
  const params = scope(actor);
  const product = normalizedCode(sku, 'o SKU');
  const { rows } = await db.query(`${assignmentQuery} AND assignment.sku = $3 ORDER BY assignment.revision DESC LIMIT $4`,
    [...params, product, pageSize + 1]);
  return { sku: product, history: { assignments: rows.slice(0, pageSize), truncated: rows.length > pageSize } };
}

export async function listStockLocationHistory(db, actor, query) {
  return (await readStockLocationHistory(db, actor, query)).history;
}

export async function exportStockLocationHistory(db, actor, query) {
  const { sku, history } = await readStockLocationHistory(db, actor, query);
  return { schemaVersion: 1, filters: { sku }, ...history };
}

export async function assignStockLocation(client, actor, { sku, locationId, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  const productSku = normalizedCode(sku, 'o SKU');
  const justification = requiredText(reason, 'a justificativa', 400);
  if (typeof locationId !== 'string' || !idPattern.test(locationId)) {
    fail(400, 'Informe um identificador válido do endereço.', 'INVALID_STOCK_LOCATION_ID');
  }
  const { rows: [location] } = await client.query(`SELECT id FROM erp_stock_location
    WHERE company_id = $1 AND branch_id = $2 AND id = $3`, [...params, locationId]);
  if (!location) fail(404, 'Endereço não encontrado nesta filial.', 'STOCK_LOCATION_NOT_FOUND');
  const { rowCount } = await client.query(`SELECT sku FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR NO KEY UPDATE`,
    [actor.companyId, productSku]);
  if (!rowCount) fail(404, 'SKU ativo não encontrado nesta empresa.', 'STOCK_LOCATION_PRODUCT_NOT_FOUND');
  const { rows: [previous] } = await client.query(`${assignmentQuery} AND assignment.sku = $3 ORDER BY assignment.revision DESC LIMIT 1`,
    [...params, productSku]);
  if (previous?.locationId === location.id) fail(409, 'Este endereço já é o padrão do SKU nesta filial.', 'STOCK_LOCATION_ALREADY_ASSIGNED');
  const revision = (previous?.revision ?? 0) + 1;
  await client.query(`INSERT INTO erp_stock_location_assignment
    (company_id, branch_id, sku, revision, location_id, reason, assigned_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [...params, productSku, revision, location.id, justification, actor.id]);
  const { rows: [assignment] } = await client.query(`${assignmentQuery} AND assignment.sku = $3 AND assignment.revision = $4`,
    [...params, productSku, revision]);
  return assignment;
}
