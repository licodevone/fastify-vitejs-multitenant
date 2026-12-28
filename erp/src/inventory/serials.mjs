import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const readers = ['warehouse', 'controller'];
const pageSize = 100;
const codePattern = /^[A-Z0-9][A-Z0-9._/-]*$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const serialStatus = "CASE WHEN decision.serial_id IS NULL THEN 'REGISTERED' ELSE 'RETIRED' END";
const physicalStatuses = new Set(['NO_MOVEMENT', 'ISSUE_PENDING', 'ISSUED', 'RETURN_PENDING', 'RETURNED']);
const beforeCutoff = (column, cutoff) => cutoff
  ? `AND (${cutoff}::date IS NULL OR ${column} < ((${cutoff}::date + 1)::timestamp AT TIME ZONE 'UTC'))` : '';

function serialsQuery(cutoff) {
  const before = column => beforeCutoff(column, cutoff);
  return `SELECT item.id, item.sku, item.serial, item.evidence_reference AS "evidenceReference", item.reason,
    item.created_by AS "createdBy", item.created_at AS "createdAt",
    ${serialStatus} AS status, lifecycle.status AS "physicalStatus",
    decision.retired_by AS "retiredBy", decision.retired_at AS "retiredAt",
    decision.evidence_reference AS "retirementReference", decision.reason AS "retirementReason"
  FROM erp_stock_serial item LEFT JOIN erp_stock_serial_retirement decision
    ON decision.company_id = item.company_id AND decision.branch_id = item.branch_id AND decision.serial_id = item.id
    ${before('decision.retired_at')}
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN EXISTS (
        SELECT 1 FROM erp_stock_serial_return request
        JOIN erp_stock_serial_return_review review ON review.return_id = request.id AND review.status = 'APPROVED'
          ${before('review.reviewed_at')}
        WHERE (request.company_id, request.branch_id, request.serial_id) = (item.company_id, item.branch_id, item.id)
          ${before('request.requested_at')}
      ) THEN 'RETURNED'
      WHEN EXISTS (
        SELECT 1 FROM erp_stock_serial_return request
        LEFT JOIN erp_stock_serial_return_review review ON review.return_id = request.id ${before('review.reviewed_at')}
        WHERE (request.company_id, request.branch_id, request.serial_id) = (item.company_id, item.branch_id, item.id)
          AND review.return_id IS NULL
          ${before('request.requested_at')}
      ) THEN 'RETURN_PENDING'
      WHEN EXISTS (
        SELECT 1 FROM erp_stock_serial_issue_review review
        WHERE (review.company_id, review.branch_id, review.serial_id) = (item.company_id, item.branch_id, item.id)
          AND review.status = 'APPROVED'
          ${before('review.reviewed_at')}
      ) THEN 'ISSUED'
      WHEN EXISTS (
        SELECT 1 FROM erp_stock_serial_issue request
        LEFT JOIN erp_stock_serial_issue_review review ON review.issue_id = request.id ${before('review.reviewed_at')}
        WHERE (request.company_id, request.branch_id, request.serial_id) = (item.company_id, item.branch_id, item.id)
          AND review.issue_id IS NULL
          ${before('request.requested_at')}
      ) THEN 'ISSUE_PENDING'
      ELSE 'NO_MOVEMENT' END AS status
  ) lifecycle
  WHERE item.company_id = $1 AND item.branch_id = $2 ${before('item.created_at')}`;
}
const projectIssues = cutoff => `SELECT request.id, request.serial_id AS "serialId", item.sku, item.serial,
    request.evidence_reference AS "evidenceReference", request.reason,
    request.requested_by AS "requestedBy", request.requested_at AS "requestedAt",
    COALESCE(review.status, 'PENDING') AS status, review.reviewed_by AS "reviewedBy",
    review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_stock_serial_issue request
  JOIN erp_stock_serial item ON (item.company_id, item.branch_id, item.id) = (request.company_id, request.branch_id, request.serial_id)
  LEFT JOIN erp_stock_serial_issue_review review ON review.issue_id = request.id ${beforeCutoff('review.reviewed_at', cutoff)}
  WHERE request.company_id = $1 AND request.branch_id = $2 AND request.serial_id = $3 ${beforeCutoff('request.requested_at', cutoff)}`;
const projectReturns = cutoff => `SELECT request.id, request.serial_id AS "serialId", request.issue_id AS "issueId", item.sku, item.serial,
    request.evidence_reference AS "evidenceReference", request.reason,
    request.requested_by AS "requestedBy", request.requested_at AS "requestedAt",
    COALESCE(review.status, 'PENDING') AS status, review.reviewed_by AS "reviewedBy",
    review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_stock_serial_return request
  JOIN erp_stock_serial item ON (item.company_id, item.branch_id, item.id) = (request.company_id, request.branch_id, request.serial_id)
  LEFT JOIN erp_stock_serial_return_review review ON review.return_id = request.id ${beforeCutoff('review.reviewed_at', cutoff)}
  WHERE request.company_id = $1 AND request.branch_id = $2 AND request.serial_id = $3 ${beforeCutoff('request.requested_at', cutoff)}`;
const issuesQuery = projectIssues();
const returnsQuery = projectReturns();

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos registros de números de série.', 'STOCK_SERIAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_STOCK_SERIAL_INPUT');
  }
  return value.trim();
}

function code(value, label, max) {
  const normalized = requiredText(value, label, max).toUpperCase();
  if (normalized.length > max || !codePattern.test(normalized)) {
    fail(400, `Informe um código válido para ${label}.`, 'INVALID_STOCK_SERIAL_CODE');
  }
  return normalized;
}

async function getSerial(db, params, id, recordedThrough) {
  if (typeof id !== 'string' || id.length !== 36 || !uuidPattern.test(id)) fail(400, 'Informe um registro de série válido.', 'INVALID_STOCK_SERIAL_ID');
  const { rows: [record] } = await db.query(`${serialsQuery('$4')} AND item.id = $3`, [...params, id, recordedThrough ?? null]);
  if (!record) fail(404, 'Número de série não encontrado nesta filial.', 'STOCK_SERIAL_NOT_FOUND');
  return record;
}

async function lockSerial(client, params, id) {
  if (typeof id !== 'string' || !uuidPattern.test(id)) fail(400, 'Informe um registro de série válido.', 'INVALID_STOCK_SERIAL_ID');
  await client.query('SELECT id FROM erp_stock_serial WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', [...params, id]);
  return getSerial(client, params, id);
}

async function requireNoPendingIssue(client, params, id) {
  const { rowCount } = await client.query(`SELECT request.id FROM erp_stock_serial_issue request
    LEFT JOIN erp_stock_serial_issue_review review ON review.issue_id = request.id
    WHERE request.company_id = $1 AND request.branch_id = $2 AND request.serial_id = $3 AND review.issue_id IS NULL LIMIT 1`,
  [...params, id]);
  if (rowCount) fail(409, 'Já existe uma solicitação de saída física pendente para esta série.', 'STOCK_SERIAL_ISSUE_PENDING');
}

function validateRecordedThrough(recordedThrough) {
  if (recordedThrough !== undefined && !isBusinessDate(recordedThrough)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_STOCK_SERIAL_RECORDED_THROUGH');
  }
}

async function readStockSerials(db, actor, { sku, serial, status, physicalStatus, recordedThrough, limit, cursor } = {}) {
  const params = scope(actor);
  validateRecordedThrough(recordedThrough);
  if (status !== undefined && !['REGISTERED', 'RETIRED'].includes(status)) {
    fail(400, 'Informe uma situação cadastral válida para consultar os números de série.', 'INVALID_STOCK_SERIAL_STATUS');
  }
  if (physicalStatus !== undefined && !physicalStatuses.has(physicalStatus)) {
    fail(400, 'Informe uma situação física válida para consultar os números de série.', 'INVALID_STOCK_SERIAL_PHYSICAL_STATUS');
  }
  const skuFilter = sku === undefined ? null : code(sku, 'o SKU', 80);
  const serialFilter = serial === undefined ? null : code(serial, 'o número de série', 120);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 números de série.', 'INVALID_STOCK_SERIAL_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuidPattern.test(cursor))) {
    fail(400, 'Informe um cursor válido para o cadastro de séries.', 'INVALID_STOCK_SERIAL_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(`WITH filtered AS NOT MATERIALIZED (
    ${serialsQuery('$10')} AND ($3::text IS NULL OR item.sku = $3)
    AND ($4::text IS NULL OR item.serial = $4) AND ($5::text IS NULL OR ${serialStatus} = $5)
    AND ($6::text IS NULL OR lifecycle.status = $6)
  ), anchor AS (
    SELECT "createdAt", id FROM filtered WHERE id = $8::uuid
  ), page AS (
    SELECT * FROM filtered WHERE $8::uuid IS NULL OR ("createdAt", id) < (SELECT "createdAt", id FROM anchor)
    ORDER BY "createdAt" DESC, id DESC LIMIT $7
  ) SELECT page.*, counts.total, ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) counts
    LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`,
  [...params, skuFilter, serialFilter, status ?? null, physicalStatus ?? null, size + 1, cursor ?? null, paged, recordedThrough ?? null]);
  if (!rows[0].cursorFound) fail(400, 'Use um cursor do recorte de números de série consultado.', 'INVALID_STOCK_SERIAL_CURSOR');
  const serials = rows[0].id ? rows.slice(0, size).map(({ total, cursorFound, ...row }) => row) : [];
  const truncated = rows.length > size;
  const filters = { sku: skuFilter, serial: serialFilter };
  if (status !== undefined) filters.status = status;
  if (physicalStatus !== undefined) filters.physicalStatus = physicalStatus;
  if (recordedThrough !== undefined) filters.recordedThrough = recordedThrough;
  if (limit !== undefined) filters.limit = size;
  if (cursor !== undefined) filters.cursor = cursor.toLowerCase();
  return { filters, serials, truncated, ...(paged ? { total: rows[0].total, nextCursor: truncated ? serials.at(-1).id : null } : {}) };
}

export async function listStockSerials(db, actor, query) {
  const { filters, ...report } = await readStockSerials(db, actor, query);
  return report;
}

export async function exportStockSerials(db, actor, query) {
  return { schemaVersion: 1, ...await readStockSerials(db, actor, query) };
}

export async function registerStockSerial(client, actor, { sku, serial, evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  const product = code(sku, 'o SKU', 80);
  const identifier = code(serial, 'o número de série', 120);
  const reference = requiredText(evidenceReference, 'a referência da conferência física', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const { rowCount: active } = await client.query(`SELECT sku FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR SHARE`,
    [actor.companyId, product]);
  if (!active) fail(404, 'SKU ativo não encontrado nesta empresa.', 'STOCK_SERIAL_PRODUCT_NOT_FOUND');
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_stock_serial (id, company_id, branch_id, sku, serial, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (company_id, sku, serial) DO NOTHING`,
  [id, ...params, product, identifier, reference, explanation, actor.id]);
  if (!rowCount) fail(409, 'O número de série já foi registrado para este produto na empresa.', 'STOCK_SERIAL_DUPLICATE');
  return getSerial(client, params, id);
}

export async function retireStockSerial(client, actor, id, { evidenceReference, reason } = {}) {
  const params = scope(actor, ['controller']);
  const reference = requiredText(evidenceReference, 'a referência do encerramento', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const record = await lockSerial(client, params, id);
  if (record.createdBy === actor.id) fail(403, 'O encerramento exige uma identidade independente.', 'STOCK_SERIAL_SEGREGATION_REQUIRED');
  await requireNoPendingIssue(client, params, id);
  return recordRetirement(client, actor, params, record, reference, explanation);
}

async function recordRetirement(client, actor, params, record, reference, explanation) {
  const { rowCount } = await client.query(`INSERT INTO erp_stock_serial_retirement
    (company_id, branch_id, serial_id, created_by, evidence_reference, reason, retired_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [...params, record.id, record.createdBy, reference, explanation, actor.id]);
  if (!rowCount) fail(409, 'O registro de série já foi encerrado.', 'STOCK_SERIAL_ALREADY_RETIRED');
  return getSerial(client, params, record.id);
}

export async function listStockSerialIssues(db, actor, serialId) {
  const params = scope(actor);
  await getSerial(db, params, serialId);
  return readStockSerialIssues(db, params, serialId);
}

async function readStockSerialIssues(db, params, serialId, recordedThrough) {
  const { rows } = await db.query(`${projectIssues('$5')} ORDER BY request.requested_at DESC, request.id DESC LIMIT $4`,
    [...params, serialId, pageSize + 1, recordedThrough ?? null]);
  return { issues: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function exportStockSerialIssues(db, actor, serialId) {
  const report = await listStockSerialIssues(db, actor, serialId);
  return { schemaVersion: 1, serialId: serialId.toLowerCase(), ...report };
}

async function getIssue(client, params, serialId, id) {
  const { rows: [issue] } = await client.query(`${issuesQuery} AND request.id = $4`, [...params, serialId, id]);
  if (!issue) fail(404, 'Solicitação de saída não encontrada para esta série.', 'STOCK_SERIAL_ISSUE_NOT_FOUND');
  return issue;
}

export async function createStockSerialIssue(client, actor, serialId, { evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  const reference = requiredText(evidenceReference, 'a referência da conferência física', 160);
  const explanation = requiredText(reason, 'a justificativa da saída', 400);
  const record = await lockSerial(client, params, serialId);
  if (record.status !== 'REGISTERED') fail(409, 'A série já foi encerrada.', 'STOCK_SERIAL_ALREADY_RETIRED');
  await requireNoPendingIssue(client, params, serialId);
  const id = randomUUID();
  await client.query(`INSERT INTO erp_stock_serial_issue
    (id, company_id, branch_id, serial_id, evidence_reference, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [id, ...params, serialId, reference, explanation, actor.id]);
  return getIssue(client, params, serialId, id);
}

export async function reviewStockSerialIssue(client, actor, serialId, id, { decision, reason } = {}) {
  const params = scope(actor, ['controller']);
  if (typeof id !== 'string' || !uuidPattern.test(id) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe a solicitação e a decisão.', 'INVALID_STOCK_SERIAL_ISSUE_REVIEW');
  }
  const explanation = requiredText(reason, 'a justificativa da revisão', 400);
  const record = await lockSerial(client, params, serialId);
  const issue = await getIssue(client, params, serialId, id);
  if (issue.requestedBy === actor.id || record.createdBy === actor.id) {
    fail(403, 'A saída exige revisão independente da solicitação e do cadastro.', 'STOCK_SERIAL_SEGREGATION_REQUIRED');
  }
  if (issue.status !== 'PENDING') fail(409, 'A saída já recebeu uma decisão.', 'STOCK_SERIAL_ISSUE_ALREADY_REVIEWED');
  if (decision === 'approve') {
    if (record.status !== 'REGISTERED') fail(409, 'A série já foi encerrada.', 'STOCK_SERIAL_ALREADY_RETIRED');
    await moveStock(client, actor, 'stock_serial_issue', id, new Map([[record.sku, { onHand: -1, reserved: 0 }]]));
    await recordRetirement(client, actor, params, record, issue.evidenceReference, explanation);
  }
  await client.query(`INSERT INTO erp_stock_serial_issue_review
    (issue_id, company_id, branch_id, serial_id, requested_by, status, reason, reviewed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [id, ...params, serialId, issue.requestedBy, decision === 'approve' ? 'APPROVED' : 'REJECTED', explanation, actor.id]);
  return getIssue(client, params, serialId, id);
}

export async function listStockSerialReturns(db, actor, serialId) {
  const params = scope(actor);
  await getSerial(db, params, serialId);
  return readStockSerialReturns(db, params, serialId);
}

async function readStockSerialReturns(db, params, serialId, recordedThrough) {
  const { rows } = await db.query(`${projectReturns('$5')} ORDER BY request.requested_at DESC, request.id DESC LIMIT $4`,
    [...params, serialId, pageSize + 1, recordedThrough ?? null]);
  return { returns: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function exportStockSerialReturns(db, actor, serialId) {
  const report = await listStockSerialReturns(db, actor, serialId);
  return { schemaVersion: 1, serialId: serialId.toLowerCase(), ...report };
}

export async function exportStockSerialDossier(db, actor, id, { recordedThrough } = {}) {
  const params = scope(actor);
  validateRecordedThrough(recordedThrough);
  const serial = await getSerial(db, params, id, recordedThrough);
  const issueHistory = await readStockSerialIssues(db, params, serial.id, recordedThrough);
  const returnHistory = await readStockSerialReturns(db, params, serial.id, recordedThrough);
  const { rows } = await db.query(`WITH sources AS (
      SELECT id, 'stock_serial_issue' AS type FROM erp_stock_serial_issue
      WHERE company_id = $1 AND branch_id = $2 AND serial_id = $3 ${beforeCutoff('requested_at', '$6')}
      UNION ALL
      SELECT id, 'stock_serial_return' FROM erp_stock_serial_return
      WHERE company_id = $1 AND branch_id = $2 AND serial_id = $3 ${beforeCutoff('requested_at', '$6')}
    ) SELECT movement.id::text, movement.source_type AS "sourceType", movement.source_id AS "sourceId",
      movement.occurred_at AS "occurredAt", movement.on_hand_delta::text AS "onHandDelta",
      movement.reserved_delta::text AS "reservedDelta"
    FROM erp_stock_movement movement JOIN sources ON (movement.source_type, movement.source_id) = (sources.type, sources.id)
    WHERE movement.company_id = $1 AND movement.branch_id = $2 AND movement.sku = $4
      ${beforeCutoff('movement.occurred_at', '$6')}
    ORDER BY movement.id DESC LIMIT $5`, [...params, serial.id, serial.sku, pageSize + 1, recordedThrough ?? null]);
  return { schemaVersion: 1, serial, issueHistory, returnHistory, movementHistory: {
    movements: rows.slice(0, pageSize), truncated: rows.length > pageSize,
  }, ...(recordedThrough === undefined ? {} : { recordedThrough }) };
}

async function getReturn(db, params, serialId, id) {
  const { rows: [record] } = await db.query(`${returnsQuery} AND request.id = $4`, [...params, serialId, id]);
  if (!record) fail(404, 'Solicitação de retorno não encontrada para esta série.', 'STOCK_SERIAL_RETURN_NOT_FOUND');
  return record;
}

export async function createStockSerialReturn(client, actor, serialId, { issueId, evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  if (typeof issueId !== 'string' || !uuidPattern.test(issueId)) fail(400, 'Informe uma saída física válida.', 'INVALID_STOCK_SERIAL_RETURN_ISSUE');
  const reference = requiredText(evidenceReference, 'a referência da conferência física', 160);
  const explanation = requiredText(reason, 'a justificativa do retorno', 400);
  await lockSerial(client, params, serialId);
  const issue = await getIssue(client, params, serialId, issueId);
  if (issue.status !== 'APPROVED') fail(409, 'A devolução exige uma saída física aprovada.', 'STOCK_SERIAL_RETURN_ISSUE_NOT_APPROVED');

  const { rowCount } = await client.query(`SELECT request.id FROM erp_stock_serial_return request
    LEFT JOIN erp_stock_serial_return_review review ON review.return_id = request.id
    WHERE request.issue_id = $1 AND (review.return_id IS NULL OR review.status = 'APPROVED') LIMIT 1`, [issueId]);
  if (rowCount) fail(409, 'Já existe retorno pendente ou aprovado para esta saída.', 'STOCK_SERIAL_RETURN_EXISTS');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_stock_serial_return
    (id, company_id, branch_id, serial_id, issue_id, evidence_reference, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [id, ...params, serialId, issueId, reference, explanation, actor.id]);
  return getReturn(client, params, serialId, id);
}

export async function reviewStockSerialReturn(client, actor, serialId, id, { decision, reason } = {}) {
  const params = scope(actor, ['controller']);
  if (typeof id !== 'string' || !uuidPattern.test(id) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe a solicitação de retorno e a decisão.', 'INVALID_STOCK_SERIAL_RETURN_REVIEW');
  }
  const explanation = requiredText(reason, 'a justificativa da revisão', 400);
  const serial = await lockSerial(client, params, serialId);
  const record = await getReturn(client, params, serialId, id);
  if (record.requestedBy === actor.id || serial.createdBy === actor.id) {
    fail(403, 'O retorno exige revisão independente da solicitação e do cadastro.', 'STOCK_SERIAL_SEGREGATION_REQUIRED');
  }
  if (record.status !== 'PENDING') fail(409, 'O retorno já recebeu uma decisão.', 'STOCK_SERIAL_RETURN_ALREADY_REVIEWED');
  const approved = decision === 'approve';
  if (approved) {
    await moveStock(client, actor, 'stock_serial_return', id, new Map([[serial.sku, { onHand: 1, reserved: 0 }]]));
  }
  await client.query(`INSERT INTO erp_stock_serial_return_review
    (return_id, issue_id, requested_by, status, reason, reviewed_by) VALUES ($1,$2,$3,$4,$5,$6)`,
  [id, record.issueId, record.requestedBy, approved ? 'APPROVED' : 'REJECTED', explanation, actor.id]);
  return getReturn(client, params, serialId, id);
}
