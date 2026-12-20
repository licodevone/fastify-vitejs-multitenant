import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const models = ['CTE', 'MDFE'];
const listLimit = 100;

function scope(actor) {
  if (!['transport_fiscal_preparer', 'transport_fiscal_reviewer'].includes(actor?.role)
      || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso ao dossiê fiscal de cargas.', 'TRANSPORT_FISCAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

export async function listTransportFiscalLoads(db, actor) {
  const { rows } = await db.query(
    `SELECT load.id, load.reference, load.carrier_name AS "carrierName", load.status,
            (SELECT count(*)::int FROM erp_transport_load_shipment member
             WHERE member.load_id = load.id) AS "shipmentCount"
     FROM erp_transport_load load
     JOIN erp_branch branch ON branch.company_id = load.company_id AND branch.id = load.branch_id
     WHERE load.company_id = $1 AND load.branch_id = $2 AND branch.jurisdiction ~ '^BR-[A-Z]{2}$'
     ORDER BY load.created_at DESC, load.id DESC LIMIT $3`, [...scope(actor), listLimit + 1],
  );
  return { loads: rows.slice(0, listLimit), truncated: rows.length > listLimit };
}

const packet = `
SELECT statement_timestamp() AS "generatedAt",
       jsonb_build_object('id', load.id, 'reference', load.reference, 'status', load.status,
         'carrierId', load.carrier_id, 'carrierName', load.carrier_name, 'originJurisdiction', branch.jurisdiction) AS load,
       coalesce((SELECT jsonb_agg(jsonb_build_object('transportId', transport.id, 'saleId', transport.sale_id,
         'shipmentId', transport.shipment_id, 'transportStatus', transport.status, 'shippedAt', transport.shipped_at,
         'cancelledAt', shipment.cancelled_at, 'previews',
         jsonb_build_object('CTE', previews.by_model->'CTE', 'MDFE', previews.by_model->'MDFE')) ORDER BY shipment.position)
         FROM erp_transport_load_shipment shipment
         JOIN erp_transport_record transport ON transport.id = shipment.transport_record_id
           AND transport.company_id = shipment.company_id AND transport.branch_id = shipment.branch_id
           AND transport.carrier_id = shipment.carrier_id
         LEFT JOIN LATERAL (
           SELECT jsonb_object_agg(revision.model, jsonb_build_object('id', revision.id,
             'version', revision.version, 'status', revision.status, 'originJurisdiction', revision.origin_jurisdiction,
             'snapshot', revision.snapshot, 'reviewedBy', revision.reviewed_by, 'reviewedAt', revision.reviewed_at)) AS by_model
           FROM (
             SELECT DISTINCT ON (preview.model) preview.*
             FROM erp_transport_fiscal_preview preview
             WHERE preview.transport_id = transport.id AND preview.company_id = load.company_id AND preview.branch_id = load.branch_id
             ORDER BY preview.model, preview.version DESC
           ) revision
         ) previews ON true
         WHERE shipment.load_id = load.id AND shipment.company_id = load.company_id AND shipment.branch_id = load.branch_id
           AND shipment.carrier_id = load.carrier_id), '[]'::jsonb) AS shipments
FROM erp_transport_load load
JOIN erp_branch branch ON branch.company_id = load.company_id AND branch.id = load.branch_id
WHERE load.company_id = $1 AND load.branch_id = $2 AND load.id = $3
`;

export async function buildTransportFiscalLoadPacket(db, actor, loadId) {
  const branchScope = scope(actor);
  if (typeof loadId !== 'string' || !uuid.test(loadId)) {
    fail(400, 'Informe uma carga válida.', 'INVALID_TRANSPORT_FISCAL_IDENTIFIER');
  }
  // Read membership and latest reviews in one statement to keep the dossier internally consistent.
  const { rows: [result] } = await db.query(packet, [...branchScope, loadId]);
  if (!result) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_FISCAL_LOAD_NOT_FOUND');
  const { generatedAt, load, shipments } = result;
  const issues = [];
  if (!/^BR-[A-Z]{2}$/.test(load.originJurisdiction)) issues.push({ code: 'UNSUPPORTED_JURISDICTION' });
  if (load.status !== 'RELEASED') issues.push({ code: 'LOAD_NOT_RELEASED' });
  if (shipments.length < 2) issues.push({ code: 'INCOMPLETE_SHIPMENT_GROUP' });
  for (const shipment of shipments) {
    const { transportId, previews } = shipment;
    if (shipment.cancelledAt) issues.push({ code: 'INACTIVE_SHIPMENT_LINK', transportId });
    for (const model of models) {
      const preview = previews[model];
      if (!preview) issues.push({ code: 'MISSING_PREVIEW', transportId, model });
      else if (preview.status !== 'APPROVED') issues.push({ code: 'PREVIEW_NOT_APPROVED', transportId, model });
      else if (preview.originJurisdiction !== load.originJurisdiction || preview.snapshot?.carrierId !== load.carrierId
        || preview.snapshot?.saleId !== shipment.saleId || preview.snapshot?.shipmentId !== shipment.shipmentId) {
        issues.push({ code: 'PREVIEW_SCOPE_MISMATCH', transportId, model });
      }
    }
  }
  return { kind: 'INTERNAL_TRANSPORT_FISCAL_LOAD_PACKET', generatedAt, load, shipments, ready: issues.length === 0, issues };
}
