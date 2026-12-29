import { randomUUID } from 'node:crypto';
import { postJournalDelta } from '../accounting/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { isPostedInvoice } from '../procurement/index.mjs';
import { assetPostingStatusFilter, getAsset } from './index.mjs';
import { readAssetPostingDossier } from './posting-dossier.mjs';

const readers = ['asset_manager', 'asset_registrar', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const account = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const baseColumns = `id, asset_id AS "assetId", asset_tag AS "assetTag", to_char(acquisition_date, 'YYYY-MM-DD') AS "acquisitionDate",
  to_char(acquisition_date, 'YYYY-MM') AS period, source_type AS "sourceType", source_reference AS "sourceReference",
  currency, amount_minor::text AS "amountMinor", debit_account AS "debitAccount", credit_account AS "creditAccount",
  reason, created_by AS "createdBy", created_at AS "createdAt"`;
const columns = `${baseColumns}, status, reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason", posted_entry_id::text AS "postedEntryId"`;

function scope(actor, role) {
  if (!(role ? actor?.role === role : readers.includes(actor?.role)) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à contabilização da aquisição.', 'ASSET_ACQUISITION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_ASSET_ACQUISITION_INPUT');
  }
  return value.trim();
}

async function lockAsset(client, actor, id, params) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400, 'Informe um ativo válido.', 'INVALID_ASSET_IDENTIFIER');
  const { rowCount } = await client.query(`SELECT id FROM erp_fixed_asset WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...params, id]);
  if (!rowCount) fail(404, 'Ativo não encontrado nesta filial.', 'ASSET_NOT_FOUND');
  return getAsset(client, actor, id);
}

function checkAsset(asset) {
  if (asset.status !== 'ACTIVE') fail(409, 'A contabilização exige um ativo em uso.', 'ASSET_ACQUISITION_NOT_ACTIVE');
}

async function checkAccounts(client, companyId, debitAccount, creditAccount, lock = true) {
  const { rows } = await client.query(`SELECT code, type FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable ORDER BY code${lock ? ' FOR SHARE' : ''}`, [companyId, [debitAccount, creditAccount]]);
  if (!rows.some(row => row.code === debitAccount && row.type === 'ASSET') || !rows.some(row => row.code === creditAccount && row.type === 'EQUITY')) {
    fail(422, 'Use conta analítica ativa de ativo no débito e de patrimônio líquido no crédito.', 'INVALID_ASSET_ACQUISITION_ACCOUNTS');
  }
}

function reviewBlocker(actor, posting) {
  if (actor.role !== 'accounting_manager') return {
    status: 403, code: 'ASSET_ACQUISITION_ACCESS_DENIED', message: 'Perfil sem acesso à contabilização da aquisição.',
  };
  if (posting.createdBy === actor.id) return {
    status: 403, code: 'ASSET_ACQUISITION_SEGREGATION', message: 'A contabilização exige revisão independente.',
  };
  if (posting.status !== 'PENDING') return {
    status: 409, code: 'ASSET_ACQUISITION_ALREADY_REVIEWED', message: 'A aquisição já recebeu uma decisão.',
  };
  return null;
}

async function checkApprovalBasis(db, companyId, asset, posting, lock) {
  checkAsset(asset);
  if (String(asset.acquisitionAmountMinor) !== posting.amountMinor || asset.currency !== posting.currency || asset.acquisitionDate !== posting.acquisitionDate) {
    fail(409, 'O cadastro do ativo diverge da aquisição solicitada. Rejeite e registre nova solicitação.', 'ASSET_ACQUISITION_SNAPSHOT_CHANGED');
  }
  await checkAccounts(db, companyId, posting.debitAccount, posting.creditAccount, lock);
}

async function approvalBlocker(db, companyId, asset, posting) {
  try {
    await checkApprovalBasis(db, companyId, asset, posting, false);
  } catch (error) {
    if (!['ASSET_ACQUISITION_NOT_ACTIVE', 'ASSET_ACQUISITION_SNAPSHOT_CHANGED', 'INVALID_ASSET_ACQUISITION_ACCOUNTS'].includes(error.code)) throw error;
    return { code: error.code, message: error.message };
  }
  const { rows: [calendar] } = await db.query(`SELECT period.status
    FROM erp_accounting_policy policy LEFT JOIN erp_accounting_period period
      ON period.company_id = policy.company_id AND period.period = $2
    WHERE policy.company_id = $1`, [companyId, `${posting.period}-01`]);
  if (!calendar) return { code: 'ACCOUNTING_POLICY_MISSING', message: 'Configure o calendário contábil da empresa.' };
  if (calendar.status === 'CLOSED') return { code: 'ACCOUNTING_PERIOD_CLOSED', message: `O período contábil ${posting.period} está fechado.` };
  return null;
}

export async function listAssetAcquisition(db, actor, assetId, { status, asOf, reviewActions } = {}) {
  const params = scope(actor);
  const statusFilter = assetPostingStatusFilter(status);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da aquisição no formato AAAA-MM-DD.', 'INVALID_ASSET_ACQUISITION_CUTOFF');
  }
  if (reviewActions !== undefined && reviewActions !== '1') {
    fail(400, 'Use reviewActions=1 para consultar as opções de revisão.', 'INVALID_ASSET_ACQUISITION_REVIEW_ACTIONS');
  }
  const asset = await getAsset(db, actor, assetId);
  const { rows } = await db.query(`WITH cutoff AS (
    SELECT (($5::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
  ), visible AS (
    SELECT ${baseColumns}, CASE WHEN review_visible THEN status ELSE 'PENDING' END AS status,
      CASE WHEN review_visible THEN reviewed_by END AS "reviewedBy",
      CASE WHEN review_visible THEN reviewed_at END AS "reviewedAt",
      CASE WHEN review_visible THEN review_reason END AS "reviewReason",
      CASE WHEN review_visible THEN posted_entry_id::text END AS "postedEntryId"
    FROM erp_asset_acquisition CROSS JOIN cutoff
    CROSS JOIN LATERAL (SELECT ends_at IS NULL OR reviewed_at < ends_at AS review_visible) review
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND (ends_at IS NULL OR created_at < ends_at)
  )
  SELECT * FROM visible WHERE ($4::text IS NULL OR status = $4)
  ORDER BY "createdAt" DESC, id DESC LIMIT 101`, [...params, assetId, statusFilter, asOf ?? null]);
  const postings = rows.slice(0, 100);
  if (reviewActions === '1') {
    for (const posting of postings) {
      const blocked = asOf === undefined ? reviewBlocker(actor, posting) : {
        code: 'ASSET_ACQUISITION_HISTORICAL_VIEW', message: 'A revisão está disponível na consulta atual.',
      };
      const rejection = blocked && { code: blocked.code, message: blocked.message };
      const approval = rejection ?? await approvalBlocker(db, actor.companyId, asset, posting);
      posting.reviewActions = { approve: { allowed: !approval, blocker: approval }, reject: { allowed: !rejection, blocker: rejection } };
    }
  }
  return { postings, truncated: rows.length > 100, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportAssetAcquisition(db, actor, assetId, { status, asOf } = {}) {
  const report = await listAssetAcquisition(db, actor, assetId, { status, asOf });
  const filters = { ...(status === undefined ? {} : { status }), ...(asOf === undefined ? {} : { asOf }) };
  return { schemaVersion: 1, assetId: assetId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function exportAssetAcquisitionPosting(db, actor, assetId, id, selection) {
  return readAssetPostingDossier(db, scope(actor), assetId, id, {
    table: 'erp_asset_acquisition', columns, module: 'asset_acquisition', kind: 'ACQUISITION', label: 'aquisição',
  }, selection);
}

export async function previewAssetPurchaseAcquisition(db, actor, assetId, { purchaseId, invoiceId, sku } = {}) {
  if (!['asset_manager', 'accounting_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à conferência de compra patrimonial.', 'ASSET_ACQUISITION_ACCESS_DENIED');
  }
  const params = scope(actor);
  if (typeof purchaseId !== 'string' || purchaseId.length !== 36 || !uuid.test(purchaseId)) {
    fail(400, 'Informe o UUID do pedido de compra.', 'INVALID_ASSET_PURCHASE_IDENTIFIER');
  }
  const invoice = requiredText(invoiceId, 'o identificador da nota de compra', 120);
  const itemSku = requiredText(sku, 'o SKU do item da nota', 120);
  const asset = await getAsset(db, actor, assetId);
  const { rows: [evidence] } = await db.query(`SELECT purchase.id AS "purchaseId",
      purchase.snapshot->>'revision' AS "purchaseRevision", purchase.snapshot->>'currency' AS currency,
      invoice.value->>'id' AS "invoiceId", invoice.value->>'status' AS "invoiceStatus",
      invoice.value->>'postedAt' AS "invoicePostedAt", item.value->>'sku' AS sku,
      item.value->>'quantity' AS quantity, item.value->>'totalMinor' AS "amountMinor",
      entry.id::text AS "ledgerEntryId", to_char(entry.period, 'YYYY-MM') AS "ledgerPeriod",
      EXISTS (SELECT 1 FROM erp_ledger_entry reversal
        WHERE (reversal.company_id, reversal.branch_id, reversal.module, reversal.document_id, reversal.reversal_of) =
          (entry.company_id, entry.branch_id, entry.module, entry.document_id, entry.source_entry_id)) AS "ledgerReversed",
      EXISTS (SELECT 1 FROM erp_asset_acquisition posting
        WHERE (posting.company_id, posting.branch_id, posting.asset_id) = ($1, $2, $6)
          AND posting.status IN ('PENDING', 'APPROVED')) AS "acquisitionInProgress"
    FROM erp_purchase purchase
      JOIN LATERAL jsonb_array_elements(purchase.snapshot->'invoices') invoice(value) ON invoice.value->>'id' = $4
      JOIN LATERAL jsonb_array_elements(invoice.value->'items') item(value) ON item.value->>'sku' = $5
      LEFT JOIN erp_ledger_entry entry ON (entry.company_id, entry.branch_id, entry.document_id) =
        (purchase.company_id, purchase.branch_id, purchase.id) AND entry.module = 'purchase'
        AND entry.source_type = 'invoice' AND entry.source_reference = $4 AND entry.source_entry_id = invoice.value->>'journalId'
    WHERE (purchase.company_id, purchase.branch_id, purchase.id) = ($1, $2, $3)`,
  [...params, purchaseId, invoice, itemSku, asset.id]);
  if (!evidence) fail(404, 'Item da nota de compra não encontrado nesta filial.', 'ASSET_PURCHASE_ITEM_NOT_FOUND');
  const { acquisitionInProgress, ...source } = evidence;
  const blockers = ['PURCHASE_INVENTORY_RECLASSIFICATION_REQUIRED'];
  if (asset.status !== 'ACTIVE') blockers.push('ASSET_NOT_ACTIVE');
  if (acquisitionInProgress) blockers.push('ASSET_ACQUISITION_EXISTS');
  if (!isPostedInvoice({ status: source.invoiceStatus })) blockers.push('INVOICE_NOT_POSTED');
  if (!source.ledgerEntryId || source.ledgerReversed) blockers.push('INVOICE_LEDGER_UNAVAILABLE');
  if (source.currency !== asset.currency) blockers.push('CURRENCY_MISMATCH');
  if (source.amountMinor !== String(asset.acquisitionAmountMinor)) blockers.push('AMOUNT_MISMATCH');
  if (source.quantity !== '1') blockers.push('MULTIPLE_UNITS');
  return { schemaVersion: 1, status: 'BLOCKED', asset: { id: asset.id, tag: asset.assetTag, status: asset.status,
    currency: asset.currency, amountMinor: String(asset.acquisitionAmountMinor), acquisitionDate: asset.acquisitionDate },
    source, blockers };
}

export async function createAssetAcquisition(client, actor, assetId, { sourceType, sourceReference, debitAccount, creditAccount, reason } = {}) {
  const params = scope(actor, 'asset_manager');
  if (sourceType !== 'CAPITAL_CONTRIBUTION' || typeof debitAccount !== 'string' || !account.test(debitAccount)
    || typeof creditAccount !== 'string' || !account.test(creditAccount) || debitAccount === creditAccount) {
    fail(400, 'Informe um aporte de capital em bens e contas contábeis válidas.', 'INVALID_ASSET_ACQUISITION_INPUT');
  }
  const reference = requiredText(sourceReference, 'a referência do documento de aporte', 120);
  const justification = requiredText(reason, 'a justificativa', 400);
  const asset = await lockAsset(client, actor, assetId, params);
  checkAsset(asset);
  await checkAccounts(client, actor.companyId, debitAccount, creditAccount);
  const { rows: [posting] } = await client.query(`INSERT INTO erp_asset_acquisition
    (id, asset_id, company_id, branch_id, asset_tag, acquisition_date, source_type, source_reference, currency, amount_minor,
     debit_account, credit_account, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [randomUUID(), assetId, ...params, asset.assetTag, asset.acquisitionDate, sourceType, reference, asset.currency,
    asset.acquisitionAmountMinor, debitAccount, creditAccount, justification, actor.id]);
  if (!posting) fail(409, 'O ativo ou documento já está vinculado a uma aquisição em revisão ou contabilizada.', 'ASSET_ACQUISITION_DUPLICATE');
  return posting;
}

export async function reviewAssetAcquisition(client, actor, assetId, id, { decision, reason } = {}) {
  const params = scope(actor, 'accounting_manager');
  if (typeof id !== 'string' || !uuid.test(id) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe a aquisição e a decisão de revisão.', 'INVALID_ASSET_ACQUISITION_REVIEW');
  }
  const justification = requiredText(reason, 'a justificativa', 400);
  const asset = await lockAsset(client, actor, assetId, params);
  const keys = [...params, assetId, id];
  const where = 'company_id = $1 AND branch_id = $2 AND asset_id = $3 AND id = $4';
  const { rows: [posting] } = await client.query(`SELECT ${columns} FROM erp_asset_acquisition WHERE ${where} FOR UPDATE`, keys);
  if (!posting) fail(404, 'Aquisição não encontrada para este ativo.', 'ASSET_ACQUISITION_NOT_FOUND');
  const blocked = reviewBlocker(actor, posting);
  if (blocked) fail(blocked.status, blocked.message, blocked.code);
  let effectiveAt = null;
  let postedEntryId = null;
  if (decision === 'approve') {
    await checkApprovalBasis(client, actor.companyId, asset, posting, true);
    const { rows: [policy] } = await client.query(`SELECT $2::date::timestamp AT TIME ZONE time_zone AS effective
      FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE`, [actor.companyId, posting.acquisitionDate]);
    if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
    effectiveAt = policy.effective.toISOString();
    const amount = asset.acquisitionAmountMinor;
    await postJournalDelta(client, actor, { module: 'asset_acquisition', documentId: id, entries: [{ id, sourceType: 'capital_contribution',
      sourceId: posting.sourceReference, occurredAt: effectiveAt, currency: posting.currency, lines: [
        { account: posting.debitAccount, debitMinor: amount, creditMinor: 0 },
        { account: posting.creditAccount, debitMinor: 0, creditMinor: amount },
      ] }] });
    const { rows: [ledger] } = await client.query(`SELECT id FROM erp_ledger_entry WHERE company_id = $1 AND branch_id = $2
      AND module = 'asset_acquisition' AND document_id = $3 AND source_entry_id = $3::text`, [...params, id]);
    postedEntryId = ledger.id;
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_asset_acquisition SET status = $5, reviewed_by = $6, reviewed_at = clock_timestamp(),
    review_reason = $7, effective_at = $8, posted_entry_id = $9 WHERE ${where} RETURNING ${columns}`,
  [...keys, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification, effectiveAt, postedEntryId]);
  return reviewed;
}
