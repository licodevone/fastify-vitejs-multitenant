import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readers = ['warehouse', 'controller', 'manufacturing_planner', 'manufacturing_manager'];
const registryLimit = 100;
const oldRevisionOrder = 'bill.sku, bill.revision DESC';
const componentsColumn = `ARRAY(SELECT jsonb_build_object('sku', part.sku, 'quantity', part.quantity)
    FROM erp_bill_of_materials_component part
    WHERE part.company_id = bill.company_id AND part.bill_id = bill.id ORDER BY part.sku COLLATE "C") AS components`;
const withComponents = `SELECT bill.*, ${componentsColumn} FROM erp_bill_of_materials bill`;

export const manufacturingLifecycleAtCutoff = `
  CASE WHEN ends_at IS NULL THEN status WHEN retired_at < ends_at THEN 'RETIRED'
    WHEN activated_at < ends_at THEN 'ACTIVE' ELSE 'DRAFT' END AS status,
  CASE WHEN ends_at IS NULL OR activated_at < ends_at THEN activated_by END AS activated_by,
  CASE WHEN ends_at IS NULL OR activated_at < ends_at THEN activated_at END AS activated_at,
  CASE WHEN ends_at IS NULL OR activated_at < ends_at THEN activation_reason END AS activation_reason,
  CASE WHEN ends_at IS NULL OR retired_at < ends_at THEN retired_by END AS retired_by,
  CASE WHEN ends_at IS NULL OR retired_at < ends_at THEN retired_at END AS retired_at,
  CASE WHEN ends_at IS NULL OR retired_at < ends_at THEN retirement_reason END AS retirement_reason`;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta ação de manufatura.', 'MANUFACTURING_ACCESS_DENIED');
}

function parseSku(value) {
  if (typeof value !== 'string' || !skuPattern.test(value)) fail(400, 'Informe um SKU de produto válido.', 'INVALID_BOM_SKU');
  return value;
}

function expose(row) {
  return {
    id: row.id, sku: row.sku, revision: row.revision, status: row.status, components: row.components,
    createdBy: row.created_by, createdAt: row.created_at, activatedBy: row.activated_by,
    activatedAt: row.activated_at, retiredBy: row.retired_by, retiredAt: row.retired_at,
    activationReason: row.activation_reason, retirementReason: row.retirement_reason,
  };
}

function parseComponents(components) {
  if (!Array.isArray(components) || components.length < 1 || components.length > 100) {
    fail(400, 'Informe de 1 a 100 componentes.', 'INVALID_BOM_COMPONENTS');
  }
  const seen = new Set();
  return components.map(part => {
    const sku = parseSku(part?.sku);
    if (!Number.isSafeInteger(part.quantity) || part.quantity < 1 || seen.has(sku)) {
      fail(400, 'Informe quantidade inteira positiva sem repetir SKU.', 'INVALID_BOM_COMPONENTS');
    }
    seen.add(sku);
    return { sku, quantity: part.quantity };
  });
}

export async function lockManufacturingDefinitions(client, companyId) {
  await client.query('SELECT pg_advisory_xact_lock(115180, hashtext($1))', [`bill-of-materials:${companyId}`]);
}

async function verifyActiveProducts(client, actor, skus) {
  const result = await client.query(
    'SELECT sku FROM erp_product WHERE company_id = $1 AND sku = ANY($2::text[]) AND active ORDER BY sku FOR SHARE',
    [actor.companyId, skus],
  );
  if (result.rowCount !== skus.length) fail(409, 'Todos os produtos devem estar ativos no cadastro da empresa.', 'BOM_PRODUCT_UNAVAILABLE');
}

async function verifyAcyclic(client, actor, bill, components) {
  const { rowCount } = await client.query(
    `WITH RECURSIVE reachable(sku) AS (
       SELECT unnest($3::text[])
       UNION
       SELECT part.sku FROM reachable
       JOIN erp_bill_of_materials parent ON parent.sku = reachable.sku AND parent.company_id = $1 AND parent.status = 'ACTIVE'
       JOIN erp_bill_of_materials_component part ON part.company_id = parent.company_id AND part.bill_id = parent.id
     )
     SELECT sku FROM reachable WHERE sku = $2 LIMIT 1`, [actor.companyId, bill.sku, components.map(part => part.sku)],
  );
  if (rowCount) fail(409, 'A estrutura formaria uma dependência circular entre produtos.', 'BOM_CYCLE');
}

async function readBillOfMaterialsRegistry(db, actor, { sku, componentSku, status, cursor, limit, asOf } = {}) {
  authorize(actor, readers);
  const skuFilter = sku === undefined ? null : parseSku(sku);
  const component = componentSku === undefined ? null : parseSku(componentSku);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? registryLimit : limit;
  if (!Number.isInteger(size) || size < 1 || size > registryLimit) fail(400, 'Informe um limite de 1 a 100 revisões.', 'INVALID_BOM_LIMIT');
  if (status !== undefined && !['DRAFT', 'ACTIVE', 'RETIRED'].includes(status)) {
    fail(400, 'Informe uma situação válida para a revisão.', 'INVALID_BOM_STATUS');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !idPattern.test(cursor))) {
    fail(400, 'Informe um cursor de revisão da empresa.', 'INVALID_BOM_CURSOR');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da estrutura no formato AAAA-MM-DD.', 'INVALID_BOM_CUTOFF');
  }
  const paged = cursor !== undefined || limit !== undefined || asOf !== undefined;
  const { rows } = await db.query(`WITH cutoff AS (
    SELECT (($8::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
  ), scoped AS NOT MATERIALIZED (
    SELECT bill.id, bill.company_id, bill.sku, bill.revision, bill.created_by, bill.created_at, ${manufacturingLifecycleAtCutoff}
    FROM erp_bill_of_materials bill CROSS JOIN cutoff
    WHERE bill.company_id = $1 AND (ends_at IS NULL OR bill.created_at < ends_at)
  ), anchor AS (
    SELECT sku, revision FROM scoped WHERE id = $6
  ), filtered AS (
    SELECT bill.* FROM scoped bill
    WHERE ($2::text IS NULL OR bill.sku = $2) AND ($3::text IS NULL OR bill.status = $3)
      AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM erp_bill_of_materials_component part
        WHERE part.company_id = bill.company_id AND part.bill_id = bill.id AND part.sku = $4))
  ), page AS (
    SELECT bill.* FROM filtered bill LEFT JOIN anchor ON true
    WHERE $6::uuid IS NULL OR bill.sku > anchor.sku OR (bill.sku = anchor.sku AND bill.revision < anchor.revision)
    ORDER BY ${oldRevisionOrder} LIMIT $5
  )
  SELECT bill.*, ${componentsColumn}, totals.total, totals."cursorFound"
  FROM (SELECT CASE WHEN $7::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
    ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound") totals
  LEFT JOIN page bill ON true ORDER BY ${oldRevisionOrder}`,
  [actor.companyId, skuFilter, status ?? null, component, size + 1, cursor ?? null, paged, asOf ?? null]);
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor de revisão da empresa.', 'INVALID_BOM_CURSOR');
  const bills = rows[0].id ? rows.slice(0, size).map(expose) : [];
  const truncated = rows.length > size;
  const filters = { sku: skuFilter, ...Object.fromEntries(Object.entries({ status, componentSku, asOf, cursor: cursor?.toLowerCase(),
    limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  return { filters, bills, truncated, ...(asOf === undefined ? {} : { asOf }),
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? bills.at(-1).id : null } : {}) };
}

export async function listBillsOfMaterials(db, actor, selection) {
  const { bills } = await readBillOfMaterialsRegistry(db, actor, selection);
  return bills;
}

export async function listBillOfMaterialsPage(db, actor, selection) {
  const { bills, truncated, total, nextCursor, asOf } = await readBillOfMaterialsRegistry(db, actor, selection);
  return { bills, ...(asOf === undefined ? {} : { asOf }), ...(total === undefined ? {} : { truncated, total, nextCursor }) };
}

export async function exportBillOfMaterialsRegistry(db, actor, selection) {
  const registry = await readBillOfMaterialsRegistry(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

export async function listActiveBillsOfMaterials(db, actor, { asOf } = {}) {
  authorize(actor, readers);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da estrutura no formato AAAA-MM-DD.', 'INVALID_BOM_CUTOFF');
  }
  const { rows } = await db.query(
    `WITH cutoff AS (SELECT (($2::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
     ${withComponents} CROSS JOIN cutoff WHERE bill.company_id = $1 AND (
       (ends_at IS NULL AND bill.status = 'ACTIVE') OR (bill.created_at < ends_at AND bill.activated_at < ends_at
         AND (bill.retired_at IS NULL OR bill.retired_at >= ends_at))) ORDER BY bill.sku`, [actor.companyId, asOf ?? null],
  );
  return rows.map(row => expose(asOf === undefined ? row : {
    ...row, status: 'ACTIVE', retired_at: null, retired_by: null, retirement_reason: null,
  }));
}

export async function createBillOfMaterials(client, actor, { sku, components: rawComponents }) {
  authorize(actor, ['manufacturing_planner']);
  parseSku(sku);
  const components = parseComponents(rawComponents);
  if (components.some(part => part.sku === sku)) fail(409, 'O produto não pode ser componente de si mesmo.', 'BOM_CYCLE');
  await lockManufacturingDefinitions(client, actor.companyId);
  await verifyActiveProducts(client, actor, [sku, ...components.map(part => part.sku)]);
  const { rows: [bill] } = await client.query(
    `INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
     SELECT $1, $2, $3, coalesce(max(revision), 0) + 1, 'DRAFT', $4
     FROM erp_bill_of_materials WHERE company_id = $2 AND sku = $3 RETURNING *`,
    [randomUUID(), actor.companyId, sku, actor.id],
  );
  await client.query(
    `INSERT INTO erp_bill_of_materials_component (company_id, bill_id, sku, quantity)
     SELECT $1, $2, sku, qty FROM unnest($3::text[], $4::bigint[]) AS input(sku, qty)`,
    [actor.companyId, bill.id, components.map(part => part.sku), components.map(part => part.quantity)],
  );
  components.sort((left, right) => left.sku < right.sku ? -1 : 1);
  return expose({ ...bill, components });
}

export async function actOnBillOfMaterials(client, actor, id, action, { reason }) {
  authorize(actor, ['manufacturing_manager']);
  if (typeof id !== 'string' || !idPattern.test(id)) fail(404, 'Estrutura não encontrada.', 'BOM_NOT_FOUND');
  if (!['activate', 'retire'].includes(action) || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400) {
    fail(400, 'Informe uma ação válida e uma justificativa de até 400 caracteres.', 'INVALID_BOM_ACTION');
  }
  await lockManufacturingDefinitions(client, actor.companyId);
  const scope = [actor.companyId, id];
  const { rows: [bill] } = await client.query(`${withComponents} WHERE bill.company_id = $1 AND bill.id = $2 FOR UPDATE`, scope);
  if (!bill) fail(404, 'Estrutura não encontrada.', 'BOM_NOT_FOUND');
  if (action === 'retire') {
    if (bill.status !== 'ACTIVE') fail(409, 'Somente a revisão ativa pode ser desativada.', 'BOM_INVALID_STATE');
    const { rows: [retired] } = await client.query(
      `UPDATE erp_bill_of_materials SET status = 'RETIRED', retired_by = $3, retired_at = clock_timestamp(), retirement_reason = $4
       WHERE company_id = $1 AND id = $2 RETURNING *`, [...scope, actor.id, reason.trim()],
    );
    return expose({ ...retired, components: bill.components });
  }

  if (bill.status !== 'DRAFT') fail(409, 'Somente um rascunho pode ser ativado.', 'BOM_INVALID_STATE');
  if (bill.created_by === actor.id) fail(403, 'O autor da revisão não pode ativá-la.', 'BOM_SEGREGATION');
  const laterActivation = await client.query(
    `SELECT id FROM erp_bill_of_materials WHERE company_id = $1 AND sku = $2
     AND revision > $3 AND activated_at IS NOT NULL LIMIT 1`, [actor.companyId, bill.sku, bill.revision],
  );
  if (laterActivation.rowCount) fail(409, 'Uma revisão posterior já foi ativada. Crie uma nova revisão.', 'BOM_REVISION_SUPERSEDED');
  await verifyActiveProducts(client, actor, [bill.sku, ...bill.components.map(part => part.sku)]);
  await verifyAcyclic(client, actor, bill, bill.components);
  await client.query(
    `UPDATE erp_bill_of_materials SET status = 'RETIRED', retired_by = $3, retired_at = clock_timestamp(), retirement_reason = $4
     WHERE company_id = $1 AND sku = $2 AND status = 'ACTIVE'`,
    [actor.companyId, bill.sku, actor.id, `Substituída pela revisão ${bill.revision}.`],
  );
  const { rows: [activated] } = await client.query(
    `UPDATE erp_bill_of_materials SET status = 'ACTIVE', activated_by = $3, activated_at = clock_timestamp(), activation_reason = $4
     WHERE company_id = $1 AND id = $2 RETURNING *`, [...scope, actor.id, reason.trim()],
  );
  return expose({ ...activated, components: bill.components });
}
