import { randomUUID } from 'node:crypto';
import { findActiveCustomer } from '../master-data/index.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const productCode = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const maxMinor = BigInt(Number.MAX_SAFE_INTEGER);
const transitions = new Map([
  ['revise', { role: 'crm_agent', from: ['DRAFT', 'APPROVED', 'REJECTED'], to: 'DRAFT' }],
  ['submit', { role: 'crm_agent', from: ['DRAFT'], to: 'SUBMITTED' }],
  ['approve', { role: 'crm_manager', from: ['SUBMITTED'], to: 'APPROVED' }],
  ['reject', { role: 'crm_manager', from: ['SUBMITTED'], to: 'REJECTED' }],
]);

const fields = `q.id, q.opportunity_id AS "opportunityId", q.partner_id AS "partnerId",
  q.currency, q.revision, q.version, q.status, q.created_by AS "createdBy",
  q.created_at AS "createdAt", q.updated_at AS "updatedAt", r.partner_name AS "partnerName",
  r.partner_version AS "partnerVersion", r.lines, r.total_minor::text AS "totalMinor", r.authored_by AS "authoredBy"`;
const fromRecords = `FROM erp_crm_quotation q JOIN erp_crm_quotation_revision r
  ON r.quotation_id = q.id AND r.revision = q.revision`;

function authorize(actor, role) {
  if (!['crm_agent', 'crm_manager'].includes(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso a esta ação de cotação.', 'QUOTATION_ACCESS_DENIED');
  }
}

function scope(actor) {
  return [actor.companyId, actor.branchId];
}

function recordId(value) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'QUOTATION_INVALID_ID');
  return value;
}

function reasonText(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400 || value.includes('\0')) {
    fail(400, 'Informe a justificativa com até 400 caracteres.', 'QUOTATION_INVALID_REASON');
  }
  return value.trim();
}

function quoteLines(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    fail(400, 'Informe de 1 a 100 itens de cotação.', 'QUOTATION_INVALID_LINES');
  }
  const skus = new Set();
  let total = 0n;
  const lines = value.map(line => {
    if (!line || typeof line !== 'object' || Object.keys(line).some(key => !['sku', 'quantity', 'unitPriceMinor'].includes(key))
      || typeof line.sku !== 'string' || !productCode.test(line.sku.trim()) || !Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      fail(400, 'Informe SKU e quantidade inteira positiva por item.', 'QUOTATION_INVALID_LINE');
    }
    const sku = line.sku.trim();
    const unit = typeof line.unitPriceMinor === 'number' && Number.isSafeInteger(line.unitPriceMinor) ? String(line.unitPriceMinor) : line.unitPriceMinor;
    if (typeof unit !== 'string' || !/^(0|[1-9]\d{0,15})$/.test(unit) || BigInt(unit) > maxMinor) {
      fail(400, 'O preço unitário deve ser um inteiro em unidades monetárias mínimas.', 'QUOTATION_INVALID_PRICE');
    }
    if (skus.has(sku)) fail(400, 'Use somente uma linha por SKU.', 'QUOTATION_DUPLICATE_SKU');
    skus.add(sku);
    const lineAmount = BigInt(unit) * BigInt(line.quantity);
    total += lineAmount;
    return { sku, quantity: line.quantity, unitPriceMinor: unit, totalMinor: lineAmount.toString() };
  });
  return { lines, totalMinor: total.toString() };
}

async function eligibleOpportunity(client, actor, opportunityId) {
  const { rows: [opportunity] } = await client.query(
    `SELECT partner_id, currency, status FROM erp_crm_opportunity
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE`, [...scope(actor), recordId(opportunityId)],
  );
  if (!opportunity) fail(404, 'Oportunidade não encontrada nesta filial.', 'QUOTATION_OPPORTUNITY_NOT_FOUND');
  if (!['OPEN', 'QUALIFIED', 'PROPOSAL'].includes(opportunity.status)) {
    fail(409, 'A oportunidade já foi encerrada.', 'QUOTATION_OPPORTUNITY_CLOSED');
  }
  return { ...opportunity, partner: await findActiveCustomer(client, actor, opportunity.partner_id) };
}

async function requireProducts(client, actor, lines) {
  const products = await client.query(`SELECT sku FROM erp_product WHERE company_id = $1 AND active AND sku = ANY($2::text[])
    ORDER BY sku FOR SHARE`, [actor.companyId, lines.map(line => line.sku)]);
  if (products.rowCount !== lines.length) fail(409, 'Todos os itens precisam estar ativos no cadastro de produtos.', 'QUOTATION_PRODUCT_UNAVAILABLE');
}

async function addRevision(client, actor, id, revision, partner, prices) {
  await client.query(`INSERT INTO erp_crm_quotation_revision
    (quotation_id, revision, partner_name, partner_version, lines, total_minor, authored_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, revision, partner.name, partner.version, JSON.stringify(prices.lines), prices.totalMinor, actor.id]);
}

async function addEvent(client, actor, id, { revision, version, status }, action, reason) {
  await client.query(`INSERT INTO erp_crm_quotation_event (quotation_id, revision, version, action, status, actor_id, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, revision, version, action, status, actor.id, reason]);
}

export async function listQuotations(db, actor, { opportunityId } = {}) {
  authorize(actor);
  const { rows } = await db.query(`SELECT ${fields} ${fromRecords}
    WHERE q.company_id = $1 AND q.branch_id = $2 AND ($3::uuid IS NULL OR q.opportunity_id = $3)
    ORDER BY q.updated_at DESC, q.id LIMIT 101`, [...scope(actor), opportunityId === undefined ? null : recordId(opportunityId)]);
  return { quotations: rows.slice(0, 100), truncated: rows.length > 100 };
}

export async function getQuotation(db, actor, id) {
  authorize(actor);
  const { rows: [quote] } = await db.query(`SELECT ${fields},
    ARRAY(SELECT jsonb_build_object('revision', h.revision, 'version', h.version, 'action', h.action,
      'status', h.status, 'actorId', h.actor_id, 'reason', h.reason, 'occurredAt', h.occurred_at)
      FROM erp_crm_quotation_event h WHERE h.quotation_id = q.id ORDER BY h.version DESC LIMIT 100) AS history,
    ARRAY(SELECT jsonb_build_object('revision', p.revision, 'partnerName', p.partner_name, 'partnerVersion', p.partner_version,
      'lines', p.lines, 'totalMinor', p.total_minor::text, 'authoredBy', p.authored_by, 'authoredAt', p.authored_at)
      FROM erp_crm_quotation_revision p WHERE p.quotation_id = q.id ORDER BY p.revision DESC LIMIT 100) AS revisions
    ${fromRecords} WHERE q.company_id = $1 AND q.branch_id = $2 AND q.id = $3`, [...scope(actor), recordId(id)]);
  if (!quote) fail(404, 'Cotação não encontrada nesta filial.', 'QUOTATION_NOT_FOUND');
  return { ...quote, historyTruncated: quote.version > quote.history.length, revisionsTruncated: quote.revision > quote.revisions.length };
}

export async function createQuotation(client, actor, payload) {
  authorize(actor, 'crm_agent');
  if (Object.keys(payload).some(key => !['opportunityId', 'lines', 'reason'].includes(key))) {
    fail(400, 'Informe somente os campos de abertura da cotação.', 'QUOTATION_INVALID_FIELDS');
  }
  const reason = reasonText(payload.reason);
  const prices = quoteLines(payload.lines);
  const opportunityId = recordId(payload.opportunityId);
  const opportunity = await eligibleOpportunity(client, actor, opportunityId);
  await requireProducts(client, actor, prices.lines);
  const id = randomUUID();
  const created = await client.query(`INSERT INTO erp_crm_quotation
    (id, company_id, branch_id, opportunity_id, partner_id, currency, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (opportunity_id) DO NOTHING RETURNING revision, version, status`,
  [id, ...scope(actor), opportunityId, opportunity.partner_id, opportunity.currency, actor.id]);
  if (!created.rowCount) fail(409, 'A oportunidade já possui uma cotação. Registre uma revisão.', 'QUOTATION_ALREADY_EXISTS');
  await addRevision(client, actor, id, 1, opportunity.partner, prices);
  await addEvent(client, actor, id, created.rows[0], 'create', reason);
  return getQuotation(client, actor, id);
}

export async function actOnQuotation(client, actor, id, action, payload) {
  const transition = transitions.get(action);
  if (!transition) fail(400, 'Ação de cotação inválida.', 'QUOTATION_INVALID_ACTION');
  authorize(actor, transition.role);
  if (Object.keys(payload).some(key => !['version', 'lines', 'reason'].includes(key))) {
    fail(400, 'Informe somente os campos da ação de cotação.', 'QUOTATION_INVALID_FIELDS');
  }
  const reason = reasonText(payload.reason);
  const prices = action === 'revise' ? quoteLines(payload.lines) : null;
  if (!Number.isSafeInteger(payload.version) || payload.version < 1 || (!prices && payload.lines !== undefined)) {
    fail(400, 'Informe a versão atual e somente os campos da ação.', 'QUOTATION_INVALID_VERSION');
  }
  const { rows: [current] } = await client.query(`SELECT ${fields} ${fromRecords}
    WHERE q.company_id = $1 AND q.branch_id = $2 AND q.id = $3 FOR UPDATE OF q`, [...scope(actor), recordId(id)]);
  if (!current) fail(404, 'Cotação não encontrada nesta filial.', 'QUOTATION_NOT_FOUND');
  if (current.version !== payload.version || !transition.from.includes(current.status)) {
    fail(409, 'A cotação mudou de versão ou situação. Recarregue antes de continuar.', 'QUOTATION_STATE_CONFLICT');
  }
  if (transition.role === 'crm_manager' && (current.createdBy === actor.id || current.authoredBy === actor.id)) {
    fail(403, 'A decisão exige um responsável diferente de quem elaborou a cotação.', 'QUOTATION_SEGREGATION_REQUIRED');
  }
  let revision = current.revision;
  if (action !== 'reject') {
    const opportunity = await eligibleOpportunity(client, actor, current.opportunityId);
    await requireProducts(client, actor, prices?.lines ?? current.lines);
    if (prices) await addRevision(client, actor, id, ++revision, opportunity.partner, prices);
  }
  const { rows: [updated] } = await client.query(`UPDATE erp_crm_quotation SET revision = $2, status = $3,
    version = version + 1, updated_at = clock_timestamp() WHERE id = $1 RETURNING revision, version, status`, [id, revision, transition.to]);
  await addEvent(client, actor, id, updated, action, reason);
  return getQuotation(client, actor, id);
}
