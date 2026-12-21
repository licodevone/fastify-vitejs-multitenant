import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const planner = 'maintenance_planner';
const manager = 'asset_manager';
const reader = 'maintenance_technician';
const assetCodePattern = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const linkReportLimit = 100;
const requestFields = `id, asset_code AS "assetCode", fixed_asset_id AS "fixedAssetId", asset_tag AS "assetTag",
  asset_name AS "assetName", action, status, reason, requested_by AS "requestedBy", requested_at AS "requestedAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function authorize(actor, ...roles) {
  if (!roles.includes(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não pode executar esta operação de vínculo patrimonial.', 'MAINTENANCE_ASSET_LINK_ACCESS_DENIED');
  }
}

function scope(actor) { return [actor.companyId, actor.branchId]; }

function validCode(value) {
  if (typeof value !== 'string' || !assetCodePattern.test(value)) fail(400, 'Informe um código de ativo operacional válido.', 'INVALID_MAINTENANCE_ASSET_LINK');
  return value;
}

function validId(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) fail(400, 'Informe um identificador válido.', 'INVALID_MAINTENANCE_ASSET_LINK');
}

function validReason(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400) {
    fail(400, 'Informe uma justificativa com até 400 caracteres.', 'INVALID_MAINTENANCE_ASSET_LINK');
  }
  return value.trim();
}

export async function listMaintenanceAssetLinks(db, actor, { assetCode, status } = {}) {
  authorize(actor, planner, manager, reader);
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as solicitações de vínculo.', 'INVALID_MAINTENANCE_ASSET_LINK_STATUS');
  }
  const key = [...scope(actor), assetCode === undefined ? null : validCode(assetCode)];
  const { rows: links } = await db.query(
    `SELECT link.asset_code AS "assetCode", link.fixed_asset_id AS "fixedAssetId", asset.asset_tag AS "assetTag",
            asset.name AS "assetName", asset.status AS "fixedAssetStatus", link.linked_by AS "linkedBy", link.linked_at AS "linkedAt"
     FROM erp_maintenance_asset_link link
     JOIN erp_fixed_asset asset ON asset.company_id = link.company_id AND asset.branch_id = link.branch_id AND asset.id = link.fixed_asset_id
     WHERE link.company_id = $1 AND link.branch_id = $2 AND ($3::text IS NULL OR link.asset_code = $3)
     ORDER BY link.asset_code LIMIT $4`, [...key, linkReportLimit + 1]);
  const { rows: requests } = await db.query(
    `SELECT ${requestFields} FROM erp_maintenance_asset_link_request
     WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR asset_code = $3)
       AND ($4::text IS NULL OR status = $4)
     ORDER BY (status = 'PENDING') DESC, requested_at DESC, id DESC LIMIT $5`, [...key, status ?? null, linkReportLimit + 1]);
  return {
    links: links.slice(0, linkReportLimit),
    requests: requests.slice(0, linkReportLimit),
    truncated: links.length > linkReportLimit || requests.length > linkReportLimit,
  };
}

export async function exportMaintenanceAssetLinks(db, actor, { assetCode, status } = {}) {
  const report = await listMaintenanceAssetLinks(db, actor, { assetCode, status });
  const filters = { assetCode: assetCode ?? null, limit: linkReportLimit };
  if (status !== undefined) filters.status = status;
  return { schemaVersion: 1, ...report, filters };
}

export async function listEligibleFixedAssets(db, actor) {
  authorize(actor, planner, manager);
  const { rows } = await db.query(
    `SELECT asset.id, asset.asset_tag AS "assetTag", asset.name FROM erp_fixed_asset asset
     WHERE asset.company_id = $1 AND asset.branch_id = $2 AND asset.status = 'ACTIVE'
       AND NOT EXISTS (SELECT 1 FROM erp_maintenance_asset_link link
                       WHERE link.company_id = asset.company_id AND link.branch_id = asset.branch_id AND link.fixed_asset_id = asset.id)
     ORDER BY asset.asset_tag LIMIT 101`, scope(actor));
  return { assets: rows.slice(0, 100), truncated: rows.length > 100 };
}

async function lockAssets(client, actor, assetCode, fixedAssetId) {
  const key = scope(actor);
  const { rowCount } = await client.query(
    'SELECT 1 FROM erp_maintenance_asset WHERE company_id = $1 AND branch_id = $2 AND code = $3 FOR UPDATE', [...key, assetCode]);
  if (!rowCount) fail(404, 'Ativo operacional não encontrado na filial.', 'MAINTENANCE_ASSET_NOT_FOUND');
  const { rows: [fixedAsset] } = await client.query(
    'SELECT asset_tag AS "assetTag", name, status FROM erp_fixed_asset WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE',
    [...key, fixedAssetId]);
  if (!fixedAsset) fail(404, 'Bem patrimonial não encontrado na filial.', 'FIXED_ASSET_NOT_FOUND');
  return fixedAsset;
}

async function checkLink(client, actor, action, assetCode, fixedAssetId, fixedAsset) {
  if (action === 'link' && fixedAsset.status !== 'ACTIVE') {
    fail(409, 'O vínculo exige um bem patrimonial ativo.', 'FIXED_ASSET_NOT_ACTIVE');
  }
  const { rows } = await client.query(
    `SELECT asset_code AS "assetCode", fixed_asset_id AS "fixedAssetId" FROM erp_maintenance_asset_link
     WHERE company_id = $1 AND branch_id = $2 AND (asset_code = $3 OR fixed_asset_id = $4)`, [...scope(actor), assetCode, fixedAssetId]);
  const valid = action === 'link' ? rows.length === 0 : rows.some(row => row.assetCode === assetCode && row.fixedAssetId === fixedAssetId);
  if (!valid) fail(409, 'A associação existente não permite esta operação.', 'MAINTENANCE_ASSET_LINK_CONFLICT');
}

export async function requestMaintenanceAssetLink(client, actor, { assetCode, fixedAssetId: candidateId, action, reason } = {}) {
  authorize(actor, planner);
  validCode(assetCode);
  validId(candidateId);
  const fixedAssetId = candidateId.toLowerCase();
  const explanation = validReason(reason);
  if (!['link', 'detach'].includes(action)) fail(400, 'Escolha associar ou desassociar.', 'INVALID_MAINTENANCE_ASSET_LINK');
  const fixedAsset = await lockAssets(client, actor, assetCode, fixedAssetId);
  const { rowCount: pending } = await client.query(
    "SELECT 1 FROM erp_maintenance_asset_link_request WHERE company_id = $1 AND branch_id = $2 AND asset_code = $3 AND status = 'PENDING'",
    [...scope(actor), assetCode]);
  if (pending) fail(409, 'Já existe uma revisão pendente para este ativo operacional.', 'MAINTENANCE_ASSET_LINK_PENDING');
  await checkLink(client, actor, action, assetCode, fixedAssetId, fixedAsset);
  const { rows: [request] } = await client.query(
    `INSERT INTO erp_maintenance_asset_link_request
      (id, company_id, branch_id, asset_code, fixed_asset_id, asset_tag, asset_name, action, reason, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (company_id, branch_id, asset_code) WHERE status = 'PENDING' DO NOTHING
     RETURNING ${requestFields}`,
    [randomUUID(), ...scope(actor), assetCode, fixedAssetId, fixedAsset.assetTag, fixedAsset.name, action, explanation, actor.id]);
  if (!request) fail(409, 'Já existe uma revisão pendente para este ativo operacional.', 'MAINTENANCE_ASSET_LINK_PENDING');
  return request;
}

export async function reviewMaintenanceAssetLink(client, actor, id, { decision, reason } = {}) {
  authorize(actor, manager);
  validId(id);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Escolha aprovar ou rejeitar.', 'INVALID_MAINTENANCE_ASSET_LINK');
  const explanation = validReason(reason);
  const key = [...scope(actor), id];
  const { rows: [request] } = await client.query(
    `SELECT ${requestFields} FROM erp_maintenance_asset_link_request WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, key);
  if (!request) fail(404, 'Solicitação de vínculo não encontrada na filial.', 'MAINTENANCE_ASSET_LINK_NOT_FOUND');
  if (request.status !== 'PENDING') fail(409, 'A solicitação já foi decidida.', 'MAINTENANCE_ASSET_LINK_ALREADY_REVIEWED');
  if (request.requestedBy === actor.id) fail(403, 'Uma identidade independente deve revisar o vínculo.', 'MAINTENANCE_ASSET_LINK_SEGREGATION');
  if (decision === 'approve') {
    const { assetCode, fixedAssetId, action } = request;
    const fixedAsset = await lockAssets(client, actor, assetCode, fixedAssetId);
    await checkLink(client, actor, action, assetCode, fixedAssetId, fixedAsset);
    const target = [...scope(actor), assetCode, fixedAssetId];
    if (action === 'link') {
      await client.query(
        `INSERT INTO erp_maintenance_asset_link (company_id, branch_id, asset_code, fixed_asset_id, linked_by) VALUES ($1,$2,$3,$4,$5)`,
        [...target, actor.id]);
    } else {
      await client.query(
        'DELETE FROM erp_maintenance_asset_link WHERE company_id = $1 AND branch_id = $2 AND asset_code = $3 AND fixed_asset_id = $4', target);
    }
  }
  const { rows: [reviewed] } = await client.query(
    `UPDATE erp_maintenance_asset_link_request SET status = $4, reviewed_by = $5, reviewed_at = clock_timestamp(), review_reason = $6
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${requestFields}`,
    [...key, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, explanation]);
  return reviewed;
}
