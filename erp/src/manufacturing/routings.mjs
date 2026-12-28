import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { lockManufacturingDefinitions, manufacturingLifecycleAtCutoff } from './index.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readers = ['manufacturing_planner', 'manufacturing_manager'];
const columns = `id, sku, revision, status, steps,
  created_by AS "createdBy", created_at AS "createdAt", activated_by AS "activatedBy",
  activated_at AS "activatedAt", activation_reason AS "activationReason", retired_by AS "retiredBy",
  retired_at AS "retiredAt", retirement_reason AS "retirementReason"`;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta ação de roteiro.', 'ROUTING_ACCESS_DENIED');
}

function parseSku(sku) {
  if (typeof sku !== 'string' || !skuPattern.test(sku)) fail(400, 'Informe um SKU de produto válido.', 'INVALID_ROUTING_SKU');
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 50) {
    fail(400, 'Informe de 1 a 50 etapas na ordem de execução.', 'INVALID_ROUTING_STEPS');
  }
  return steps.map((step, index) => {
    const description = typeof step?.description === 'string' ? step.description.trim() : '';
    if (!description || description.length > 200 || description.includes('\0') ||
        !Number.isInteger(step.durationMinutes) || step.durationMinutes < 1 || step.durationMinutes > 10080) {
      fail(400, 'Informe uma descrição de até 200 caracteres e duração inteira de 1 a 10080 minutos em cada etapa.', 'INVALID_ROUTING_STEP');
    }
    return { sequence: index + 1, description, durationMinutes: step.durationMinutes };
  });
}

async function requireActiveProduct(client, companyId, sku) {
  const result = await client.query('SELECT sku FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR SHARE',
    [companyId, sku]);
  if (!result.rowCount) fail(409, 'O produto deve estar ativo no cadastro da empresa.', 'ROUTING_PRODUCT_UNAVAILABLE');
}

export async function listManufacturingRoutings(db, actor, { sku, status, asOf } = {}) {
  authorize(actor, readers);
  if (sku !== undefined) parseSku(sku);
  if (status !== undefined && !['DRAFT', 'ACTIVE', 'RETIRED'].includes(status)) {
    fail(400, 'Informe uma situação válida para o roteiro.', 'INVALID_ROUTING_STATUS');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte do roteiro no formato AAAA-MM-DD.', 'INVALID_ROUTING_CUTOFF');
  }
  const { rows } = await db.query(
    `WITH cutoff AS (SELECT (($3::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at), visible AS (
       SELECT id, sku, revision, steps, created_by, created_at, ${manufacturingLifecycleAtCutoff}
       FROM erp_manufacturing_routing CROSS JOIN cutoff
       WHERE company_id = $1 AND ($2::text IS NULL OR sku = $2) AND (ends_at IS NULL OR created_at < ends_at)
     ) SELECT ${columns} FROM visible WHERE ($4::text IS NULL OR status = $4)
     ORDER BY (status = 'ACTIVE') DESC, (status = 'DRAFT') DESC, sku, revision DESC LIMIT 100`,
    [actor.companyId, sku ?? null, asOf ?? null, status ?? null],
  );
  return rows;
}

export async function exportManufacturingRoutings(db, actor, { sku, status, asOf } = {}) {
  const routings = await listManufacturingRoutings(db, actor, { sku, status, asOf });
  return { schemaVersion: 1, filters: { sku: sku ?? null, ...(status === undefined ? {} : { status }),
    ...(asOf === undefined ? {} : { asOf }) }, routings };
}

export async function getActiveManufacturingRouting(db, companyId, sku) {
  const { rows: [routing] } = await db.query(
    "SELECT id, revision, steps FROM erp_manufacturing_routing WHERE company_id = $1 AND sku = $2 AND status = 'ACTIVE'", [companyId, sku],
  );
  return routing ?? null;
}

export async function createManufacturingRouting(client, actor, { sku, steps }) {
  authorize(actor, ['manufacturing_planner']);
  parseSku(sku);
  const ordered = normalizeSteps(steps);
  await lockManufacturingDefinitions(client, actor.companyId);
  await requireActiveProduct(client, actor.companyId, sku);
  const { rows: [routing] } = await client.query(
    `INSERT INTO erp_manufacturing_routing (id, company_id, sku, revision, status, steps, created_by)
     SELECT $1, $2, $3, coalesce(max(revision), 0) + 1, 'DRAFT', $4, $5
     FROM erp_manufacturing_routing WHERE company_id = $2 AND sku = $3 RETURNING ${columns}`,
    [randomUUID(), actor.companyId, sku, JSON.stringify(ordered), actor.id],
  );
  return routing;
}

export async function actOnManufacturingRouting(client, actor, id, action, { reason }) {
  authorize(actor, ['manufacturing_manager']);
  if (typeof id !== 'string' || !idPattern.test(id)) fail(404, 'Roteiro não encontrado.', 'ROUTING_NOT_FOUND');
  if (!['activate', 'retire'].includes(action) || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma ação válida e uma justificativa de até 400 caracteres.', 'INVALID_ROUTING_ACTION');
  }
  await lockManufacturingDefinitions(client, actor.companyId);
  const parameters = [actor.companyId, id];
  const { rows: [current] } = await client.query(
    `SELECT ${columns} FROM erp_manufacturing_routing WHERE company_id = $1 AND id = $2 FOR UPDATE`, parameters,
  );
  if (!current) fail(404, 'Roteiro não encontrado.', 'ROUTING_NOT_FOUND');
  if (action === 'retire') {
    if (current.status !== 'ACTIVE') fail(409, 'Somente um roteiro ativo pode ser retirado.', 'ROUTING_INVALID_STATE');
    const { rows: [routing] } = await client.query(
      `UPDATE erp_manufacturing_routing SET status = 'RETIRED', retired_by = $3, retired_at = clock_timestamp(), retirement_reason = $4
       WHERE company_id = $1 AND id = $2 RETURNING ${columns}`, [...parameters, actor.id, reason.trim()],
    );
    return routing;
  }
  if (current.status !== 'DRAFT') fail(409, 'Somente um rascunho pode ser ativado.', 'ROUTING_INVALID_STATE');
  if (current.createdBy === actor.id) fail(403, 'O autor da revisão não pode ativá-la.', 'ROUTING_SEGREGATION');
  await requireActiveProduct(client, actor.companyId, current.sku);
  const { rowCount } = await client.query(
    'SELECT 1 FROM erp_manufacturing_routing WHERE company_id = $1 AND sku = $2 AND revision > $3 AND activated_at IS NOT NULL LIMIT 1',
    [actor.companyId, current.sku, current.revision],
  );
  if (rowCount) fail(409, 'Uma revisão posterior já foi ativada. Crie uma nova revisão.', 'ROUTING_REVISION_SUPERSEDED');
  await client.query(
    `UPDATE erp_manufacturing_routing SET status = 'RETIRED', retired_by = $3, retired_at = clock_timestamp(), retirement_reason = $4
     WHERE company_id = $1 AND sku = $2 AND status = 'ACTIVE'`,
    [actor.companyId, current.sku, actor.id, `Substituída pela revisão ${current.revision}.`],
  );
  const { rows: [routing] } = await client.query(
    `UPDATE erp_manufacturing_routing SET status = 'ACTIVE', activated_by = $3, activated_at = clock_timestamp(), activation_reason = $4
     WHERE company_id = $1 AND id = $2 RETURNING ${columns}`, [...parameters, actor.id, reason.trim()],
  );
  return routing;
}
