import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { lockMaintenancePartMappings, validateMaintenancePartAccounts } from './part-account-mapping.mjs';
import { getMaintenancePartPostingPreview } from './part-posting-preview.mjs';
import { compareValuationScenario } from './valuation-scenario.mjs';

const orderScope = 'company_id = $1 AND branch_id = $2 AND order_id = $3';
const readers = ['maintenance_planner', 'maintenance_technician', 'controller'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pageSize = 100;
const queueStatuses = new Set(['PENDING', 'APPROVED', 'REJECTED', 'ALL']);
const queueValuationStatuses = new Set(['UNDECLARED', ...queueStatuses]);
const queuePeriod = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const columns = `id, order_id AS "orderId", sku, snapshot, status, reason, created_by AS "createdBy",
  created_at AS "createdAt", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const valuationColumns = `id, draft_id AS "draftId", valuation, differences, status, reason, created_by AS "createdBy",
  created_at AS "createdAt", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às propostas contábeis de manutenção.', 'MAINTENANCE_PART_POSTING_DRAFT_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function scopedOrder(actor, orderId, roles) {
  const keys = scope(actor, roles);
  if (typeof orderId !== 'string' || !uuid.test(orderId)) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return [...keys, orderId];
}

function requiredText(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${limit} caracteres.`, 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_INPUT');
  }
  return value.trim();
}

async function lockOrder(client, keys) {
  const { rowCount } = await client.query(`SELECT id FROM erp_maintenance_order
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR NO KEY UPDATE`, keys);
  if (!rowCount) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
}

function snapshotFor(preview, row) {
  if (row?.status !== 'MAPPED') return null;
  const { basis } = row;
  return { accountingPeriod: preview.accountingPeriod, row: { ...row, basis: { ...basis, reviewedAt: basis.reviewedAt.toISOString() } } };
}

function currentDraft(draft, preview, row) {
  return { ...draft, current: isDeepStrictEqual(draft.snapshot, snapshotFor(preview, row)) };
}

function postingReadiness(draft, preview, row) {
  const period = preview.accountingPeriod;
  const comparablePeriod = { ...period, status: draft.snapshot.accountingPeriod.status };
  const blockers = [];
  if (period.status !== 'OPEN') blockers.push('PERIOD_NOT_OPEN');
  if (!isDeepStrictEqual(comparablePeriod, draft.snapshot.accountingPeriod)
      || !isDeepStrictEqual(draft.snapshot.row, snapshotFor(preview, row)?.row)) {
    blockers.push('EVIDENCE_CHANGED');
  }
  blockers.push('NO_INVENTORY_VALUATION_LINK');
  const { id: basisId, evidenceReference } = draft.snapshot.row.basis;
  return { status: 'BLOCKED', costSource: { type: 'MANUAL', basisId, evidenceReference, inventoryValuationId: null }, blockers };
}

async function lockSnapshot(client, actor, keys, sku) {
  // Cost basis decisions hold the order lock. A stock return locks the consumed part before approval.
  await client.query(`SELECT id FROM erp_maintenance_part WHERE ${orderScope} AND status = 'CONSUMED'
    AND sku = $4 ORDER BY id FOR UPDATE`, [...keys, sku]);
  await client.query('SELECT company_id FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE', [actor.companyId]);
  const { rowCount } = await client.query(`SELECT accounting.period FROM erp_maintenance_order work
    JOIN erp_accounting_policy policy ON policy.company_id = work.company_id
    JOIN erp_accounting_period accounting ON accounting.company_id = work.company_id
      AND accounting.period = date_trunc('month', work.finished_at AT TIME ZONE policy.time_zone)::date
    WHERE work.company_id = $1 AND work.branch_id = $2 AND work.id = $3
      AND work.status = 'COMPLETED' AND accounting.status = 'OPEN' FOR SHARE OF accounting`, keys);
  if (!rowCount) {
    fail(409, 'A conclusão da ordem deve pertencer a um período contábil cadastrado e aberto.', 'MAINTENANCE_PART_POSTING_DRAFT_PERIOD_NOT_OPEN');
  }
  await lockMaintenancePartMappings(client, actor, { shared: true });
  const preview = await getMaintenancePartPostingPreview(client, actor, keys[2]);
  const snapshot = preview.accountingPeriod.status === 'OPEN' ? snapshotFor(preview, preview.rows.find(row => row.sku === sku)) : null;
  if (!snapshot) {
    fail(409, 'A peça precisa de consumo conciliado, base de custo vigente e mapeamento contábil válido.', 'MAINTENANCE_PART_POSTING_DRAFT_INELIGIBLE');
  }
  const { debitAccount, creditAccount } = snapshot.row.mapping;
  await validateMaintenancePartAccounts(client, actor.companyId, debitAccount, creditAccount);
  return snapshot;
}

function sourceKey(sku, basisId, mappingId, date) {
  return JSON.stringify([sku, basisId, mappingId, date]);
}

function requireDraftId(draftId) {
  if (typeof draftId !== 'string' || !uuid.test(draftId)) {
    fail(404, 'Proposta contábil não encontrada.', 'MAINTENANCE_PART_POSTING_DRAFT_NOT_FOUND');
  }
}

async function selectDraftEvidence(db, keys, draftId, preview) {
  const { rows: [draft] } = await db.query(`SELECT ${columns} FROM erp_maintenance_part_posting_draft
    WHERE ${orderScope} AND id = $4`, [...keys, draftId]);
  if (!draft) fail(404, 'Proposta contábil não encontrada.', 'MAINTENANCE_PART_POSTING_DRAFT_NOT_FOUND');
  const row = preview.rows.find(candidate => candidate.sku === draft.sku);
  const selected = {
    selectedDraft: currentDraft(draft, preview, row),
    currentEvidence: { accountingPeriod: preview.accountingPeriod, row: row ?? null },
  };
  if (draft.status === 'APPROVED') selected.postingReadiness = postingReadiness(draft, preview, row);
  return selected;
}

export async function exportMaintenancePartPostingReadiness(db, actor, orderId, { draftId } = {}) {
  const keys = scopedOrder(actor, orderId, readers);
  requireDraftId(draftId);
  const preview = await getMaintenancePartPostingPreview(db, actor, orderId);
  const evidence = await selectDraftEvidence(db, keys, draftId, preview);
  if (!evidence.postingReadiness) {
    fail(409, 'A proposta contábil precisa estar aprovada.', 'MAINTENANCE_PART_POSTING_DRAFT_NOT_APPROVED');
  }
  return { schemaVersion: 1, ...evidence };
}

export async function compareMaintenancePartValuationScenario(db, actor, orderId, { draftId, valuation } = {}) {
  const evidence = await exportMaintenancePartPostingReadiness(db, actor, orderId, { draftId });
  return compareValuationScenario(actor, evidence, valuation);
}

export async function listMaintenancePartValuationDeclarations(db, actor, orderId, draftId) {
  scopedOrder(actor, orderId, ['maintenance_planner', 'controller']);
  const evidence = await exportMaintenancePartPostingReadiness(db, actor, orderId, { draftId });
  const { rows } = await db.query(`SELECT ${valuationColumns} FROM erp_maintenance_part_valuation_declaration
    WHERE draft_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`, [draftId, pageSize + 1]);
  return { schemaVersion: 1, draftId, declarations: rows.slice(0, pageSize), truncated: rows.length > pageSize,
    postingReadiness: evidence.postingReadiness };
}

export async function createMaintenancePartValuationDeclaration(client, actor, orderId, draftId, input = {}) {
  const keys = scopedOrder(actor, orderId, ['maintenance_planner']);
  const reason = requiredText(input.reason, 'a justificativa', 400);
  const { sku, currency, period, netQuantity, costMinor, basisEvidenceReference, valuationReference, validFrom, validThrough } = input;
  const valuation = { companyId: actor.companyId, branchId: actor.branchId, orderId: orderId.toLowerCase(),
    sku, currency, period, netQuantity, costMinor, basisEvidenceReference, valuationReference, validFrom, validThrough: validThrough ?? null };
  await lockOrder(client, keys);
  const evidence = await exportMaintenancePartPostingReadiness(client, actor, orderId, { draftId });
  const { differences } = compareValuationScenario(actor, evidence, valuation);
  const { rows: [declaration] } = await client.query(`INSERT INTO erp_maintenance_part_valuation_declaration
    (id, draft_id, valuation, differences, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT DO NOTHING RETURNING ${valuationColumns}`, [randomUUID(), draftId, valuation, differences, reason, actor.id]);
  if (!declaration) fail(409, 'Já existe uma declaração em revisão ou aprovada para a proposta.', 'MAINTENANCE_PART_VALUATION_CONFLICT');
  return declaration;
}

export async function reviewMaintenancePartValuationDeclaration(client, actor, orderId, draftId, declarationId, { decision, reason } = {}) {
  const keys = scopedOrder(actor, orderId, ['controller']);
  if (typeof declarationId !== 'string' || declarationId.length !== 36 || !uuid.test(declarationId)) {
    fail(404, 'Declaração de valoração não encontrada.', 'MAINTENANCE_PART_VALUATION_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe uma decisão válida.', 'MAINTENANCE_PART_VALUATION_INVALID_DECISION');
  const note = requiredText(reason, 'a justificativa', 400);
  await lockOrder(client, keys);
  const evidence = await exportMaintenancePartPostingReadiness(client, actor, orderId, { draftId });
  const { rows: [declaration] } = await client.query(`SELECT ${valuationColumns}
    FROM erp_maintenance_part_valuation_declaration WHERE draft_id = $1 AND id = $2 FOR UPDATE`, [draftId, declarationId]);
  if (!declaration) fail(404, 'Declaração de valoração não encontrada.', 'MAINTENANCE_PART_VALUATION_NOT_FOUND');
  if (declaration.createdBy === actor.id) fail(403, 'A declaração exige revisão independente.', 'MAINTENANCE_PART_VALUATION_SEGREGATION');
  if (declaration.status !== 'PENDING') fail(409, 'A declaração já recebeu uma decisão.', 'MAINTENANCE_PART_VALUATION_REVIEWED');
  if (decision === 'approve') {
    const snapshot = await lockSnapshot(client, actor, keys, evidence.selectedDraft.sku);
    if (declaration.differences.length || !isDeepStrictEqual(snapshot, evidence.selectedDraft.snapshot)) {
      fail(409, 'Confira as divergências antes de registrar outra declaração.', 'MAINTENANCE_PART_VALUATION_MISMATCH');
    }
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_maintenance_part_valuation_declaration SET status = $3,
    reviewed_by = $4, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $5
    WHERE draft_id = $1 AND id = $2 RETURNING ${valuationColumns}`,
  [draftId, declarationId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, note]);
  return reviewed;
}

export async function listMaintenancePartPostingDrafts(db, actor, orderId, { draftId } = {}) {
  const keys = scopedOrder(actor, orderId, readers);
  if (draftId !== undefined) requireDraftId(draftId);
  const preview = await getMaintenancePartPostingPreview(db, actor, orderId);
  const bySku = new Map(preview.rows.map(row => [row.sku, row]));
  const selected = draftId === undefined ? undefined : await selectDraftEvidence(db, keys, draftId, preview);
  const { rows } = await db.query(`SELECT ${columns} FROM erp_maintenance_part_posting_draft
    WHERE ${orderScope} ORDER BY created_at DESC, id DESC LIMIT $4`, [...keys, pageSize + 1]);
  const { rows: active } = await db.query(`SELECT sku, status, basis_id AS "basisId", mapping_id AS "mappingId",
    to_char(posting_date, 'YYYY-MM-DD') AS date
    FROM erp_maintenance_part_posting_draft WHERE ${orderScope} AND status IN ('PENDING', 'APPROVED')`, keys);
  const pending = new Set(active.filter(row => row.status === 'PENDING').map(row => row.sku));
  const approved = new Set(active.filter(row => row.status === 'APPROVED')
    .map(row => sourceKey(row.sku, row.basisId, row.mappingId, row.date)));
  const eligibleRows = preview.accountingPeriod.status === 'OPEN' ? preview.rows
    .filter(row => row.status === 'MAPPED' && !pending.has(row.sku)
      && !approved.has(sourceKey(row.sku, row.basis.id, row.mapping.id, preview.accountingPeriod.date)))
    .map(({ sku, netQuantity, basis }) => ({ sku, netQuantity, currency: basis.currency, costMinor: basis.costMinor })) : [];
  return { drafts: rows.slice(0, pageSize).map(draft => currentDraft(draft, preview, bySku.get(draft.sku))),
    truncated: rows.length > pageSize, eligibleRows, ...selected };
}

async function readMaintenancePartPostingDraftQueue(db, actor, {
  status = 'PENDING', orderId, sku, period, cursor, limit, valuationStatus, asOf, currency, minCostMinor, maxCostMinor,
} = {}) {
  const keys = scope(actor, ['controller']);
  if (!queueStatuses.has(status)) fail(400, 'Informe uma situação válida para a fila de propostas.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_STATUS');
  if (valuationStatus !== undefined && !queueValuationStatuses.has(valuationStatus)) {
    fail(400, 'Informe uma situação válida da declaração de valoração.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_VALUATION_STATUS');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte UTC válida no formato AAAA-MM-DD.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CUTOFF');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe um código de moeda com três letras maiúsculas.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CURRENCY');
  }
  for (const bound of [minCostMinor, maxCostMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound.trim() !== bound || !/^(0|[1-9][0-9]{0,39})$/.test(bound))) {
      fail(400, 'Informe custos inteiros de até 40 dígitos em unidades monetárias mínimas.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_COST_RANGE');
    }
  }
  if (minCostMinor !== undefined && maxCostMinor !== undefined && BigInt(minCostMinor) > BigInt(maxCostMinor)) {
    fail(400, 'O custo mínimo deve ser menor ou igual ao máximo.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_COST_RANGE');
  }
  if ((orderId !== undefined && (typeof orderId !== 'string' || orderId.length !== 36 || !uuid.test(orderId)))
      || (period !== undefined && (typeof period !== 'string' || period.length !== 7 || !queuePeriod.test(period)))) {
    fail(400, 'Informe um UUID de ordem e uma competência AAAA-MM válidos.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_QUEUE_FILTER');
  }
  const selectedOrder = orderId?.toLowerCase();
  const selectedSku = sku === undefined ? undefined : requiredText(sku, 'o SKU completo', 120);
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a fila de propostas.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CURSOR');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 propostas.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_LIMIT');
  }
  const paginate = limit !== undefined || cursor !== undefined || asOf !== undefined;
  const { rows } = await db.query(`WITH bounds AS (
      SELECT ($11::date + 1)::timestamp AT TIME ZONE 'UTC' AS cutoff
    ), scoped AS (
      SELECT id, order_id, sku, snapshot, created_at, created_by, reason, cutoff,
        CASE WHEN reviewed_at >= cutoff THEN 'PENDING' ELSE status END AS status,
        CASE WHEN cutoff IS NULL OR reviewed_at < cutoff THEN reviewed_by END AS reviewed_by,
        CASE WHEN cutoff IS NULL OR reviewed_at < cutoff THEN reviewed_at END AS reviewed_at,
        CASE WHEN cutoff IS NULL OR reviewed_at < cutoff THEN review_reason END AS review_reason
      FROM erp_maintenance_part_posting_draft CROSS JOIN bounds
      WHERE company_id = $1 AND branch_id = $2 AND ($5::uuid IS NULL OR order_id = $5)
        AND ($6::text IS NULL OR sku = $6)
        AND ($7::date IS NULL OR (posting_date >= $7 AND posting_date < $7::date + interval '1 month'))
        AND (cutoff IS NULL OR created_at < cutoff)
    ), anchor AS (
      SELECT created_at, id FROM scoped WHERE id = $8
    ), filtered AS (
      SELECT scoped.*, coalesce(declaration."valuationStatus", 'UNDECLARED') AS "valuationStatus"
      FROM scoped LEFT JOIN LATERAL (
        SELECT CASE WHEN reviewed_at >= scoped.cutoff THEN 'PENDING' ELSE status END AS "valuationStatus"
        FROM erp_maintenance_part_valuation_declaration
        WHERE draft_id = scoped.id AND $10::text IS NOT NULL
          AND (scoped.cutoff IS NULL OR created_at < scoped.cutoff)
        ORDER BY created_at DESC, id DESC LIMIT 1
      ) declaration ON TRUE
      CROSS JOIN LATERAL (
        SELECT CASE WHEN scoped.snapshot #>> '{row,basis,costMinor}' ~ '^(0|[1-9][0-9]{0,39})$'
          THEN (scoped.snapshot #>> '{row,basis,costMinor}')::numeric END AS cost
      ) frozen
      WHERE ($3 = 'ALL' OR scoped.status = $3)
        AND ($10::text IS NULL OR $10 = 'ALL' OR coalesce(declaration."valuationStatus", 'UNDECLARED') = $10)
        AND ($12::text IS NULL OR scoped.snapshot #>> '{row,basis,currency}' = $12)
        AND ($13::numeric IS NULL OR frozen.cost >= $13)
        AND ($14::numeric IS NULL OR frozen.cost <= $14)
    ), page AS (
      SELECT ${columns}, "valuationStatus" FROM filtered
      WHERE ($8::uuid IS NULL OR (created_at, id) > (SELECT created_at, id FROM anchor))
      ORDER BY created_at, id LIMIT $4
    )
    SELECT page.*, ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount"
    FROM (SELECT 1) report LEFT JOIN page ON true ORDER BY page."createdAt", page.id`,
  [...keys, status, size + 1, selectedOrder ?? null, selectedSku ?? null, period === undefined ? null : `${period}-01`, cursor ?? null, paginate,
    valuationStatus ?? null, asOf ?? null, currency ?? null, minCostMinor ?? null, maxCostMinor ?? null]);
  const { cursorFound, filteredCount } = rows[0];
  if (!cursorFound) {
    fail(400, 'Use um cursor da filial, ordem, SKU, competência e data de corte consultados.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_CURSOR');
  }
  const drafts = rows[0].id ? rows.slice(0, size).map(({ cursorFound, filteredCount, valuationStatus: declaredStatus, ...draft }) =>
    ({ ...draft, ...(valuationStatus === undefined ? {} : { valuationStatus: declaredStatus }) })) : [];
  const truncated = rows.length > size;
  const filters = { status, ...Object.fromEntries(Object.entries({ orderId: selectedOrder, sku: selectedSku, period, valuationStatus, asOf,
    currency, minCostMinor, maxCostMinor,
    cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { drafts, truncated, ...(paginate ? { filteredCount } : {}),
    ...(truncated || paginate ? { nextCursor: truncated ? drafts.at(-1).id : null } : {}) } };
}

export async function listMaintenancePartPostingDraftQueue(db, actor, selection) {
  return (await readMaintenancePartPostingDraftQueue(db, actor, selection)).report;
}

export async function exportMaintenancePartPostingDraftQueue(db, actor, selection) {
  const { filters, report } = await readMaintenancePartPostingDraftQueue(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function createMaintenancePartPostingDraft(client, actor, orderId, input = {}) {
  const keys = scopedOrder(actor, orderId, ['maintenance_planner']);
  const sku = requiredText(input.sku, 'o SKU', 120);
  const reason = requiredText(input.reason, 'a justificativa', 400);
  await lockOrder(client, keys);
  const snapshot = await lockSnapshot(client, actor, keys, sku);
  const { row: { basis, mapping }, accountingPeriod: { date } } = snapshot;
  const { rowCount } = await client.query(`SELECT 1 FROM erp_maintenance_part_posting_draft
    WHERE ${orderScope} AND sku = $4 AND basis_id = $5 AND mapping_id = $6 AND posting_date = $7 AND status = 'APPROVED'`,
  [...keys, sku, basis.id, mapping.id, date]);
  if (rowCount) fail(409, 'Já há uma proposta aprovada para esta base, mapeamento e data.', 'MAINTENANCE_PART_POSTING_DRAFT_CONFLICT');
  const { rows: [draft] } = await client.query(`INSERT INTO erp_maintenance_part_posting_draft
    (company_id, branch_id, order_id, id, sku, basis_id, mapping_id, posting_date, snapshot, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), sku, basis.id, mapping.id, date, snapshot, reason, actor.id]);
  if (!draft) fail(409, 'Já há uma proposta de lançamento pendente para esta peça.', 'MAINTENANCE_PART_POSTING_DRAFT_CONFLICT');
  return draft;
}

export async function reviewMaintenancePartPostingDraft(client, actor, orderId, draftId, { decision, reason } = {}) {
  const keys = scopedOrder(actor, orderId, ['controller']);
  if (typeof draftId !== 'string' || !uuid.test(draftId)) {
    fail(404, 'Proposta contábil não encontrada.', 'MAINTENANCE_PART_POSTING_DRAFT_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe uma decisão válida.', 'MAINTENANCE_PART_POSTING_DRAFT_INVALID_DECISION');
  }
  const note = requiredText(reason, 'a justificativa', 400);
  await lockOrder(client, keys);
  const { rows: [draft] } = await client.query(`SELECT ${columns} FROM erp_maintenance_part_posting_draft
    WHERE ${orderScope} AND id = $4 FOR UPDATE`, [...keys, draftId]);
  if (!draft) fail(404, 'Proposta contábil não encontrada.', 'MAINTENANCE_PART_POSTING_DRAFT_NOT_FOUND');
  if (draft.createdBy === actor.id) fail(403, 'A proposta contábil exige revisão independente.', 'MAINTENANCE_PART_POSTING_DRAFT_SEGREGATION');
  if (draft.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'MAINTENANCE_PART_POSTING_DRAFT_REVIEWED');
  if (decision === 'approve') {
    const snapshot = await lockSnapshot(client, actor, keys, draft.sku);
    if (!isDeepStrictEqual(draft.snapshot, snapshot)) {
      fail(409, 'A evidência contábil mudou. Rejeite esta proposta e registre outra com os dados vigentes.', 'MAINTENANCE_PART_POSTING_DRAFT_STALE');
    }
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_maintenance_part_posting_draft SET status = $5,
    reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $7
    WHERE ${orderScope} AND id = $4 RETURNING ${columns}`,
  [...keys, draftId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, note]);
  return reviewed;
}
