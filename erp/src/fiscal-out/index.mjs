import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isValidBrazilianCnpj, normalizeBrazilianCnpj } from '../localization/brasil.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const draftStatuses = new Set(['DRAFT', 'READY', 'CANCELLED']);
const lineStatuses = new Set(['MATCHED', 'CHANGED', 'ADDED', 'REMOVED']);
const draftReaders = ['billing', 'fiscal_reviewer'];
const originIssues = new Set(['FISCAL_OUT_SALE_NOT_FOUND', 'FISCAL_OUT_INVOICE_NOT_FOUND', 'FISCAL_OUT_INVOICE_UNAVAILABLE',
  'FISCAL_OUT_CUSTOMER_REQUIRED', 'FISCAL_OUT_CUSTOMER_STALE', 'FISCAL_OUT_INVOICE_TOTAL_MISMATCH']);
const draftRegistryLimit = 100;
const draftRegistryColumns = `id, sale_id AS "saleId", status, environment, created_at AS "createdAt",
  reviewed_at AS "reviewedAt", cancelled_at AS "cancelledAt"`;
const visibleDraftColumns = `id, company_id, branch_id, sale_id, invoice_id, environment, verification, customer_snapshot, currency,
  invoice_total_minor, line_snapshot, created_by, created_at,
  CASE WHEN ends_at IS NULL THEN status WHEN cancelled_at < ends_at THEN 'CANCELLED'
    WHEN reviewed_at < ends_at THEN 'READY' ELSE 'DRAFT' END AS status,
  CASE WHEN ends_at IS NULL OR reviewed_at < ends_at THEN reviewed_at END AS reviewed_at,
  CASE WHEN ends_at IS NULL OR reviewed_at < ends_at THEN reviewed_by END AS reviewed_by,
  CASE WHEN ends_at IS NULL OR reviewed_at < ends_at THEN review_reason END AS review_reason,
  CASE WHEN ends_at IS NULL OR cancelled_at < ends_at THEN cancelled_at END AS cancelled_at,
  CASE WHEN ends_at IS NULL OR cancelled_at < ends_at THEN cancelled_by END AS cancelled_by,
  CASE WHEN ends_at IS NULL OR cancelled_at < ends_at THEN cancellation_reason END AS cancellation_reason`;

function validateDraftCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_FISCAL_OUT_CUTOFF');
  }
}

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta ação de preparação fiscal.', 'FISCAL_OUT_ACCESS_DENIED');
}

function allowFields(payload, names) {
  if (Object.keys(payload).some(key => !names.includes(key))) {
    fail(400, 'Use somente os campos previstos para a preparação fiscal de saída.', 'INVALID_FISCAL_OUT_FIELDS');
  }
}

function label(value, limit, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${limit} caracteres.`, 'INVALID_FISCAL_OUT_FIELD');
  }
  return value.trim();
}

function identifier(value, code) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(404, 'Registro de origem ou preparação fiscal não encontrado.', code);
  return value;
}

function expose(row) {
  return {
    id: row.id, saleId: row.sale_id, invoiceId: row.invoice_id, status: row.status, environment: row.environment,
    verification: row.verification, customer: row.customer_snapshot, currency: row.currency,
    invoiceTotalMinor: Number(row.invoice_total_minor), lines: row.line_snapshot,
    createdBy: row.created_by, createdAt: row.created_at, reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at,
    reviewReason: row.review_reason, cancelledBy: row.cancelled_by, cancelledAt: row.cancelled_at,
    cancellationReason: row.cancellation_reason,
  };
}

function positive(value) { return Number.isSafeInteger(value) && value > 0; }

function lineKey({ shipmentId, sku }) {
  return JSON.stringify([shipmentId, sku]);
}

async function readOrigin(client, actor, saleId, invoiceId, { lock = true } = {}) {
  const lockClause = lock ? ' FOR SHARE' : '';
  const { rows: [origin] } = await client.query(
    `SELECT snapshot FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND id = $3${lockClause}`,
    [actor.companyId, actor.branchId, saleId],
  );
  if (!origin) fail(404, 'Venda não encontrada na filial.', 'FISCAL_OUT_SALE_NOT_FOUND');
  const { snapshot: sale } = origin;
  const invoice = sale.invoices.find(record => record.id === invoiceId);
  if (!invoice) fail(404, 'Fatura operacional não encontrada na venda.', 'FISCAL_OUT_INVOICE_NOT_FOUND');
  if (sale.currency !== 'BRL' || sale.returns.some(record => record.invoiceId === invoice.id)) {
    fail(409, 'O piloto aceita somente faturas em reais sem devolução registrada.', 'FISCAL_OUT_INVOICE_UNAVAILABLE');
  }
  if (!sale.customerPartner || typeof sale.customerPartner.id !== 'string' || !uuid.test(sale.customerPartner.id)) {
    fail(409, 'A venda deve estar vinculada ao cadastro do cliente.', 'FISCAL_OUT_CUSTOMER_REQUIRED');
  }
  const { rows: [customer] } = await client.query(
    `SELECT id, name, version, tax_id FROM erp_partner WHERE company_id = $1 AND id = $2
     AND active AND kind IN ('customer', 'both')${lockClause}`, [actor.companyId, sale.customerPartner.id],
  );
  if (!customer || customer.version !== sale.customerPartner.version || customer.name !== sale.customerPartner.name
    || !isValidBrazilianCnpj(customer.tax_id)) {
    fail(409, 'O cadastro brasileiro do cliente não está ativo ou diverge da versão da venda.', 'FISCAL_OUT_CUSTOMER_STALE');
  }
  const lines = invoice.items.map(({ sku, shipmentId, quantity, unitPriceMinor, totalMinor }, index) => ({
    line: index + 1, sku, shipmentId, quantity, unitPriceMinor, totalMinor,
  }));
  if (!positive(invoice.totalMinor) || lines.length === 0 || new Set(lines.map(lineKey)).size !== lines.length
      || lines.some(line => typeof line.sku !== 'string' || !line.sku || typeof line.shipmentId !== 'string' || !line.shipmentId
        || !positive(line.quantity) || !positive(line.unitPriceMinor) || !positive(line.totalMinor)
        || BigInt(line.quantity) * BigInt(line.unitPriceMinor) !== BigInt(line.totalMinor))
      || lines.reduce((sum, line) => sum + BigInt(line.totalMinor), 0n) !== BigInt(invoice.totalMinor)) {
    fail(409, 'As linhas e os valores da fatura de origem são inconsistentes.', 'FISCAL_OUT_INVOICE_TOTAL_MISMATCH');
  }
  return {
    customer: { id: customer.id, name: customer.name, version: customer.version, taxId: normalizeBrazilianCnpj(customer.tax_id) },
    currency: sale.currency, invoiceTotalMinor: invoice.totalMinor, lines,
  };
}

async function readOutboundFiscalDrafts(db, actor, { saleId, status, limit, cursor, asOf } = {}, columns) {
  authorize(actor, draftReaders);
  validateDraftCutoff(asOf);
  const selectedSale = saleId === undefined ? null : identifier(saleId, 'FISCAL_OUT_SALE_NOT_FOUND').toLowerCase();
  if (status !== undefined && !draftStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a preparação fiscal de saída.', 'INVALID_FISCAL_OUT_STATUS');
  }
  const size = limit === undefined ? draftRegistryLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > draftRegistryLimit) {
    fail(400, 'Informe um limite de 1 a 100 preparações.', 'INVALID_FISCAL_OUT_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a lista de preparações.', 'INVALID_FISCAL_OUT_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined || asOf !== undefined;
  const { rows } = await db.query(`WITH cutoff AS (
      SELECT (($8::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    ), scoped AS NOT MATERIALIZED (
      SELECT ${visibleDraftColumns} FROM erp_outbound_fiscal_draft CROSS JOIN cutoff WHERE company_id = $1 AND branch_id = $2
        AND ($3::uuid IS NULL OR sale_id = $3)
        AND (ends_at IS NULL OR created_at < ends_at)
    ), anchor AS (
      SELECT created_at, id FROM scoped WHERE id = $6::uuid
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM scoped WHERE $4::text IS NULL OR status = $4
    ), page AS (
      SELECT ${columns}, created_at AS sort_at FROM filtered WHERE $6::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY created_at DESC, id DESC LIMIT $5
    ) SELECT page.*,
      CASE WHEN $7::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
      ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT 1) report LEFT JOIN page ON true ORDER BY sort_at DESC, id DESC`,
    [actor.companyId, actor.branchId, selectedSale, status ?? null, size + 1, cursor ?? null, paged, asOf ?? null]);
  const { cursorFound, filteredCount } = rows[0];
  if (!cursorFound) fail(400, 'Use um cursor da filial e da venda consultadas.', 'INVALID_FISCAL_OUT_CURSOR');
  const drafts = rows[0].id ? rows.slice(0, size).map(({ sort_at, filteredCount, cursorFound, ...draft }) => draft) : [];
  const truncated = rows.length > size;
  return { drafts, truncated, pagination: paged ? { truncated, filteredCount,
    nextCursor: truncated ? drafts.at(-1).id : null } : {}, filters: { saleId: selectedSale, status: status ?? null,
    ...(limit !== undefined ? { limit: size } : {}), ...(cursor !== undefined ? { cursor: cursor.toLowerCase() } : {}),
    ...(asOf === undefined ? {} : { asOf }) } };
}

export async function listOutboundFiscalDrafts(db, actor, selection) {
  return (await readOutboundFiscalDraftPage(db, actor, selection)).drafts;
}

export async function readOutboundFiscalDraftPage(db, actor, selection) {
  const { drafts, pagination, filters } = await readOutboundFiscalDrafts(db, actor, selection, '*');
  return { drafts: drafts.map(expose), ...pagination, ...(filters.asOf === undefined ? {} : { asOf: filters.asOf }) };
}

export async function exportOutboundFiscalDraftRegistry(db, actor, selection) {
  const { drafts, filters, truncated, pagination } = await readOutboundFiscalDrafts(db, actor, selection, draftRegistryColumns);
  return { schemaVersion: 1, filters, drafts, truncated, ...pagination };
}

export async function exportOutboundFiscalDraftDossier(db, actor, id, { asOf } = {}) {
  const draft = await readDraft(db, actor, id, asOf);
  return { schemaVersion: 1, draft: expose(draft), ...(asOf === undefined ? {} : { asOf }) };
}

async function readDraft(db, actor, id, asOf) {
  authorize(actor, draftReaders);
  validateDraftCutoff(asOf);
  const { rows: [draft] } = await db.query(
    `WITH cutoff AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
     SELECT ${visibleDraftColumns} FROM erp_outbound_fiscal_draft CROSS JOIN cutoff
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND (ends_at IS NULL OR created_at < ends_at)`,
    [actor.companyId, actor.branchId, identifier(id, 'FISCAL_OUT_DRAFT_NOT_FOUND'), asOf ?? null],
  );
  if (!draft) fail(404, 'Preparação fiscal não encontrada na filial.', 'FISCAL_OUT_DRAFT_NOT_FOUND');
  return draft;
}

function changedSections(draft, origin) {
  const changes = [];
  if (!isDeepStrictEqual(origin.customer, draft.customer_snapshot)) changes.push('CUSTOMER');
  if (origin.currency !== draft.currency || origin.invoiceTotalMinor !== Number(draft.invoice_total_minor)) changes.push('TOTAL');
  if (!isDeepStrictEqual(origin.lines, draft.line_snapshot)) changes.push('LINES');
  return changes;
}

function compareLines(recorded, current) {
  const pairs = new Map(recorded.map(line => [lineKey(line), { recorded: line, current: null }]));
  for (const line of current) {
    const key = lineKey(line);
    const pair = pairs.get(key) ?? { recorded: null };
    pairs.set(key, { ...pair, current: line });
  }
  const summary = { matched: 0, changed: 0, added: 0, removed: 0 };
  const rows = [...pairs.values()].map(pair => {
    const { recorded, current } = pair;
    const changedFields = recorded && current ? ['line', 'quantity', 'unitPriceMinor', 'totalMinor']
      .filter(field => recorded[field] !== current[field]) : [];
    const status = !recorded ? 'ADDED' : !current ? 'REMOVED' : changedFields.length ? 'CHANGED' : 'MATCHED';
    summary[status.toLowerCase()] += 1;
    const { sku, shipmentId } = recorded ?? current;
    return { sku, shipmentId, status, changedFields, ...pair };
  });
  return { summary, rows };
}

function sumByShipment(lines) {
  const shipments = new Map();
  for (const { shipmentId, totalMinor } of lines) {
    if (!shipments.has(shipmentId)) shipments.set(shipmentId, { count: 0, amount: 0n });
    const group = shipments.get(shipmentId);
    group.count++;
    group.amount += BigInt(totalMinor);
  }
  return shipments;
}

function compareShipmentTotals(recorded, current, currency) {
  const before = sumByShipment(recorded);
  const after = sumByShipment(current);
  const rows = [...new Set([...before.keys(), ...after.keys()])].sort().map(shipmentId => {
    const saved = before.get(shipmentId);
    const origin = after.get(shipmentId);
    const recordedMinor = saved?.amount ?? 0n;
    const currentMinor = origin?.amount ?? 0n;
    return { shipmentId, recordedLineCount: saved?.count ?? 0, currentLineCount: origin?.count ?? 0,
      recordedMinor: String(recordedMinor), currentMinor: String(currentMinor), changeMinor: String(currentMinor - recordedMinor) };
  });
  return { currency, rows };
}

export async function inspectOutboundFiscalDraft(db, actor, id, { shipmentTotals, lineStatus, shipmentId } = {}) {
  const draft = await readDraft(db, actor, id);
  if (shipmentTotals !== undefined && shipmentTotals !== '1') {
    fail(400, 'Use shipmentTotals=1 para consultar os valores por expedição.', 'INVALID_FISCAL_OUT_SHIPMENT_TOTALS');
  }
  if (lineStatus !== undefined && !lineStatuses.has(lineStatus)) {
    fail(400, 'Informe uma situação válida para comparar as linhas.', 'INVALID_FISCAL_OUT_LINE_STATUS');
  }
  const shipment = shipmentId === undefined ? undefined : label(shipmentId, 120, 'o identificador completo da expedição');
  const filters = { ...(lineStatus === undefined ? {} : { lineStatus }), ...(shipment === undefined ? {} : { shipmentId: shipment }) };
  const filtered = Object.keys(filters).length > 0;
  const report = { schemaVersion: 1, draftId: draft.id, status: draft.status, environment: draft.environment,
    verification: draft.verification, ...(filtered ? { filters } : {}) };
  let origin;
  try {
    origin = await readOrigin(db, actor, draft.sale_id, draft.invoice_id, { lock: false });
  } catch (error) {
    if (!originIssues.has(error.code)) throw error;
    return { ...report, comparisonStatus: 'UNAVAILABLE', originIssue: error.code, changedSections: [], lineComparison: null,
      ...(shipmentTotals === '1' ? { shipmentComparison: null } : {}), canReview: false };
  }
  const changes = changedSections(draft, origin);
  const comparison = compareLines(draft.line_snapshot, origin.lines);
  const rows = filtered ? comparison.rows.filter(row => (lineStatus === undefined || row.status === lineStatus)
    && (shipment === undefined || row.shipmentId === shipment)) : comparison.rows;
  return { ...report, comparisonStatus: changes.length ? 'CHANGED' : 'MATCHED', originIssue: null, changedSections: changes,
    lineComparison: { summary: comparison.summary, rows, ...(filtered ? { filteredCount: rows.length } : {}) },
    ...(shipmentTotals === '1' ? { shipmentComparison: compareShipmentTotals(draft.line_snapshot, origin.lines, origin.currency) } : {}),
    canReview: !changes.length && draft.status === 'DRAFT' && actor.role === 'fiscal_reviewer' && actor.id !== draft.created_by };
}

export async function listEligibleOutboundInvoices(db, actor) {
  authorize(actor, ['billing']);
  const { rows } = await db.query(
    `SELECT sale.id AS sale_id, invoice.data->>'id' AS invoice_id, invoice.data->>'totalMinor' AS total_minor,
       customer.name, customer.tax_id, sale.snapshot->>'currency' AS currency
     FROM erp_sales_order sale
     JOIN erp_partner customer ON customer.company_id = sale.company_id AND customer.active AND customer.kind IN ('customer', 'both')
       AND customer.id::text = sale.snapshot->'customerPartner'->>'id'
       AND customer.version::text = sale.snapshot->'customerPartner'->>'version'
       AND customer.name = sale.snapshot->'customerPartner'->>'name'
     CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'invoices') AS invoice(data)
     WHERE sale.company_id = $1 AND sale.branch_id = $2 AND sale.snapshot->>'currency' = 'BRL'
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(sale.snapshot->'returns') AS returned(data)
         WHERE returned.data->>'invoiceId' = invoice.data->>'id')
       AND NOT EXISTS (SELECT 1 FROM erp_outbound_fiscal_draft draft
         WHERE draft.company_id = sale.company_id AND draft.branch_id = sale.branch_id AND draft.sale_id = sale.id
           AND draft.invoice_id = invoice.data->>'id')
     ORDER BY sale.updated_at DESC, sale.id DESC, invoice.data->>'id' LIMIT 100`, [actor.companyId, actor.branchId],
  );
  return rows.filter(row => positive(Number(row.total_minor)) && isValidBrazilianCnpj(row.tax_id))
    .map(row => ({ saleId: row.sale_id, invoiceId: row.invoice_id, customer: row.name, totalMinor: Number(row.total_minor), currency: row.currency }));
}

export async function createOutboundFiscalDraft(client, actor, payload) {
  authorize(actor, ['billing']);
  allowFields(payload, ['saleId', 'invoiceId']);
  const saleId = identifier(payload.saleId, 'FISCAL_OUT_SALE_NOT_FOUND');
  const invoiceId = label(payload.invoiceId, 120, 'a referência da fatura operacional');
  const origin = await readOrigin(client, actor, saleId, invoiceId);
  const { rows: [draft] } = await client.query(
    `INSERT INTO erp_outbound_fiscal_draft (id, company_id, branch_id, sale_id, invoice_id, status, environment, verification,
       customer_snapshot, currency, invoice_total_minor, line_snapshot, created_by)
     VALUES ($1, $2, $3, $4, $5, 'DRAFT', 'sandbox', 'unverified', $6, $7, $8, $9::jsonb, $10)
     ON CONFLICT (company_id, branch_id, sale_id, invoice_id) DO NOTHING RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, saleId, invoiceId, origin.customer, origin.currency,
      origin.invoiceTotalMinor, JSON.stringify(origin.lines), actor.id],
  );
  if (!draft) fail(409, 'Já existe uma preparação para esta fatura operacional.', 'FISCAL_OUT_DUPLICATE_INVOICE');
  return expose(draft);
}

export async function actOnOutboundFiscalDraft(client, actor, id, action, payload) {
  authorize(actor, ['fiscal_reviewer']);
  allowFields(payload, ['reason']);
  if (!['ready', 'cancel'].includes(action)) fail(400, 'Ação de preparação fiscal inválida.', 'INVALID_FISCAL_OUT_ACTION');
  const reason = label(payload.reason, 400, 'a justificativa');
  const scope = [actor.companyId, actor.branchId, identifier(id, 'FISCAL_OUT_DRAFT_NOT_FOUND')];
  const { rows: [draft] } = await client.query(
    'SELECT * FROM erp_outbound_fiscal_draft WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!draft) fail(404, 'Preparação fiscal não encontrada na filial.', 'FISCAL_OUT_DRAFT_NOT_FOUND');
  if (draft.created_by === actor.id) fail(403, 'Quem preparou o documento não pode decidir sua revisão.', 'FISCAL_OUT_SEGREGATION');
  if (action === 'cancel') {
    if (draft.status === 'CANCELLED') fail(409, 'A preparação fiscal já foi arquivada.', 'FISCAL_OUT_INVALID_STATE');
    const { rows: [cancelled] } = await client.query(
      `UPDATE erp_outbound_fiscal_draft SET status = 'CANCELLED', cancelled_by = $4, cancelled_at = clock_timestamp(),
        cancellation_reason = $5 WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *`, [...scope, actor.id, reason],
    );
    return expose(cancelled);
  }
  if (draft.status !== 'DRAFT') fail(409, 'Apenas o rascunho pode passar por conferência.', 'FISCAL_OUT_INVALID_STATE');
  const origin = await readOrigin(client, actor, draft.sale_id, draft.invoice_id);
  if (changedSections(draft, origin).length) {
    fail(409, 'A origem mudou após a preparação. Arquive o rascunho.', 'FISCAL_OUT_ORIGIN_CHANGED');
  }
  const { rows: [reviewed] } = await client.query(
    `UPDATE erp_outbound_fiscal_draft SET status = 'READY', reviewed_by = $4, reviewed_at = clock_timestamp(), review_reason = $5
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *`, [...scope, actor.id, reason],
  );
  return expose(reviewed);
}
