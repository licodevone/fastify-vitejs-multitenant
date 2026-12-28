import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['transport_fiscal_preparer', 'transport_fiscal_reviewer']);
const models = new Set(['CTE', 'MDFE']);
const reviewDecisions = new Set(['APPROVED', 'RETURNED']);
const previewStatuses = new Set(['DRAFT', ...reviewDecisions]);
const previewLimit = 100;
const jurisdictionPattern = /^BR-[A-Z]{2}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const latestAt = (cutoff = '') => `NOT EXISTS (SELECT 1 FROM erp_transport_fiscal_preview successor
  WHERE successor.transport_id = p.transport_id AND successor.model = p.model AND successor.version > p.version ${cutoff})`;
const latest = latestAt();
const transportFields = `t.sale_id, t.shipment_id, t.shipped_at, t.carrier_id, t.carrier_name, t.carrier_version, t.status, b.jurisdiction`;

function authorize(actor, role) {
  if (!roles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não pode executar esta operação de prévia fiscal de transporte.', 'TRANSPORT_FISCAL_ACCESS_DENIED');
  }
}

function identifier(id, name) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(400, `Informe ${name} válido.`, 'INVALID_TRANSPORT_FISCAL_IDENTIFIER');
  return id;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_TRANSPORT_FISCAL_INPUT');
  }
  return value.trim();
}

function scope(actor) {
  return [actor.companyId, actor.branchId];
}

function serialize(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, transportId: row.transport_id,
    model: row.model, version: row.version, status: row.status, isLatest: row.is_latest, originJurisdiction: row.origin_jurisdiction,
    snapshot: row.snapshot, createdBy: row.created_by, createdAt: row.created_at,
    reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at, reviewReason: row.review_reason,
  };
}

async function event(client, id, action, actor, status, reason) {
  await client.query(
    'INSERT INTO erp_transport_fiscal_event (preview_id, action, actor_id, status, reason) VALUES ($1, $2, $3, $4, $5)',
    [id, action, actor.id, status, reason],
  );
}

async function lockTransport(client, actor, id) {
  const { rows: [row] } = await client.query(
    `SELECT t.id, ${transportFields}
     FROM erp_transport_record t JOIN erp_branch b ON b.company_id = t.company_id AND b.id = t.branch_id
     WHERE t.company_id = $1 AND t.branch_id = $2 AND t.id = $3 FOR UPDATE OF t FOR SHARE OF b`,
    [...scope(actor), identifier(id, 'um transporte')],
  );
  if (!row) fail(404, 'Transporte não encontrado nesta filial.', 'TRANSPORT_FISCAL_SOURCE_NOT_FOUND');
  return row;
}

function captureTransport(transport) {
  return {
    saleId: transport.sale_id, shipmentId: transport.shipment_id, shippedAt: transport.shipped_at.toISOString(),
    carrierId: transport.carrier_id, carrierName: transport.carrier_name,
    carrierVersion: transport.carrier_version, transportStatus: transport.status,
  };
}

export function compareTransportFiscalFields(captured, current) {
  return Object.entries(current).filter(([field, value]) => captured[field] !== value)
    .map(([field, value]) => ({ field, captured: captured[field] ?? null, current: value }));
}

export async function listTransportFiscalSources(db, actor) {
  authorize(actor);
  const { rows } = await db.query(
    `SELECT t.id, t.sale_id, t.shipment_id, t.carrier_name, t.status, b.jurisdiction
     FROM erp_transport_record t JOIN erp_branch b ON b.company_id = t.company_id AND b.id = t.branch_id
     WHERE t.company_id = $1 AND t.branch_id = $2 AND b.jurisdiction ~ '^BR-[A-Z]{2}$'
     ORDER BY t.updated_at DESC, t.id DESC LIMIT 100`, scope(actor),
  );
  return rows.map(row => ({ id: row.id, saleId: row.sale_id, shipmentId: row.shipment_id,
    carrierName: row.carrier_name, status: row.status, originJurisdiction: row.jurisdiction }));
}

export async function readTransportFiscalPreviews(db, actor, {
  transportId, status, model, revision, previewId, cursor, reviewedFrom, reviewedTo, asOf, minPendingHours,
} = {}) {
  authorize(actor);
  if (status !== undefined && !previewStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a pré-conferência.', 'INVALID_TRANSPORT_FISCAL_STATUS');
  }
  if (model !== undefined && !models.has(model)) fail(400, 'Selecione o modelo CT-e ou MDF-e.', 'INVALID_TRANSPORT_FISCAL_MODEL');
  if (revision !== undefined && !['LATEST', 'SUPERSEDED'].includes(revision)) {
    fail(400, 'Selecione versões mais recentes ou substituídas.', 'INVALID_TRANSPORT_FISCAL_REVISION');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
      || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido para as datas UTC da revisão.', 'INVALID_TRANSPORT_FISCAL_REVIEW_RANGE');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_TRANSPORT_FISCAL_CUTOFF');
  }
  const pendingHours = minPendingHours === undefined ? undefined : Number(minPendingHours);
  if (pendingHours !== undefined && (String(pendingHours) !== minPendingHours || !Number.isInteger(pendingHours)
      || pendingHours < 0 || pendingHours > 87600)) {
    fail(400, 'Informe de 0 a 87600 horas completas sem parecer.', 'INVALID_TRANSPORT_FISCAL_PENDING_HOURS');
  }
  const showCount = reviewedFrom !== undefined || reviewedTo !== undefined || asOf !== undefined || pendingHours !== undefined;
  const selectedTransport = transportId === undefined ? null : identifier(transportId, 'um transporte').toLowerCase();
  const selectedLatest = revision === undefined ? null : revision === 'LATEST';
  const selectedPreview = previewId === undefined ? null : identifier(previewId, 'uma prévia').toLowerCase();
  const selectedCursor = cursor === undefined ? null : identifier(cursor, 'um cursor').toLowerCase();
  const { rows } = await db.query(
    `WITH cutoff AS (
       SELECT (($13::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
     ), anchor AS (
       SELECT id, created_at FROM erp_transport_fiscal_preview CROSS JOIN cutoff
       WHERE company_id = $1 AND branch_id = $2 AND id = $9 AND (ends_at IS NULL OR created_at < ends_at)
     ), filtered AS NOT MATERIALIZED (
       SELECT p.id, p.company_id, p.branch_id, p.transport_id, p.model, p.version, p.origin_jurisdiction, p.snapshot,
         p.created_by, p.created_at, lifecycle.status, lifecycle.is_latest, lifecycle.reviewed_at,
         CASE WHEN lifecycle.reviewed_at IS NOT NULL THEN p.reviewed_by END AS reviewed_by,
         CASE WHEN lifecycle.reviewed_at IS NOT NULL THEN p.review_reason END AS review_reason
       FROM erp_transport_fiscal_preview p CROSS JOIN cutoff
       CROSS JOIN LATERAL (SELECT
         CASE WHEN ends_at IS NULL OR p.reviewed_at < ends_at THEN p.status ELSE 'DRAFT' END AS status,
         CASE WHEN ends_at IS NULL OR p.reviewed_at < ends_at THEN p.reviewed_at END AS reviewed_at,
         ${latestAt('AND (ends_at IS NULL OR successor.created_at < ends_at)')} AS is_latest
       ) lifecycle
       WHERE p.company_id = $1 AND p.branch_id = $2 AND ($3::uuid IS NULL OR p.transport_id = $3)
         AND (ends_at IS NULL OR p.created_at < ends_at)
         AND ($4::text IS NULL OR lifecycle.status = $4)
         AND ($6::text IS NULL OR p.model = $6)
         AND ($7::boolean IS NULL OR lifecycle.is_latest = $7)
         AND ($8::uuid IS NULL OR p.id = $8)
         AND ($10::date IS NULL OR lifecycle.reviewed_at >= ($10::date::timestamp AT TIME ZONE 'UTC'))
         AND ($11::date IS NULL OR lifecycle.reviewed_at < (($11::date + 1)::timestamp AT TIME ZONE 'UTC'))
         AND ($14::int IS NULL OR (lifecycle.status = 'DRAFT' AND lifecycle.is_latest
           AND p.created_at <= coalesce(ends_at - interval '1 microsecond', statement_timestamp()) - $14::int * interval '1 hour'))
     ), page AS (
       SELECT * FROM filtered WHERE ($9::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor))
       ORDER BY created_at DESC, id DESC LIMIT $5
     )
     SELECT page.*, validation.cursor_found, validation.filtered_count FROM (
       SELECT $9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor) AS cursor_found,
         CASE WHEN $12::boolean THEN (SELECT count(*)::text FROM filtered) END AS filtered_count
     ) validation LEFT JOIN page ON true ORDER BY page.created_at DESC, page.id DESC`,
    [...scope(actor), selectedTransport, status ?? null, previewLimit + 1, model ?? null, selectedLatest, selectedPreview, selectedCursor,
      reviewedFrom ?? null, reviewedTo ?? null, showCount, asOf ?? null, pendingHours ?? null],
  );
  if (!rows[0].cursor_found) fail(400, 'Informe um cursor de prévia desta filial.', 'INVALID_TRANSPORT_FISCAL_CURSOR');
  const previews = rows[0].id ? rows.slice(0, previewLimit).map(serialize) : [];
  const truncated = rows.length > previewLimit;
  return {
    filters: { transportId: selectedTransport, status: status ?? null,
      ...(model === undefined ? {} : { model }), ...(revision === undefined ? {} : { revision }),
      ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }),
      ...(asOf === undefined ? {} : { asOf }),
      ...(pendingHours === undefined ? {} : { minPendingHours: pendingHours }),
      ...(selectedPreview ? { previewId: selectedPreview } : {}), ...(selectedCursor ? { cursor: selectedCursor } : {}) },
    previews,
    truncated,
    ...(showCount ? { filteredCount: rows[0].filtered_count } : {}),
    ...(truncated ? { nextCursor: previews.at(-1).id } : {}),
  };
}

export async function listTransportFiscalPreviews(db, actor, selection) {
  const { previews } = await readTransportFiscalPreviews(db, actor, selection);
  return previews;
}

export async function exportTransportFiscalPreviews(db, actor, selection) {
  const registry = await readTransportFiscalPreviews(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

export async function getTransportFiscalPreview(db, actor, id) {
  authorize(actor);
  const { rows: [row] } = await db.query(
    `SELECT p.*, ${latest} AS is_latest, coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
       'status', e.status, 'reason', e.reason, 'occurredAt', e.occurred_at) ORDER BY e.id)
       FROM erp_transport_fiscal_event e WHERE e.preview_id = p.id), '[]'::jsonb) AS history
     FROM erp_transport_fiscal_preview p WHERE p.company_id = $1 AND p.branch_id = $2 AND p.id = $3`,
    [...scope(actor), identifier(id, 'um rascunho')],
  );
  if (!row) fail(404, 'Prévia fiscal não encontrada nesta filial.', 'TRANSPORT_FISCAL_PREVIEW_NOT_FOUND');
  return { ...serialize(row), history: row.history };
}

export async function exportTransportFiscalPreviewDossier(db, actor, id) {
  return { schemaVersion: 1, preview: await getTransportFiscalPreview(db, actor, id) };
}

export async function compareTransportFiscalPreview(db, actor, id) {
  authorize(actor);
  const { rows: [row] } = await db.query(
    `SELECT p.id AS preview_id, p.transport_id, p.model, p.version, p.status AS preview_status,
       p.origin_jurisdiction, p.snapshot, t.id AS current_id, ${transportFields}
     FROM erp_transport_fiscal_preview p
     LEFT JOIN erp_transport_record t ON t.id = p.transport_id AND t.company_id = p.company_id AND t.branch_id = p.branch_id
     JOIN erp_branch b ON b.company_id = p.company_id AND b.id = p.branch_id
     WHERE p.company_id = $1 AND p.branch_id = $2 AND p.id = $3`, [...scope(actor), identifier(id, 'um rascunho')],
  );
  if (!row) fail(404, 'Prévia fiscal não encontrada nesta filial.', 'TRANSPORT_FISCAL_PREVIEW_NOT_FOUND');
  const changes = row.current_id ? compareTransportFiscalFields(
    { ...row.snapshot, originJurisdiction: row.origin_jurisdiction },
    { ...captureTransport(row), originJurisdiction: row.jurisdiction },
  ) : [];
  return {
    schemaVersion: 1, previewId: row.preview_id, transportId: row.transport_id, model: row.model,
    version: row.version, previewStatus: row.preview_status,
    comparisonStatus: !row.current_id ? 'SOURCE_UNAVAILABLE' : changes.length ? 'CHANGED' : 'MATCHED', changes,
  };
}

export async function createTransportFiscalPreview(client, actor, { transportId, model, reason }) {
  authorize(actor, 'transport_fiscal_preparer');
  if (!models.has(model)) fail(400, 'Selecione o modelo CT-e ou MDF-e.', 'INVALID_TRANSPORT_FISCAL_MODEL');
  const creationReason = text(reason, 'o motivo da prévia', 400);
  const transport = await lockTransport(client, actor, transportId);
  if (!jurisdictionPattern.test(transport.jurisdiction)) {
    fail(409, 'A jurisdição interna da filial não está no escopo brasileiro desta prévia.', 'TRANSPORT_FISCAL_JURISDICTION_UNSUPPORTED');
  }
  const { rows: [{ version }] } = await client.query(
    'SELECT coalesce(max(version), 0) + 1 AS version FROM erp_transport_fiscal_preview WHERE transport_id = $1 AND model = $2',
    [transport.id, model],
  );
  const snapshot = captureTransport(transport);
  const id = randomUUID();
  await client.query(
    `INSERT INTO erp_transport_fiscal_preview (id, company_id, branch_id, transport_id, model, version,
      status, origin_jurisdiction, snapshot, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', $7, $8, $9)`,
    [id, ...scope(actor), transport.id, model, version, transport.jurisdiction, snapshot, actor.id],
  );
  await event(client, id, 'create', actor, 'DRAFT', creationReason);
  return getTransportFiscalPreview(client, actor, id);
}

export async function reviewTransportFiscalPreview(client, actor, id, { decision, reason }) {
  authorize(actor, 'transport_fiscal_reviewer');
  if (!reviewDecisions.has(decision)) fail(400, 'Informe uma decisão interna de revisão válida.', 'INVALID_TRANSPORT_FISCAL_DECISION');
  const reviewReason = text(reason, 'a justificativa da revisão interna', 400);
  const { rows: [candidate] } = await client.query(
    `SELECT transport_id FROM erp_transport_fiscal_preview WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [...scope(actor), identifier(id, 'um rascunho')],
  );
  if (!candidate) fail(404, 'Prévia fiscal não encontrada nesta filial.', 'TRANSPORT_FISCAL_PREVIEW_NOT_FOUND');
  await lockTransport(client, actor, candidate.transport_id);
  const { rows: [row] } = await client.query(
    `SELECT p.status, p.created_by, ${latest} AS is_latest FROM erp_transport_fiscal_preview p WHERE p.id = $1 FOR UPDATE`, [id],
  );
  if (!row.is_latest || row.status !== 'DRAFT') {
    fail(409, 'Somente o último rascunho do modelo está disponível para revisão.', 'TRANSPORT_FISCAL_STATE_CONFLICT');
  }
  if (row.created_by === actor.id) fail(403, 'A revisão exige uma pessoa diferente de quem preparou a prévia.', 'TRANSPORT_FISCAL_SEGREGATION_REQUIRED');
  await client.query(
    `UPDATE erp_transport_fiscal_preview SET status = $2, reviewed_by = $3, review_reason = $4, reviewed_at = clock_timestamp()
     WHERE id = $1`, [id, decision, actor.id, reviewReason],
  );
  await event(client, id, 'review', actor, decision, reviewReason);
  return getTransportFiscalPreview(client, actor, id);
}
