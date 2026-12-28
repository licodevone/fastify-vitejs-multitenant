import { findActiveCustomer } from '../master-data/index.mjs';
import { fail } from '../platform/errors.mjs';

const pageSize = 100;
const portalOrderId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const visibleOrder = "sale.snapshot->>'status' IN ('CONFIRMED', 'PARTIALLY_SHIPPED', 'SHIPPED')";
const grantFields = `grant_record.version, grant_record.partner_id AS "partnerId", grant_record.partner_name AS "partnerName",
  grant_record.reason, grant_record.changed_by AS "changedBy", grant_record.changed_at AS "changedAt"`;
const currentGrant = `SELECT * FROM erp_crm_customer_portal_grant WHERE company_id = $1 AND branch_id = $2
  ORDER BY version DESC LIMIT 1`;
const boundCustomer = `SELECT partner.id, partner.name FROM (${currentGrant}) grant_record
  JOIN erp_partner partner ON partner.id = grant_record.partner_id AND partner.company_id = grant_record.company_id
  WHERE partner.active AND partner.kind IN ('customer', 'both')`;
const boundOrders = `FROM bound JOIN erp_sales_order sale ON sale.snapshot->'customerPartner'->>'id' = bound.id::text
  WHERE sale.company_id = $1 AND sale.branch_id = $2 AND ${visibleOrder}`;

function authorize(actor, role) {
  if (actor?.role !== role || !actor.id || !actor.companyId || !actor.branchId ||
      (role === 'customer_portal' && actor.id !== `${actor.branchId}-customer_portal`)) {
    fail(403, 'O perfil não tem permissão para esta área do portal.', 'CRM_PORTAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

export async function getCustomerPortalGrant(db, actor) {
  const scope = authorize(actor, 'crm_manager');
  const { rows: [grant] } = await db.query(`SELECT ${grantFields},
      COALESCE(partner.active AND partner.kind IN ('customer', 'both'), false) AS active
    FROM (${currentGrant}) grant_record
    LEFT JOIN erp_partner partner ON partner.id = grant_record.partner_id AND partner.company_id = grant_record.company_id`, scope);
  return { grant: grant ?? null };
}

export async function setCustomerPortalGrant(client, actor, input) {
  const scope = authorize(actor, 'crm_manager');
  const { version, partnerId, reason } = input ?? {};
  if (!input || Object.keys(input).some(key => !['version', 'partnerId', 'reason'].includes(key)) ||
      !Number.isInteger(version) || version < 0 || version >= 2147483647 ||
      !(partnerId === null || typeof partnerId === 'string') ||
      typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400) {
    fail(400, 'Informe cliente ou revogação, versão e motivo da alteração.', 'CRM_PORTAL_INVALID_GRANT');
  }
  // Keep a single revision sequence per branch without locking foreign key readers.
  const { rowCount } = await client.query('SELECT 1 FROM erp_branch WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE', scope);
  if (!rowCount) fail(404, 'Filial não encontrada.', 'CRM_PORTAL_BRANCH_NOT_FOUND');
  const { rows: [previous] } = await client.query(currentGrant, scope);
  if ((previous?.version ?? 0) !== version) fail(409, 'O vínculo do portal foi atualizado. Recarregue para conferir.', 'CRM_PORTAL_GRANT_CONFLICT');
  const partner = partnerId === null ? null : await findActiveCustomer(client, actor, partnerId);
  if ((previous?.partner_id ?? null) === (partner?.id ?? null)) fail(409, 'O vínculo do portal não mudou.', 'CRM_PORTAL_GRANT_CONFLICT');
  const { rows: [grant] } = await client.query(`INSERT INTO erp_crm_customer_portal_grant AS grant_record
    (company_id, branch_id, version, partner_id, partner_name, reason, changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
    RETURNING ${grantFields}, (grant_record.partner_id IS NOT NULL) AS active`,
  [...scope, version + 1, partner?.id ?? null, partner?.name ?? null, reason.trim(), actor.id]);
  return grant;
}

export async function getCustomerPortal(db, actor) {
  const scope = authorize(actor, 'customer_portal');
  const { rows: [snapshot] } = await db.query(`
    WITH bound AS (${boundCustomer}), orders AS (
      SELECT sale.id, sale.snapshot->>'status' AS status, sale.snapshot->>'currency' AS currency,
        sale.snapshot->>'totalMinor' AS "totalMinor", sale.updated_at AS "updatedAt"
      ${boundOrders}
      ORDER BY sale.updated_at DESC, sale.id DESC LIMIT $3
    ), tickets AS (
      SELECT ticket.id, sale.id AS "salesOrderId", ticket.subject, ticket.status,
        ticket.created_at AS "createdAt", ticket.updated_at AS "updatedAt", ticket.due_at AS "dueAt"
      FROM bound JOIN erp_crm_service_ticket ticket ON ticket.partner_id = bound.id
      LEFT JOIN erp_sales_order sale ON sale.id = ticket.sales_order_id AND sale.company_id = ticket.company_id
        AND sale.branch_id = ticket.branch_id AND sale.snapshot->'customerPartner'->>'id' = bound.id::text
        AND ${visibleOrder}
      WHERE ticket.company_id = $1 AND ticket.branch_id = $2
      ORDER BY ticket.updated_at DESC, ticket.id DESC LIMIT $3
    )
    SELECT (SELECT row_to_json(bound) FROM bound) AS customer,
      ARRAY(SELECT row_to_json(tickets) FROM tickets) AS tickets,
      ARRAY(SELECT row_to_json(orders) FROM orders) AS orders`, [...scope, pageSize + 1]);
  return { customer: snapshot.customer, tickets: snapshot.tickets.slice(0, pageSize), orders: snapshot.orders.slice(0, pageSize),
    ticketsTruncated: snapshot.tickets.length > pageSize, ordersTruncated: snapshot.orders.length > pageSize };
}

export async function getCustomerPortalOrder(db, actor, orderId) {
  const scope = authorize(actor, 'customer_portal');
  if (typeof orderId !== 'string' || orderId.length !== 36 || !portalOrderId.test(orderId)) {
    fail(404, 'Pedido não encontrado no portal.', 'CRM_PORTAL_ORDER_NOT_FOUND');
  }
  const { rows: [order] } = await db.query(`WITH bound AS (${boundCustomer}), selected AS (
      SELECT sale.id, sale.snapshot, sale.updated_at ${boundOrders} AND sale.id = $3::uuid
    ), ordered AS (
      SELECT item->>'sku' AS sku, sum((item->>'quantity')::numeric) AS quantity
      FROM selected CROSS JOIN LATERAL jsonb_array_elements(snapshot->'items') item GROUP BY 1
    ), shipments AS (
      SELECT shipment FROM selected CROSS JOIN LATERAL jsonb_array_elements(snapshot->'shipments') shipment
    ), shipped AS (
      SELECT item->>'sku' AS sku, sum((item->>'quantity')::numeric) AS quantity
      FROM shipments CROSS JOIN LATERAL jsonb_array_elements(shipment->'items') item GROUP BY 1
    )
    SELECT selected.id, snapshot->>'status' AS status, snapshot->>'currency' AS currency, snapshot->>'totalMinor' AS "totalMinor",
      updated_at AS "updatedAt", (SELECT max((shipment->>'occurredAt')::timestamptz) FROM shipments) AS "lastShipmentAt",
      ARRAY(SELECT jsonb_build_object('sku', ordered.sku, 'orderedQuantity', ordered.quantity::text,
        'shippedQuantity', coalesce(shipped.quantity, 0)::text,
        'pendingQuantity', greatest(0, ordered.quantity - coalesce(shipped.quantity, 0))::text)
        FROM ordered LEFT JOIN shipped USING (sku) ORDER BY ordered.sku) AS items
    FROM selected`, [...scope, orderId]);
  if (!order) fail(404, 'Pedido não encontrado no portal.', 'CRM_PORTAL_ORDER_NOT_FOUND');
  return order;
}
