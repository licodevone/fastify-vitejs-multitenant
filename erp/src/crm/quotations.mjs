import { randomUUID } from 'node:crypto';
import { findActiveCustomer } from '../master-data/index.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const productCode = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const maxMinor = BigInt(Number.MAX_SAFE_INTEGER);
const quotationStatuses = new Set(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED']);
const saleReadinessStatuses = new Set(['READY', 'BLOCKED', 'CONVERTED']);
const transitions = new Map([
  ['revise', { role: 'crm_agent', from: ['DRAFT', 'APPROVED', 'REJECTED'], to: 'DRAFT' }],
  ['submit', { role: 'crm_agent', from: ['DRAFT'], to: 'SUBMITTED' }],
  ['approve', { role: 'crm_manager', from: ['SUBMITTED'], to: 'APPROVED' }],
  ['reject', { role: 'crm_manager', from: ['SUBMITTED'], to: 'REJECTED' }],
]);

const eventJson = `jsonb_build_object('revision', h.revision, 'version', h.version, 'action', h.action,
  'status', h.status, 'actorId', h.actor_id, 'reason', h.reason, 'occurredAt', h.occurred_at)`;
const revisionJson = `jsonb_build_object('revision', p.revision, 'partnerName', p.partner_name, 'partnerVersion', p.partner_version,
  'lines', p.lines, 'totalMinor', p.total_minor::text, 'authoredBy', p.authored_by, 'authoredAt', p.authored_at)`;
const conversionJson = `jsonb_build_object('salesOrderId', conversion.sales_order_id, 'quotationRevision', conversion.quotation_revision,
  'quotationVersion', conversion.quotation_version, 'createdBy', conversion.created_by,
  'createdAt', conversion.created_at, 'reason', conversion.reason)`;

const fields = `q.id, q.opportunity_id AS "opportunityId", q.partner_id AS "partnerId",
  q.currency, q.revision, q.version, q.status, q.created_by AS "createdBy",
  q.created_at AS "createdAt", q.updated_at AS "updatedAt", r.partner_name AS "partnerName",
  r.partner_version AS "partnerVersion", r.lines, r.total_minor::text AS "totalMinor", r.authored_by AS "authoredBy",
  (SELECT ${conversionJson}
   FROM erp_crm_quotation_conversion conversion WHERE conversion.quotation_id = q.id) AS conversion`;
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

function authorizeSeller(actor) {
  if (actor?.role !== 'sales' || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à conversão de cotações.', 'QUOTATION_SALES_ACCESS_DENIED');
  }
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

async function readQuotationRegistry(db, actor, { opportunityId, status } = {}) {
  authorize(actor);
  if (status !== undefined && !quotationStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a cotação.', 'CRM_QUOTATION_INVALID_STATUS');
  }
  const filters = { opportunityId: opportunityId === undefined ? null : recordId(opportunityId), status: status ?? null };
  const { rows } = await db.query(`SELECT ${fields} ${fromRecords}
    WHERE q.company_id = $1 AND q.branch_id = $2 AND ($3::uuid IS NULL OR q.opportunity_id = $3)
      AND ($4::text IS NULL OR q.status = $4)
    ORDER BY q.updated_at DESC, q.id LIMIT 101`, [...scope(actor), filters.opportunityId, filters.status]);
  return { filters, quotations: rows.slice(0, 100), truncated: rows.length > 100 };
}

export async function listQuotations(db, actor, selection) {
  const { quotations, truncated } = await readQuotationRegistry(db, actor, selection);
  return { quotations, truncated };
}

export async function exportQuotationRegistry(db, actor, selection) {
  const registry = await readQuotationRegistry(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

const saleReadinessRows = `WITH candidates AS (
  SELECT q.id, q.opportunity_id AS "opportunityId", q.partner_id, q.updated_at,
    COALESCE(conversion.quotation_version, q.version) AS version, r.revision,
    CASE WHEN conversion.quotation_id IS NULL THEN q.status ELSE 'APPROVED' END AS status,
    q.currency, opportunity.title AS "opportunityTitle", r.partner_name AS "partnerName",
    r.lines, r.total_minor::text AS "totalMinor",
    CASE WHEN conversion.quotation_id IS NOT NULL THEN ${conversionJson} END AS conversion,
    products.unavailable AS "unavailableSkus",
    CASE WHEN conversion.quotation_id IS NOT NULL THEN ARRAY[]::text[] ELSE array_remove(ARRAY[
      CASE WHEN opportunity.status = 'LOST' THEN 'OPPORTUNITY_LOST' END,
      CASE WHEN opportunity.sales_order_id IS NOT NULL THEN 'OPPORTUNITY_ALREADY_LINKED' END,
      CASE WHEN (partner.active AND partner.kind IN ('customer', 'both')) IS NOT TRUE THEN 'CUSTOMER_UNAVAILABLE' END,
      CASE WHEN r.total_minor NOT BETWEEN 1 AND $3::numeric OR products.has_nonpositive_price THEN 'AMOUNT_UNSUPPORTED' END,
      CASE WHEN cardinality(products.unavailable) > 0 THEN 'PRODUCT_UNAVAILABLE' END
    ], NULL) END AS blockers
    FROM erp_crm_quotation q
    JOIN erp_crm_opportunity opportunity ON opportunity.id = q.opportunity_id
    LEFT JOIN erp_partner partner ON partner.id = q.partner_id AND partner.company_id = q.company_id
    LEFT JOIN erp_crm_quotation_conversion conversion ON conversion.quotation_id = q.id
    JOIN erp_crm_quotation_revision r ON r.quotation_id = q.id
      AND r.revision = COALESCE(conversion.quotation_revision, q.revision)
    CROSS JOIN LATERAL (
      SELECT COALESCE(array_agg(item->>'sku' ORDER BY item->>'sku') FILTER (WHERE product.sku IS NULL), '{}') AS unavailable,
        COALESCE(bool_or((item->>'unitPriceMinor')::numeric <= 0), false) AS has_nonpositive_price
      FROM jsonb_array_elements(CASE WHEN conversion.quotation_id IS NULL THEN r.lines ELSE '[]'::jsonb END) item
      LEFT JOIN erp_product product ON product.company_id = q.company_id AND product.sku = item->>'sku' AND product.active
    ) products
    WHERE q.company_id = $1 AND q.branch_id = $2 AND (q.status = 'APPROVED' OR conversion.quotation_id IS NOT NULL)
  ), readiness AS (
    SELECT candidates.*, CASE WHEN conversion IS NOT NULL THEN 'CONVERTED'
      WHEN cardinality(blockers) = 0 THEN 'READY' ELSE 'BLOCKED' END AS "readinessStatus"
    FROM candidates
  )`;

export async function listQuotationsForSale(db, actor) {
  authorizeSeller(actor);
  const { rows } = await db.query(`${saleReadinessRows} SELECT id, "opportunityId", version, revision, status,
    currency, "opportunityTitle", "partnerName", lines, "totalMinor", conversion
    FROM readiness WHERE "readinessStatus" <> 'BLOCKED'
    ORDER BY (conversion IS NOT NULL), updated_at DESC, id LIMIT 101`, [...scope(actor), maxMinor.toString()]);
  return { quotations: rows.slice(0, 100), truncated: rows.length > 100 };
}

export async function readQuotationSaleReadiness(db, actor, { status, partnerId, opportunityId, cursor, limit } = {}) {
  authorizeSeller(actor);
  if (status !== undefined && !saleReadinessStatuses.has(status)) {
    fail(400, 'Informe uma situação de prontidão válida para a cotação.', 'QUOTATION_INVALID_SALE_READINESS_STATUS');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? 100 : limit;
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um limite de 1 a 100 cotações.', 'QUOTATION_INVALID_SALE_READINESS_LIMIT');
  }
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ partnerId, opportunityId, cursor })
    .filter(([, value]) => value !== undefined).map(([key, value]) => [key, recordId(value).toLowerCase()])),
  ...(limit === undefined ? {} : { limit: size }) };
  const { rows: [report] } = await db.query(`${saleReadinessRows}, scoped AS (
    SELECT * FROM readiness
    WHERE ($5::uuid IS NULL OR partner_id = $5) AND ($6::uuid IS NULL OR "opportunityId" = $6)
  ), filtered AS (
    SELECT * FROM scoped WHERE $4::text IS NULL OR "readinessStatus" = $4
  ), anchor AS (
    SELECT id, updated_at, conversion IS NOT NULL AS converted FROM scoped WHERE id = $7::uuid
  ), page AS (
    SELECT filtered.* FROM filtered WHERE $7::uuid IS NULL OR EXISTS (
      SELECT 1 FROM anchor WHERE (filtered.conversion IS NOT NULL) > anchor.converted
        OR ((filtered.conversion IS NOT NULL) = anchor.converted AND (
          filtered.updated_at < anchor.updated_at OR (filtered.updated_at = anchor.updated_at AND filtered.id > anchor.id)
        ))
    )
    ORDER BY (conversion IS NOT NULL), updated_at DESC, id LIMIT $8
  ) SELECT ARRAY(SELECT to_jsonb(page) - ARRAY['updated_at', 'partner_id'] FROM page
    ORDER BY (conversion IS NOT NULL), updated_at DESC, id) AS quotations,
    ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
    (SELECT count(*)::text FROM filtered) AS "filteredCount",
    jsonb_build_object('ready', count(*) FILTER (WHERE "readinessStatus" = 'READY')::text,
      'blocked', count(*) FILTER (WHERE "readinessStatus" = 'BLOCKED')::text,
      'converted', count(*) FILTER (WHERE "readinessStatus" = 'CONVERTED')::text) AS summary
  FROM scoped`, [...scope(actor), maxMinor.toString(), status ?? null,
    filters.partnerId ?? null, filters.opportunityId ?? null, filters.cursor ?? null, size + 1]);
  if (!report.cursorFound) fail(400, 'Use um cursor de cotação do recorte desta filial.', 'QUOTATION_INVALID_SALE_READINESS_CURSOR');
  const quotations = report.quotations.slice(0, size);
  const truncated = report.quotations.length > size;
  const paged = limit !== undefined || cursor !== undefined;
  return { schemaVersion: 1, filters, summary: report.summary, quotations, truncated,
    ...(paged ? { filteredCount: report.filteredCount, nextCursor: truncated ? quotations.at(-1).id : null }
      : truncated ? { nextCursor: quotations.at(-1).id } : {}) };
}

export async function convertQuotationToSale(client, actor, id, payload, createDraft) {
  authorizeSeller(actor);
  if (Object.keys(payload).some(key => !['version', 'reason'].includes(key))
      || !Number.isSafeInteger(payload.version) || payload.version < 1) {
    fail(400, 'Informe somente a versão aprovada e a justificativa.', 'QUOTATION_INVALID_CONVERSION');
  }
  const reason = reasonText(payload.reason);
  const params = [...scope(actor), recordId(id)];
  const { rows: [quote] } = await client.query(`SELECT ${fields} ${fromRecords}
    WHERE q.company_id = $1 AND q.branch_id = $2 AND q.id = $3 FOR UPDATE OF q`, params);
  if (!quote) fail(404, 'Cotação não encontrada nesta filial.', 'QUOTATION_NOT_FOUND');
  // Leia a conversão em outro comando após obter o bloqueio para observar decisões concorrentes confirmadas.
  const existing = await client.query('SELECT 1 FROM erp_crm_quotation_conversion WHERE quotation_id = $1', [id]);
  if (existing.rowCount) fail(409, 'A cotação já originou um pedido.', 'QUOTATION_ALREADY_CONVERTED');
  if (quote.status !== 'APPROVED' || quote.version !== payload.version) {
    fail(409, 'Recarregue a versão aprovada da cotação antes de converter.', 'QUOTATION_STATE_CONFLICT');
  }
  const { rows: [opportunity] } = await client.query(
    `SELECT status, sales_order_id FROM erp_crm_opportunity WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR SHARE`,
    [...scope(actor), quote.opportunityId],
  );
  if (!opportunity || opportunity.status === 'LOST' || opportunity.sales_order_id) {
    fail(409, 'A oportunidade foi perdida ou já está vinculada a um pedido.', 'QUOTATION_OPPORTUNITY_UNAVAILABLE');
  }
  if (BigInt(quote.totalMinor) > maxMinor || quote.lines.some(line => BigInt(line.unitPriceMinor) < 1n)) {
    fail(409, 'O pedido de venda exige preços positivos e total dentro do limite de precisão.', 'QUOTATION_SALE_AMOUNT_UNSUPPORTED');
  }
  await findActiveCustomer(client, actor, quote.partnerId);
  await requireProducts(client, actor, quote.lines);
  const items = quote.lines.map(({ sku, quantity, unitPriceMinor }) => ({ sku, quantity, unitPriceMinor: Number(unitPriceMinor) }));
  const order = await createDraft(client, actor, { customerId: quote.partnerId, currency: quote.currency, items });
  const { rows: [conversion] } = await client.query(
    `INSERT INTO erp_crm_quotation_conversion
       (company_id, branch_id, quotation_id, quotation_revision, quotation_version, sales_order_id, created_by, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING sales_order_id AS "salesOrderId", quotation_revision AS "quotationRevision", quotation_version AS "quotationVersion",
       created_by AS "createdBy", created_at AS "createdAt", reason`,
    [...params, quote.revision, quote.version, order.id, actor.id, reason],
  );
  return { conversion, order };
}

export async function getQuotation(db, actor, id) {
  authorize(actor);
  const { rows: [quote] } = await db.query(`SELECT ${fields},
    ARRAY(SELECT ${eventJson}
      FROM erp_crm_quotation_event h WHERE h.quotation_id = q.id ORDER BY h.version DESC LIMIT 100) AS history,
    ARRAY(SELECT ${revisionJson}
      FROM erp_crm_quotation_revision p WHERE p.quotation_id = q.id ORDER BY p.revision DESC LIMIT 100) AS revisions
    ${fromRecords} WHERE q.company_id = $1 AND q.branch_id = $2 AND q.id = $3`, [...scope(actor), recordId(id)]);
  if (!quote) fail(404, 'Cotação não encontrada nesta filial.', 'QUOTATION_NOT_FOUND');
  return { ...quote, historyTruncated: quote.version > quote.history.length, revisionsTruncated: quote.revision > quote.revisions.length };
}

export async function exportQuotationRevisionDossier(db, actor, id, revision) {
  authorize(actor);
  const quotationId = recordId(id);
  const number = typeof revision === 'string' ? Number(revision) : revision;
  if (!Number.isInteger(number) || number < 1 || number > 2147483647
    || (typeof revision === 'string' && revision !== String(number))) {
    fail(400, 'Informe um número de revisão válido.', 'QUOTATION_INVALID_REVISION');
  }
  const { rows: [report] } = await db.query(`SELECT q.id AS "quotationId", q.opportunity_id AS "opportunityId",
    q.partner_id AS "partnerId", q.currency, ${revisionJson} AS snapshot,
    ARRAY(SELECT ${eventJson} FROM erp_crm_quotation_event h
      WHERE h.quotation_id = q.id AND h.revision = p.revision ORDER BY h.version DESC LIMIT 101) AS history,
    (SELECT ${conversionJson} FROM erp_crm_quotation_conversion conversion
      WHERE conversion.quotation_id = q.id AND conversion.quotation_revision = p.revision) AS conversion
    FROM erp_crm_quotation q JOIN erp_crm_quotation_revision p ON p.quotation_id = q.id AND p.revision = $4
    WHERE q.company_id = $1 AND q.branch_id = $2 AND q.id = $3`, [...scope(actor), quotationId, number]);
  if (!report) fail(404, 'Revisão da cotação não encontrada nesta filial.', 'QUOTATION_REVISION_NOT_FOUND');
  const { history, ...dossier } = report;
  return { schemaVersion: 1, ...dossier, history: history.slice(0, 100), historyTruncated: history.length > 100 };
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
