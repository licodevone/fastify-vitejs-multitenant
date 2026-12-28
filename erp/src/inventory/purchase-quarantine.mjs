import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { stockPosition } from '../platform/stock.mjs';

const roles = ['quality_inspector', 'quality_manager', 'controller', 'warehouse'];
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pageSize = 100;
const registryColumns = `hold.id, hold.purchase_id AS "purchaseId", hold.sku, hold.quantity::double precision AS quantity,
    hold.created_at AS "createdAt",
    CASE WHEN release.hold_id IS NULL THEN 'HELD' ELSE 'RELEASED' END AS status,
    release.released_at AS "releasedAt"`;
const utcEnd = parameter => `((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC')`;
const beforeEnd = (column, parameter) => parameter
  ? ` AND (${parameter}::date IS NULL OR ${column} < ${utcEnd(parameter)})` : '';
const registrySourceAt = parameter => `FROM erp_purchase_quarantine hold
  LEFT JOIN erp_purchase_quarantine_release release ON release.hold_id = hold.id${beforeEnd('release.released_at', parameter)}
  WHERE hold.company_id = $1 AND hold.branch_id = $2${beforeEnd('hold.created_at', parameter)}`;
const registrySource = registrySourceAt();
const holdProjection = parameter => `SELECT ${registryColumns}, hold.receipt_id AS "receiptId", hold.evidence_reference AS "evidenceReference", hold.reason,
    hold.created_by AS "createdBy", release.released_by AS "releasedBy", release.release_reason AS "releaseReason"
  ${registrySourceAt(parameter)}`;
const projection = holdProjection();
const samplesAt = parameter => `SELECT sample.id, sample.revision, sample.sample_size::text AS "sampleSize",
    sample.max_defective::text AS "maxDefective", sample.defective_count::text AS "defectiveCount", sample.method,
    sample.evidence_reference AS "evidenceReference", sample.created_by AS "createdBy", sample.created_at AS "createdAt",
    COALESCE(review.decision, 'PENDING') AS status, review.reason AS "reviewReason", review.reviewed_by AS "reviewedBy",
    review.reviewed_at AS "reviewedAt"
  FROM erp_purchase_quarantine_sample sample
  LEFT JOIN erp_purchase_quarantine_sample_review review ON review.sample_id = sample.id${beforeEnd('review.reviewed_at', parameter)}
  WHERE sample.hold_id = $1${beforeEnd('sample.created_at', parameter)}`;
const sampleProjection = samplesAt();

function scope(actor, allowed = roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !allowed.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à retenção de recebimentos.', 'PURCHASE_QUARANTINE_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'PURCHASE_QUARANTINE_INVALID_ID');
  return value;
}

function requiredText(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.trim().length > max) {
    fail(400, `Informe ${name} com até ${max} caracteres.`, 'PURCHASE_QUARANTINE_INVALID_INPUT');
  }
  return value.trim();
}

async function findPurchase(db, keys, lock = false) {
  const { rows: [row] } = await db.query(`SELECT snapshot FROM erp_purchase
    WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, keys);
  if (!row) fail(404, 'Compra não encontrada nesta filial.', 'PURCHASE_NOT_FOUND');
  return row.snapshot;
}

async function findHold(db, keys, id, asOf) {
  const { rows: [hold] } = await db.query(`${holdProjection('$5')} AND hold.purchase_id = $3 AND hold.id = $4`, [...keys, id, asOf ?? null]);
  if (!hold) fail(404, 'Retenção não encontrada nesta compra.', 'PURCHASE_QUARANTINE_NOT_FOUND');
  return hold;
}

export async function listPurchaseQuarantineCandidates(db, actor) {
  const { rows } = await db.query(`SELECT purchase.id AS "purchaseId", receipt->>'id' AS "receiptId", receipt->>'occurredAt' AS "receivedAt",
      (SELECT jsonb_agg(jsonb_build_object('sku', item->>'sku', 'quantity', item->'quantity'))
       FROM jsonb_array_elements(receipt->'items') item) AS items
    FROM erp_purchase purchase CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'receipts') receipt
    WHERE purchase.company_id = $1 AND purchase.branch_id = $2 AND receipt->>'status' = 'RECORDED'
    ORDER BY receipt->>'occurredAt' DESC, purchase.id, receipt->>'id' LIMIT $3`, [...scope(actor), pageSize + 1]);
  return { receipts: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

async function readPurchaseQuarantines(db, actor, purchaseId, { status, sku, receiptId } = {}, select) {
  const params = scope(actor);
  const id = purchaseId === undefined ? null : identifier(purchaseId).toLowerCase();
  if (status !== undefined && !['HELD', 'RELEASED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as retenções.', 'PURCHASE_QUARANTINE_INVALID_STATUS');
  }
  const held = status === undefined ? null : status === 'HELD';
  const product = sku === undefined ? undefined : requiredText(sku, 'o SKU', 120);
  const receipt = receiptId === undefined ? undefined : requiredText(receiptId, 'o recebimento', 120);
  if (id) await findPurchase(db, [...params, id]);
  const { rows } = await db.query(`${select} AND ($3::uuid IS NULL OR hold.purchase_id = $3)
    AND ($4::boolean IS NULL OR (release.hold_id IS NULL) = $4)
    AND ($6::text IS NULL OR hold.sku = $6) AND ($7::text IS NULL OR hold.receipt_id = $7)
    ORDER BY hold.created_at DESC, hold.id DESC LIMIT $5`, [...params, id, held, pageSize + 1, product ?? null, receipt ?? null]);
  const filters = { purchaseId: id, status: status ?? null, ...(product === undefined ? {} : { sku: product }),
    ...(receipt === undefined ? {} : { receiptId: receipt }) };
  return { filters, holds: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function listPurchaseQuarantines(db, actor, purchaseId, filters) {
  const { holds, truncated } = await readPurchaseQuarantines(db, actor, purchaseId, filters, projection);
  return { holds, truncated };
}

export async function exportPurchaseQuarantineRegistry(db, actor, purchaseId, filters) {
  return { schemaVersion: 1, ...await readPurchaseQuarantines(db, actor, purchaseId, filters, `SELECT ${registryColumns} ${registrySource}`) };
}

export async function listPurchaseQuarantineSuppliers(db, actor) {
  const { rows } = await db.query(`WITH receipts AS (
    SELECT hold.sku, hold.quantity, hold.created_at, release.hold_id,
      supplier.id AS supplier_id, coalesce(supplier.name, purchase.snapshot->>'supplier') AS supplier_name
    FROM erp_purchase_quarantine hold
    JOIN erp_purchase purchase ON purchase.id = hold.purchase_id
      AND purchase.company_id = hold.company_id AND purchase.branch_id = hold.branch_id
    LEFT JOIN erp_partner supplier ON supplier.company_id = hold.company_id
      AND supplier.id = (purchase.snapshot->'supplierPartner'->>'id')::uuid
    LEFT JOIN erp_purchase_quarantine_release release ON release.hold_id = hold.id
    WHERE hold.company_id = $1 AND hold.branch_id = $2
  ), totals AS (
    SELECT supplier_id, supplier_name, sku,
      coalesce(sum(quantity) FILTER (WHERE hold_id IS NULL), 0)::text AS held_quantity,
      coalesce(sum(quantity) FILTER (WHERE hold_id IS NOT NULL), 0)::text AS released_quantity,
      min(created_at) FILTER (WHERE hold_id IS NULL) AS oldest_open_at
    FROM receipts GROUP BY supplier_id, supplier_name, sku
  )
  SELECT supplier_id AS "supplierId", supplier_name AS "supplierName", sku, held_quantity AS "heldQuantity",
    released_quantity AS "releasedQuantity", oldest_open_at AS "oldestOpenAt",
    CASE WHEN oldest_open_at IS NOT NULL
      THEN floor(greatest(0, extract(epoch FROM statement_timestamp() - oldest_open_at)) / 86400)::integer
      END AS "oldestOpenDays"
  FROM totals ORDER BY oldest_open_at ASC NULLS LAST, supplier_name, supplier_id, sku
  LIMIT $3`, [...scope(actor), pageSize + 1]);
  return { branchId: actor.branchId, suppliers: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createPurchaseQuarantine(client, actor, purchaseId, input = {}) {
  const keys = [...scope(actor, ['quality_inspector']), identifier(purchaseId)];
  const receiptId = requiredText(input.receiptId, 'o recebimento', 120);
  const sku = requiredText(input.sku, 'o SKU', 120);
  const evidence = requiredText(input.evidenceReference, 'a referência da conferência física', 160);
  const reason = requiredText(input.reason, 'a justificativa', 400);
  const { quantity } = input;
  if (!Number.isSafeInteger(quantity) || quantity < 1) fail(400, 'Informe a quantidade inteira positiva.', 'PURCHASE_QUARANTINE_INVALID_QUANTITY');
  const purchase = await findPurchase(client, keys, true);
  const item = purchase.receipts.find(receipt => receipt.id === receiptId && receipt.status === 'RECORDED')?.items.find(line => line.sku === sku);
  if (!item) fail(409, 'Informe um item de um recebimento ativo desta compra.', 'PURCHASE_QUARANTINE_RECEIPT_REQUIRED');
  const position = await stockPosition(client, actor, sku);
  const { rows: [stock] } = await client.query(`SELECT
      COALESCE((SELECT sum(quantity) FROM erp_lot_protected_stock WHERE company_id = $1 AND branch_id = $2 AND sku = $5), 0)::text AS protected,
      COALESCE((SELECT sum(quantity) FROM erp_active_purchase_quarantine
        WHERE company_id = $1 AND branch_id = $2 AND purchase_id = $3 AND receipt_id = $4 AND sku = $5), 0)::text AS held`,
  [...keys, receiptId, sku]);
  if (BigInt(quantity) + BigInt(stock.held) > BigInt(item.quantity)) {
    fail(409, 'A retenção excede a quantidade recebida disponível para conferência.', 'PURCHASE_QUARANTINE_RECEIPT_LIMIT');
  }
  if (BigInt(quantity) + BigInt(stock.protected) > BigInt(position.onHand - position.reserved)) {
    fail(409, 'A retenção excede o saldo genérico livre da filial.', 'PURCHASE_QUARANTINE_INSUFFICIENT_STOCK');
  }
  const id = randomUUID();
  await client.query(`INSERT INTO erp_purchase_quarantine (id, company_id, branch_id, purchase_id, receipt_id, sku, quantity, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, ...keys, receiptId, sku, quantity, evidence, reason, actor.id]);
  return findHold(client, keys, id);
}

export async function releasePurchaseQuarantine(client, actor, purchaseId, holdId, { reason } = {}) {
  const keys = [...scope(actor, ['quality_manager']), identifier(purchaseId)];
  const id = identifier(holdId);
  const explanation = requiredText(reason, 'a justificativa da liberação', 400);
  await findPurchase(client, keys, true);
  const hold = await findHold(client, keys, id);
  if (hold.status !== 'HELD') fail(409, 'A retenção já foi liberada.', 'PURCHASE_QUARANTINE_ALREADY_RELEASED');
  if (hold.createdBy === actor.id) fail(403, 'A liberação exige revisão independente.', 'PURCHASE_QUARANTINE_SEGREGATION');
  const sample = await latestSample(client, hold.id);
  if (sample && sample.status !== 'APPROVED') {
    fail(409, 'Conclua a revisão da amostragem antes de liberar a retenção.', 'PURCHASE_QUARANTINE_SAMPLE_REQUIRED');
  }
  await stockPosition(client, actor, hold.sku);
  await client.query(`INSERT INTO erp_purchase_quarantine_release (hold_id, created_by, released_by, release_reason)
    VALUES ($1,$2,$3,$4)`, [id, hold.createdBy, actor.id, explanation]);
  return findHold(client, keys, id);
}

async function latestSample(db, holdId) {
  const { rows: [sample] } = await db.query(`${sampleProjection} ORDER BY sample.revision DESC LIMIT 1`, [holdId]);
  return sample;
}

function validateSampleCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC válida.', 'PURCHASE_QUARANTINE_INVALID_SAMPLE_CUTOFF');
  }
}

export async function listPurchaseQuarantineSamples(db, actor, purchaseId, holdId, { asOf } = {}) {
  const keys = [...scope(actor), identifier(purchaseId)];
  validateSampleCutoff(asOf);
  const hold = await findHold(db, keys, identifier(holdId), asOf);
  const { rows } = await db.query(`${samplesAt('$3')} ORDER BY sample.revision DESC LIMIT $2`, [hold.id, pageSize + 1, asOf ?? null]);
  return { samples: rows.slice(0, pageSize), truncated: rows.length > pageSize, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportPurchaseQuarantineSampleDossier(db, actor, purchaseId, holdId, sampleId, { asOf } = {}) {
  const keys = [...scope(actor), identifier(purchaseId)];
  validateSampleCutoff(asOf);
  const id = identifier(sampleId);
  const hold = await findHold(db, keys, identifier(holdId), asOf);
  const { rows: [sample] } = await db.query(`${samplesAt('$3')} AND sample.id = $2`, [hold.id, id, asOf ?? null]);
  if (!sample) fail(404, 'Amostra não encontrada nesta retenção.', 'PURCHASE_QUARANTINE_SAMPLE_NOT_FOUND');
  const { rows: [previous] } = await db.query(`${samplesAt('$3')} AND sample.revision < $2 ORDER BY sample.revision DESC LIMIT 1`,
    [hold.id, sample.revision, asOf ?? null]);
  const measure = key => String(BigInt(sample[key]) - BigInt(previous[key]));
  const comparison = previous ? { sampleSizeDelta: measure('sampleSize'), maxDefectiveDelta: measure('maxDefective'),
    defectiveCountDelta: measure('defectiveCount') } : null;
  return { schemaVersion: 1, hold, sample, previous: previous ?? null, comparison, ...(asOf === undefined ? {} : { asOf }) };
}

async function lockHeldQuarantine(client, keys, holdId) {
  const id = identifier(holdId);
  await findPurchase(client, keys, true);
  const hold = await findHold(client, keys, id);
  if (hold.status !== 'HELD') fail(409, 'A retenção já foi liberada.', 'PURCHASE_QUARANTINE_ALREADY_RELEASED');
  return hold;
}

export async function createPurchaseQuarantineSample(client, actor, purchaseId, holdId, input = {}) {
  const keys = [...scope(actor, ['quality_inspector']), identifier(purchaseId)];
  const { sampleSize, maxDefective, defectiveCount } = input;
  if (![sampleSize, maxDefective, defectiveCount].every(value => Number.isSafeInteger(value) && value >= 0)
      || sampleSize < 1 || maxDefective > sampleSize || defectiveCount > sampleSize) {
    fail(400, 'Informe o tamanho da amostra, o limite e a quantidade de unidades com defeito.', 'PURCHASE_QUARANTINE_SAMPLE_INVALID_COUNTS');
  }
  const method = requiredText(input.method, 'o método de amostragem', 400);
  const evidence = requiredText(input.evidenceReference, 'a referência da evidência', 160);
  const hold = await lockHeldQuarantine(client, keys, holdId);
  if (sampleSize > hold.quantity) fail(409, 'A amostra excede o total retido.', 'PURCHASE_QUARANTINE_SAMPLE_EXCEEDS_HOLD');
  const previous = await latestSample(client, hold.id);
  if (previous && previous.status !== 'REJECTED') {
    fail(409, 'A retenção já tem uma amostra pendente ou aprovada.', 'PURCHASE_QUARANTINE_SAMPLE_CONFLICT');
  }
  if (previous && (sampleSize < Number(previous.sampleSize) || maxDefective > Number(previous.maxDefective)
      || evidence === previous.evidenceReference)) {
    fail(409, 'Uma nova amostra exige outra evidência e critérios pelo menos tão rigorosos quanto os anteriores.',
      'PURCHASE_QUARANTINE_SAMPLE_REWORK_REQUIRED');
  }
  await client.query(`INSERT INTO erp_purchase_quarantine_sample
    (id, hold_id, revision, sample_size, max_defective, defective_count, method, evidence_reference, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [randomUUID(), hold.id, (previous?.revision ?? 0) + 1, sampleSize, maxDefective, defectiveCount, method, evidence, actor.id]);
  return latestSample(client, hold.id);
}

export async function reviewPurchaseQuarantineSample(client, actor, purchaseId, holdId, sampleId, { decision, reason } = {}) {
  const keys = [...scope(actor, ['quality_manager']), identifier(purchaseId)];
  const id = identifier(sampleId);
  const explanation = requiredText(reason, 'o parecer de revisão', 400);
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe uma decisão válida.', 'PURCHASE_QUARANTINE_SAMPLE_INVALID_DECISION');
  }
  const hold = await lockHeldQuarantine(client, keys, holdId);
  const { rows: [sample] } = await client.query(`${sampleProjection} AND sample.id = $2`, [hold.id, id]);
  if (!sample) fail(404, 'Amostra não encontrada nesta retenção.', 'PURCHASE_QUARANTINE_SAMPLE_NOT_FOUND');
  if (sample.createdBy === actor.id) fail(403, 'A amostra exige revisão independente.', 'PURCHASE_QUARANTINE_SAMPLE_SEGREGATION');
  if (sample.status !== 'PENDING') fail(409, 'A amostra já recebeu uma decisão.', 'PURCHASE_QUARANTINE_SAMPLE_ALREADY_REVIEWED');
  if (decision === 'approve' && BigInt(sample.defectiveCount) > BigInt(sample.maxDefective)) {
    fail(409, 'A amostra excede o limite de unidades com defeito.', 'PURCHASE_QUARANTINE_SAMPLE_OUTSIDE_LIMIT');
  }
  const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
  await client.query(`INSERT INTO erp_purchase_quarantine_sample_review (sample_id, created_by, decision, reason, reviewed_by)
    VALUES ($1,$2,$3,$4,$5)`, [id, sample.createdBy, status, explanation, actor.id]);
  return latestSample(client, hold.id);
}
