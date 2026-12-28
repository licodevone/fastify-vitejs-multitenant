import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const readRoles = new Set(['crm_agent', 'crm_manager']);
const opportunityStatuses = new Set(['OPEN', 'QUALIFIED', 'PROPOSAL', 'WON', 'LOST']);
const opportunityLimit = 100;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const transitions = new Map([
  ['qualify', { role: 'crm_agent', from: ['OPEN'], to: 'QUALIFIED' }],
  ['propose', { role: 'crm_agent', from: ['QUALIFIED'], to: 'PROPOSAL' }],
  ['win', { role: 'crm_manager', from: ['PROPOSAL'], to: 'WON' }],
  ['lose', { role: 'crm_manager', from: ['OPEN', 'QUALIFIED', 'PROPOSAL'], to: 'LOST' }],
  ['link', { role: 'crm_manager', from: ['WON'], to: 'WON' }],
]);

function authorize(actor, role) {
  if (!readRoles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não está autorizado a executar esta ação no CRM.', 'CRM_ACCESS_DENIED');
  }
}

function identifier(value, name) {
  if (typeof value !== 'string' || value.length !== 36 || !uuidPattern.test(value)) {
    fail(400, `Informe ${name} válido.`, 'INVALID_CRM_IDENTIFIER');
  }
  return value;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_CRM_INPUT');
  }
  return value.trim();
}

function amount(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) fail(400, 'Informe uma estimativa inteira em unidades monetárias mínimas.', 'INVALID_CRM_AMOUNT');
  return value;
}

function scope(actor) {
  return [actor.companyId, actor.branchId];
}

function opportunity(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, partnerId: row.partner_id,
    partnerName: row.partner_name, partnerVersion: row.partner_version, title: row.title,
    estimatedAmountMinor: row.estimated_amount_minor === null ? null : Number(row.estimated_amount_minor),
    currency: row.currency, status: row.status, salesOrderId: row.sales_order_id,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function activeCustomer(client, actor, id) {
  const { rows: [partner] } = await client.query(
    'SELECT id, name, version, active, kind FROM erp_partner WHERE id = $1 AND company_id = $2 FOR SHARE',
    [identifier(id, 'um parceiro'), actor.companyId],
  );
  if (!partner) fail(404, 'Parceiro não encontrado nesta empresa.', 'CRM_PARTNER_NOT_FOUND');
  if (!partner.active || !['customer', 'both'].includes(partner.kind)) {
    fail(409, 'O parceiro precisa estar ativo e habilitado como cliente.', 'CRM_CUSTOMER_INELIGIBLE');
  }
  return partner;
}

async function insertEvent(client, opportunityId, action, actor, previous, next, reason = null, salesOrderId = null) {
  await client.query(
    `INSERT INTO erp_crm_opportunity_event (opportunity_id, action, actor_id, previous_status, next_status, reason, sales_order_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`, [opportunityId, action, actor.id, previous, next, reason, salesOrderId],
  );
}

async function queryOpportunityRegistry(db, actor, { status, currency, partnerId, minStageDays, cursor, limit } = {}) {
  authorize(actor);
  if (status !== undefined && !opportunityStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para filtrar as oportunidades.', 'INVALID_CRM_OPPORTUNITY_STATUS');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_CRM_CURRENCY');
  }
  const selectedPartner = partnerId === undefined ? undefined : identifier(partnerId, 'um parceiro').toLowerCase();
  const minimum = typeof minStageDays === 'string' && /^(0|[1-9]\d{0,3})$/.test(minStageDays) ? Number(minStageDays) : minStageDays;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 3650)) {
    fail(400, 'Informe um mínimo entre zero e 3650 dias completos na etapa.', 'INVALID_CRM_OPPORTUNITY_STAGE_AGE');
  }
  const anchor = cursor === undefined ? null : identifier(cursor, 'um cursor').toLowerCase();
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? opportunityLimit : limit;
  if (!Number.isInteger(size) || size < 1 || size > opportunityLimit) {
    fail(400, 'Informe um limite de 1 a 100 oportunidades.', 'INVALID_CRM_OPPORTUNITY_LIMIT');
  }
  const { rows } = await db.query(
    `WITH selected AS (
       SELECT opp.id, opp.status, opp.currency, opp.estimated_amount_minor, opp.sales_order_id, opp.updated_at,
         stage.entered_at, duration.days
       FROM erp_crm_opportunity opp
       LEFT JOIN LATERAL (
         SELECT occurred_at FROM erp_crm_opportunity_event
         WHERE $8::integer IS NOT NULL AND opp.status IN ('OPEN', 'QUALIFIED', 'PROPOSAL')
           AND opportunity_id = opp.id AND next_status = opp.status AND previous_status IS DISTINCT FROM next_status
         ORDER BY id DESC LIMIT 1
       ) transition ON true
       CROSS JOIN LATERAL (SELECT coalesce(transition.occurred_at, CASE WHEN opp.status = 'OPEN' THEN opp.created_at END) AS entered_at) stage
       CROSS JOIN LATERAL (SELECT floor(extract(epoch FROM statement_timestamp() - stage.entered_at) / 86400)::integer AS days) duration
       WHERE opp.company_id = $1 AND opp.branch_id = $2
       AND ($3::text IS NULL OR opp.status = $3)
       AND ($5::text IS NULL OR opp.currency = $5) AND ($6::uuid IS NULL OR opp.partner_id = $6)
       AND ($8::integer IS NULL OR duration.days >= $8)
     ), anchor AS (
       SELECT updated_at, id FROM erp_crm_opportunity WHERE company_id = $1 AND branch_id = $2 AND id = $7
     ), page AS (
       SELECT opportunity.*, candidates.entered_at, candidates.days FROM (
         SELECT id, entered_at, days FROM selected WHERE ($7::uuid IS NULL OR (updated_at, id) < (SELECT updated_at, id FROM anchor))
         ORDER BY updated_at DESC, id DESC LIMIT $4
       ) candidates
       JOIN erp_crm_opportunity opportunity USING (id)
     ), pipeline AS (
       SELECT status, currency, count(*)::text AS "opportunityCount",
         count(*) FILTER (WHERE estimated_amount_minor IS NULL)::text AS "missingEstimateCount",
         count(sales_order_id)::text AS "linkedSaleCount",
         coalesce(sum(estimated_amount_minor), 0)::text AS "estimatedTotalMinor", max(days)::text AS "maxStageDays"
       FROM selected GROUP BY status, currency
     )
     SELECT page.*, totals.summary, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS cursor_found FROM (
       SELECT coalesce(jsonb_agg(CASE WHEN $8::integer IS NULL THEN to_jsonb(pipeline) - 'maxStageDays' ELSE to_jsonb(pipeline) END
         ORDER BY status, currency), '[]') AS summary FROM pipeline
     ) totals LEFT JOIN page ON true ORDER BY page.updated_at DESC, page.id DESC`,
    [...scope(actor), status ?? null, size + 1, currency ?? null, selectedPartner ?? null, anchor, minimum ?? null],
  );
  if (!rows[0].cursor_found) fail(400, 'Informe um cursor desta filial.', 'INVALID_CRM_OPPORTUNITY_CURSOR');
  const opportunities = rows[0].id ? rows.slice(0, size).map(row => ({ ...opportunity(row),
    ...(minimum === undefined ? {} : { stageEnteredAt: row.entered_at, stageDays: row.days }),
  })) : [];
  const truncated = rows.length > size;
  return { filters: { status: status ?? null, ...(currency === undefined ? {} : { currency }),
    ...(selectedPartner === undefined ? {} : { partnerId: selectedPartner }),
    ...(minimum === undefined ? {} : { minStageDays: minimum }),
    ...(cursor === undefined ? {} : { cursor: anchor }), ...(limit === undefined ? {} : { limit: size }) },
    registry: { opportunities, truncated, summary: rows[0].summary,
      ...(truncated && (limit !== undefined || cursor !== undefined) ? { nextCursor: opportunities.at(-1).id } : {}) } };
}

export async function readOpportunityRegistry(db, actor, selection) {
  const { registry } = await queryOpportunityRegistry(db, actor, selection);
  return registry;
}

export async function listOpportunities(db, actor, selection) {
  const { opportunities } = await readOpportunityRegistry(db, actor, selection);
  return opportunities;
}

export async function exportOpportunityRegistry(db, actor, selection) {
  const { filters, registry } = await queryOpportunityRegistry(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

export async function getOpportunity(db, actor, id) {
  authorize(actor);
  const { rows: [row] } = await db.query(
    `SELECT o.*, coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
      'previousStatus', e.previous_status, 'nextStatus', e.next_status, 'reason', e.reason,
      'salesOrderId', e.sales_order_id, 'occurredAt', e.occurred_at) ORDER BY e.id)
      FROM erp_crm_opportunity_event e WHERE e.opportunity_id = o.id), '[]'::jsonb) AS history
     FROM erp_crm_opportunity o WHERE o.company_id = $1 AND o.branch_id = $2 AND o.id = $3`,
    [...scope(actor), identifier(id, 'uma oportunidade')],
  );
  if (!row) fail(404, 'Oportunidade não encontrada nesta filial.', 'CRM_OPPORTUNITY_NOT_FOUND');
  return { ...opportunity(row), history: row.history };
}

export async function createOpportunity(client, actor, { partnerId, title, estimatedAmountMinor, currency = 'BRL' }) {
  authorize(actor, 'crm_agent');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_CRM_CURRENCY');
  const partner = await activeCustomer(client, actor, partnerId);
  const id = randomUUID();
  await client.query(
    `INSERT INTO erp_crm_opportunity (id, company_id, branch_id, partner_id, partner_name, partner_version,
      title, estimated_amount_minor, currency, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'OPEN', $10)`,
    [id, ...scope(actor), partner.id, partner.name, partner.version, text(title, 'o título', 160), amount(estimatedAmountMinor), currency, actor.id],
  );
  await insertEvent(client, id, 'create', actor, null, 'OPEN');
  return getOpportunity(client, actor, id);
}

async function eligibleOrder(client, actor, partnerId, orderId) {
  const { rows: [order] } = await client.query(
    `SELECT id, snapshot->'customerPartner'->>'id' AS customer_id, snapshot->>'status' AS status
     FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE`,
    [...scope(actor), identifier(orderId, 'um pedido de venda')],
  );
  if (!order) fail(404, 'Pedido de venda não encontrado nesta filial.', 'CRM_SALE_NOT_FOUND');
  if (order.customer_id !== partnerId || !order.status || order.status === 'CANCELLED') {
    fail(409, 'O pedido precisa estar associado ao mesmo cliente cadastrado e disponível para vínculo.', 'CRM_SALE_INELIGIBLE');
  }
  return order.id;
}

export async function listEligibleSalesOrders(db, actor, opportunityId) {
  const current = await getOpportunity(db, actor, opportunityId);
  if (!['PROPOSAL', 'WON'].includes(current.status) || current.salesOrderId) return [];
  const { rows } = await db.query(
    `SELECT sale.id, sale.snapshot->>'customer' AS customer, sale.snapshot->>'status' AS status,
      sale.snapshot->>'totalMinor' AS total_minor, sale.snapshot->>'currency' AS currency
     FROM erp_sales_order sale
     WHERE sale.company_id = $1 AND sale.branch_id = $2 AND sale.snapshot->'customerPartner'->>'id' = $3::text
       AND sale.snapshot->>'status' <> 'CANCELLED'
       AND EXISTS (SELECT 1 FROM erp_partner partner WHERE partner.id = $3::uuid AND partner.company_id = $1
         AND partner.active AND partner.kind IN ('customer', 'both'))
       AND NOT EXISTS (SELECT 1 FROM erp_crm_opportunity linked WHERE linked.sales_order_id = sale.id)
     ORDER BY sale.updated_at DESC, sale.id DESC LIMIT 100`, [...scope(actor), current.partnerId],
  );
  return rows.map(row => ({ id: row.id, customer: row.customer, status: row.status,
    totalMinor: row.total_minor === null ? null : Number(row.total_minor), currency: row.currency }));
}

export async function actOnOpportunity(client, actor, id, action, { reason, salesOrderId }) {
  const transition = transitions.get(action);
  if (!transition) fail(400, 'Ação de CRM inválida.', 'INVALID_CRM_ACTION');
  authorize(actor, transition.role);
  const actionReason = text(reason, 'o motivo da ação', 400);
  const { rows: [row] } = await client.query(
    'SELECT * FROM erp_crm_opportunity WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE',
    [...scope(actor), identifier(id, 'uma oportunidade')],
  );
  if (!row) fail(404, 'Oportunidade não encontrada nesta filial.', 'CRM_OPPORTUNITY_NOT_FOUND');
  if (!transition.from.includes(row.status) || row.sales_order_id) {
    fail(409, 'A oportunidade não está no estado necessário para esta ação.', 'CRM_STATE_CONFLICT');
  }
  if (transition.role === 'crm_manager' && row.created_by === actor.id) {
    fail(403, 'O encerramento e o vínculo exigem um responsável diferente de quem criou a oportunidade.', 'CRM_SEGREGATION_REQUIRED');
  }
  if (action !== 'lose') await activeCustomer(client, actor, row.partner_id);
  if (salesOrderId !== undefined && !['win', 'link'].includes(action)) fail(400, 'Esta ação não aceita um pedido.', 'INVALID_CRM_INPUT');
  let link = null;
  if (action === 'link' || salesOrderId !== undefined) link = await eligibleOrder(client, actor, row.partner_id, salesOrderId);
  try {
    await client.query(
      'UPDATE erp_crm_opportunity SET status = $2, sales_order_id = $3, updated_at = clock_timestamp() WHERE id = $1',
      [id, transition.to, link],
    );
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'erp_crm_unique_linked_sales_order') {
      fail(409, 'O pedido já está vinculado a outra oportunidade.', 'CRM_SALE_ALREADY_LINKED');
    }
    throw error;
  }
  await insertEvent(client, id, action, actor, row.status, transition.to, actionReason, link);
  return getOpportunity(client, actor, id);
}
