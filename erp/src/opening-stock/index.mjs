import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock, stockPosition } from '../platform/stock.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readRoles = ['warehouse', 'controller'];
const issues = {
  invalid: { code: 'INVALID_OPENING_STOCK_LINE', message: 'Use um SKU válido e quantidade inteira positiva.' },
  duplicate: { code: 'DUPLICATE_OPENING_STOCK_SKU', message: 'O SKU aparece mais de uma vez no lote.' },
  inactive: { code: 'OPENING_STOCK_PRODUCT_UNAVAILABLE', message: 'O produto não está ativo no cadastro da empresa.' },
  occupied: { code: 'OPENING_STOCK_ALREADY_EXISTS', message: 'A posição tem saldo, reserva ou histórico de movimentos na filial.' },
};

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta operação de saldo inicial.', 'OPENING_STOCK_ACCESS_DENIED');
}

function label(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_OPENING_STOCK_FIELD');
  }
  return value.trim().normalize('NFC');
}

function parse(payload) {
  if (Object.keys(payload).some(key => !['reference', 'cutoffDate', 'entries'].includes(key))) {
    fail(400, 'Use apenas os campos previstos para o saldo inicial.', 'INVALID_OPENING_STOCK_FIELDS');
  }
  const { cutoffDate, entries } = payload;
  if (!isBusinessDate(cutoffDate) || !Array.isArray(entries) || entries.length < 1 || entries.length > 100) {
    fail(400, 'Informe a data de corte e de 1 a 100 linhas.', 'INVALID_OPENING_STOCK_BATCH');
  }
  const reference = label(payload.reference, 'a referência de migração', 100);
  const rows = entries.map((entry, index) => {
    const sku = typeof entry?.sku === 'string' && skuPattern.test(entry.sku) ? entry.sku : null;
    const quantity = Number.isSafeInteger(entry?.quantity) && entry.quantity > 0 ? entry.quantity : null;
    const valid = sku !== null && quantity !== null && entry && Object.keys(entry).every(key => ['sku', 'quantity'].includes(key));
    return { row: index + 1, sku, quantity, issues: valid ? [] : [issues.invalid] };
  });
  const counts = new Map();
  for (const row of rows) if (row.sku) counts.set(row.sku, (counts.get(row.sku) ?? 0) + 1);
  for (const row of rows) if (counts.get(row.sku) > 1) row.issues.push(issues.duplicate);
  return { reference, cutoffDate, rows };
}

async function inspect(db, actor, skus) {
  const { rows } = await db.query(
    `SELECT product.sku, product.active, COALESCE(stock.on_hand, 0) AS on_hand, COALESCE(stock.reserved, 0) AS reserved,
       EXISTS(SELECT 1 FROM erp_stock_movement movement WHERE movement.company_id = product.company_id
         AND movement.branch_id = $2 AND movement.sku = product.sku) AS has_movement
     FROM erp_product product LEFT JOIN erp_stock_position stock
       ON stock.company_id = product.company_id AND stock.branch_id = $2 AND stock.sku = product.sku
     WHERE product.company_id = $1 AND product.sku = ANY($3::text[])`, [actor.companyId, actor.branchId, skus],
  );
  return new Map(rows.map(row => [row.sku, row]));
}

export async function previewOpeningStock(db, actor, payload) {
  authorize(actor, readRoles);
  const { reference, cutoffDate, rows } = parse(payload);
  const duplicate = await db.query(
    'SELECT id FROM erp_opening_stock_batch WHERE company_id = $1 AND branch_id = $2 AND lower(reference) = lower($3)',
    [actor.companyId, actor.branchId, reference],
  );
  const states = await inspect(db, actor, [...new Set(rows.map(row => row.sku).filter(Boolean))]);
  for (const row of rows) {
    if (!row.sku) continue;
    const position = states.get(row.sku);
    if (!position?.active) row.issues.push(issues.inactive);
    if (position && (Number(position.on_hand) || Number(position.reserved) || position.has_movement)) row.issues.push(issues.occupied);
  }
  const referenceConflict = duplicate.rowCount > 0;
  return { reference, cutoffDate, referenceConflict, ready: !referenceConflict && rows.every(row => row.issues.length === 0),
    total: rows.length, rows };
}

const withLines = `SELECT batch.*, to_char(batch.cutoff_date, 'YYYY-MM-DD') AS cutoff_text,
  ARRAY(SELECT jsonb_build_object('sku', line.sku, 'quantity', line.quantity) FROM erp_opening_stock_line line
    WHERE line.company_id = batch.company_id AND line.branch_id = batch.branch_id AND line.batch_id = batch.id
    ORDER BY line.line) AS entries FROM erp_opening_stock_batch batch`;

function expose(row) {
  return { id: row.id, reference: row.reference, cutoffDate: row.cutoff_text, entries: row.entries, status: row.status,
    createdBy: row.created_by, createdAt: row.created_at, decidedBy: row.decided_by, decidedAt: row.decided_at, reason: row.reason };
}

async function readOpeningStockBatches(db, actor, { status, q = '' } = {}) {
  authorize(actor, readRoles);
  if (status !== undefined && !['DRAFT', 'APPLIED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para os lotes de abertura.', 'INVALID_OPENING_STOCK_STATUS');
  }
  if (typeof q !== 'string' || q.trim().length > 100 || q.includes('\0')) {
    fail(400, 'Informe até 100 caracteres da referência do lote de abertura.', 'INVALID_OPENING_STOCK_SEARCH');
  }
  const reference = q.trim().normalize('NFC');
  const { rows } = await db.query(
    `${withLines} WHERE batch.company_id = $1 AND batch.branch_id = $2 AND ($3::text IS NULL OR batch.status = $3)
       AND ($4 = '' OR strpos(lower(batch.reference), lower($4)) > 0)
     ORDER BY batch.created_at DESC, batch.id DESC LIMIT 100`,
    [actor.companyId, actor.branchId, status ?? null, reference],
  );
  return { filters: { status: status ?? null, q: reference }, batches: rows.map(expose) };
}

export async function listOpeningStockBatches(db, actor, selection) {
  return (await readOpeningStockBatches(db, actor, selection)).batches;
}

export async function exportOpeningStockBatches(db, actor, selection) {
  const { filters, batches } = await readOpeningStockBatches(db, actor, selection);
  return { schemaVersion: 1, ...(filters.q ? { filters } : {}), batches };
}

export async function createOpeningStockBatch(client, actor, payload) {
  authorize(actor, ['warehouse']);
  const preview = await previewOpeningStock(client, actor, payload);
  if (preview.referenceConflict) fail(409, 'Já existe lote com essa referência na filial.', 'DUPLICATE_OPENING_STOCK_REFERENCE');
  if (!preview.ready) {
    throw Object.assign(new Error('O lote contém linhas inválidas ou posições já utilizadas.'), {
      statusCode: 422, code: 'OPENING_STOCK_ROWS_INVALID', details: preview,
    });
  }
  const id = randomUUID();
  const scope = [actor.companyId, actor.branchId, id];
  const { rows: [batch] } = await client.query(
    `INSERT INTO erp_opening_stock_batch (company_id, branch_id, id, reference, cutoff_date, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6) ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING
     RETURNING *, to_char(cutoff_date, 'YYYY-MM-DD') AS cutoff_text`, [...scope, preview.reference, preview.cutoffDate, actor.id],
  );
  if (!batch) fail(409, 'Já existe lote com essa referência na filial.', 'DUPLICATE_OPENING_STOCK_REFERENCE');
  await client.query(
    `INSERT INTO erp_opening_stock_line (company_id, branch_id, batch_id, line, sku, quantity)
     SELECT $1, $2, $3, line, sku, quantity FROM unnest($4::integer[], $5::text[], $6::bigint[]) AS entry(line, sku, quantity)`,
    [...scope, preview.rows.map(row => row.row), preview.rows.map(row => row.sku), preview.rows.map(row => row.quantity)],
  );
  return expose({ ...batch, entries: preview.rows.map(({ sku, quantity }) => ({ sku, quantity })) });
}

async function applyStock(client, actor, batch) {
  const skus = batch.entries.map(entry => entry.sku).sort((left, right) => left.localeCompare(right));
  const products = await client.query(
    'SELECT sku FROM erp_product WHERE company_id = $1 AND sku = ANY($2::text[]) AND active ORDER BY sku FOR SHARE',
    [actor.companyId, skus],
  );
  if (products.rowCount !== skus.length) fail(409, 'Um dos produtos deixou de estar ativo antes da decisão.', 'OPENING_STOCK_PRODUCT_UNAVAILABLE');
  for (const sku of skus) await stockPosition(client, actor, sku);
  const states = await inspect(client, actor, skus);
  if ([...states.values()].some(row => Number(row.on_hand) || Number(row.reserved) || row.has_movement)) {
    fail(409, 'Um dos produtos já tem posição utilizada. Nenhuma linha foi aplicada.', 'OPENING_STOCK_ALREADY_EXISTS');
  }
  const deltas = new Map(batch.entries.map(entry => [entry.sku, { onHand: entry.quantity, reserved: 0 }]));
  await moveStock(client, actor, 'opening_stock', batch.id, deltas);
}

export async function actOnOpeningStockBatch(client, actor, id, action, payload) {
  authorize(actor, ['controller']);
  if (!['apply', 'reject'].includes(action) || Object.keys(payload).some(key => key !== 'reason')) {
    fail(400, 'Ação de saldo inicial inválida.', 'INVALID_OPENING_STOCK_ACTION');
  }
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Lote de saldo inicial não encontrado.', 'OPENING_STOCK_BATCH_NOT_FOUND');
  const reason = label(payload.reason, 'a justificativa', 400);
  const scope = [actor.companyId, actor.branchId, id];
  const { rows: [batch] } = await client.query(
    `${withLines} WHERE batch.company_id = $1 AND batch.branch_id = $2 AND batch.id = $3 FOR UPDATE OF batch`, scope,
  );
  if (!batch) fail(404, 'Lote de saldo inicial não encontrado na filial.', 'OPENING_STOCK_BATCH_NOT_FOUND');
  if (batch.created_by === actor.id) fail(403, 'Quem criou o lote não pode decidir sua aplicação.', 'OPENING_STOCK_SEGREGATION');
  if (batch.status !== 'DRAFT') fail(409, 'O lote já recebeu uma decisão.', 'OPENING_STOCK_INVALID_STATE');
  if (action === 'apply') await applyStock(client, actor, batch);
  const { rows: [decided] } = await client.query(
    `UPDATE erp_opening_stock_batch SET status = $4, decided_by = $5, decided_at = clock_timestamp(), reason = $6
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *, to_char(cutoff_date, 'YYYY-MM-DD') AS cutoff_text`,
    [...scope, action === 'apply' ? 'APPLIED' : 'REJECTED', actor.id, reason],
  );
  return expose({ ...decided, entries: batch.entries });
}
