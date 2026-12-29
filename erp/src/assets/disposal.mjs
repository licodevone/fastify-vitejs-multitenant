import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { postJournalDelta } from '../accounting/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { assetPostingStatusFilter, getAsset, projectDepreciation } from './index.mjs';
import { readAssetPostingDossier } from './posting-dossier.mjs';

const readers = ['asset_manager', 'asset_registrar', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const account = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const baseColumns = `id, asset_id AS "assetId", acquisition_id AS "acquisitionId", asset_tag AS "assetTag",
  to_char(disposal_date, 'YYYY-MM-DD') AS "disposalDate", to_char(disposal_date, 'YYYY-MM') AS period, currency,
  acquisition_minor::text AS "acquisitionMinor", accumulated_minor::text AS "accumulatedMinor",
  (acquisition_minor - accumulated_minor)::text AS "carryingMinor", asset_account AS "assetAccount",
  accumulated_account AS "accumulatedAccount", loss_account AS "lossAccount", lines,
  reason, created_by AS "createdBy", created_at AS "createdAt"`;
const columns = `${baseColumns}, status, reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason", posted_entry_id::text AS "postedEntryId"`;
const basisBlockers = new Set([
  'ASSET_DISPOSAL_NOT_RECORDED', 'ASSET_DISPOSAL_ACQUISITION_REQUIRED', 'ASSET_DISPOSAL_DEPRECIATION_REQUIRED',
  'ASSET_DISPOSAL_DEPRECIATION_ACCOUNTS', 'INVALID_ASSET_DISPOSAL_LOSS_ACCOUNT', 'INVALID_ASSET_DISPOSAL_ACCOUNTS',
  'ASSET_DISPOSAL_SNAPSHOT_CHANGED',
]);

function scope(actor, role) {
  if (!(role ? actor?.role === role : readers.includes(actor?.role)) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à contabilização da baixa.', 'ASSET_DISPOSAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function explanation(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400 || value.includes('\0')) {
    fail(400, 'Informe a justificativa com até 400 caracteres.', 'INVALID_ASSET_DISPOSAL_REASON');
  }
  return value.trim();
}

async function lockAsset(client, actor, id, parameters) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400, 'Informe um ativo válido.', 'INVALID_ASSET_IDENTIFIER');
  const { rowCount } = await client.query(`SELECT id FROM erp_fixed_asset WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    [...parameters, id]);
  if (!rowCount) fail(404, 'Ativo não encontrado nesta filial.', 'ASSET_NOT_FOUND');
  return getAsset(client, actor, id);
}

const isMatchingAcquisition = (asset, acquisition) => acquisition?.status === 'APPROVED'
  && acquisition.amount === String(asset.acquisitionAmountMinor) && acquisition.currency === asset.currency;

async function readDisposalAcquisition(db, keys) {
  const { rows: [acquisition] } = await db.query(`SELECT id, status, amount_minor::text AS amount,
    debit_account AS account, currency, posted_entry_id::text AS "postedEntryId"
    FROM erp_asset_acquisition WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND status <> 'REJECTED'`, keys);
  return acquisition ?? null;
}

async function readDisposalDepreciation(db, keys, asset) {
  const { rows: depreciation } = await db.query(`SELECT id, to_char(period, 'YYYY-MM') AS period, status,
    amount_minor::text AS amount, credit_account AS account, currency, posted_entry_id::text AS "postedEntryId"
    FROM erp_asset_depreciation WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND status <> 'REJECTED'
    ORDER BY period`, keys);
  const schedule = projectDepreciation(asset).periods.filter(row => row.depreciationMinor > 0);
  const byPeriod = new Map(depreciation.map(row => [row.period, row]));
  const periods = schedule.map(({ period, depreciationMinor }) => {
    const posting = byPeriod.get(period) ?? null;
    byPeriod.delete(period);
    const expectedMinor = String(depreciationMinor);
    const status = !posting ? 'MISSING' : posting.currency !== asset.currency || posting.amount !== expectedMinor
      ? 'MISMATCH' : posting.status === 'PENDING' ? 'PENDING' : 'MATCHED';
    return { period, expectedMinor, status, posting };
  });
  for (const posting of byPeriod.values()) {
    if (posting.status === 'APPROVED') periods.push({ period: posting.period, expectedMinor: null, status: 'UNEXPECTED', posting });
  }
  return periods.sort((left, right) => left.period.localeCompare(right.period));
}

function assessDisposalDepreciation(periods, acquisition) {
  const complete = periods.every(row => row.status === 'MATCHED');
  const accounts = [...new Set(periods.filter(row => row.posting?.status === 'APPROVED').map(row => row.posting.account))];
  const contraAccount = accounts.length === 1 ? accounts[0] : null;
  const consistentAccounts = accounts.length <= 1 && (contraAccount === null || contraAccount !== acquisition?.account);
  const accumulated = complete ? periods.reduce((sum, row) => sum + BigInt(row.posting.amount), 0n) : null;
  return { complete, accounts, contraAccount, consistentAccounts, accumulated };
}

async function carryingBasis(client, parameters, asset) {
  if (asset.status !== 'DISPOSED') fail(409, 'Registre a baixa operacional do ativo antes de contabilizar.', 'ASSET_DISPOSAL_NOT_RECORDED');
  const keys = [...parameters, asset.id];
  const acquisition = await readDisposalAcquisition(client, keys);
  if (!isMatchingAcquisition(asset, acquisition)) fail(409, 'Contabilize a aquisição do ativo antes da baixa.', 'ASSET_DISPOSAL_ACQUISITION_REQUIRED');
  const periods = await readDisposalDepreciation(client, keys, asset);
  const { complete, contraAccount, consistentAccounts, accumulated } = assessDisposalDepreciation(periods, acquisition);
  if (!complete) fail(409, 'Conclua a contabilização das competências de depreciação anteriores à baixa.', 'ASSET_DISPOSAL_DEPRECIATION_REQUIRED');
  if (!consistentAccounts) fail(422, 'A baixa exige uma conta de depreciação acumulada distinta do ativo.', 'ASSET_DISPOSAL_DEPRECIATION_ACCOUNTS');
  const carrying = BigInt(acquisition.amount) - accumulated;
  return { acquisition, contraAccount, accumulated, carrying };
}

async function disposalPeriodStatus(db, companyId, period) {
  if (!period) return 'NOT_APPLICABLE';
  const { rows: [calendar] } = await db.query(`SELECT coalesce(period.status, 'NOT_REGISTERED') AS status
    FROM erp_accounting_policy policy LEFT JOIN erp_accounting_period period ON period.company_id = policy.company_id AND period.period = $2
    WHERE policy.company_id = $1`, [companyId, `${period}-01`]);
  return calendar?.status ?? 'POLICY_MISSING';
}

export async function previewAssetDisposal(db, actor, assetId) {
  const parameters = scope(actor);
  const asset = await getAsset(db, actor, assetId);
  const keys = [...parameters, asset.id];
  const period = asset.disposalDate?.slice(0, 7) ?? null;
  const acquisition = await readDisposalAcquisition(db, keys);
  const acquisitionStatus = !acquisition ? 'MISSING' : acquisition.status === 'PENDING' ? 'PENDING'
    : isMatchingAcquisition(asset, acquisition) ? 'MATCHED' : 'MISMATCH';
  const periods = period ? await readDisposalDepreciation(db, keys, asset) : [];
  const { complete, accounts, consistentAccounts, accumulated } = assessDisposalDepreciation(periods, acquisition);
  const { rows: [posting] } = await db.query(`SELECT id, status, posted_entry_id::text AS "postedEntryId"
    FROM erp_asset_disposal WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND status <> 'REJECTED'`, keys);
  const periodStatus = await disposalPeriodStatus(db, asset.companyId, period);
  const blockers = [];
  if (!period) blockers.push('ASSET_DISPOSAL_NOT_RECORDED');
  if (acquisitionStatus !== 'MATCHED') blockers.push('ASSET_DISPOSAL_ACQUISITION_REQUIRED');
  if (period && !complete) blockers.push('ASSET_DISPOSAL_DEPRECIATION_REQUIRED');
  if (period && !consistentAccounts) blockers.push('ASSET_DISPOSAL_DEPRECIATION_ACCOUNTS');
  if (posting?.status !== 'APPROVED') {
    if (periodStatus === 'CLOSED') blockers.push('ACCOUNTING_PERIOD_CLOSED');
    if (periodStatus === 'POLICY_MISSING') blockers.push('ACCOUNTING_POLICY_MISSING');
  }
  const carrying = period && acquisitionStatus === 'MATCHED' && complete && consistentAccounts
    ? String(BigInt(acquisition.amount) - accumulated) : null;
  const status = posting?.status === 'APPROVED' ? 'POSTED' : blockers.length ? 'BLOCKED'
    : posting?.status === 'PENDING' ? 'PENDING_REVIEW' : 'BASIS_READY';
  return { schemaVersion: 1, status, blockers, asset: { id: asset.id, tag: asset.assetTag, currency: asset.currency,
    disposalDate: asset.disposalDate }, period: { value: period, status: periodStatus },
  acquisition: { status: acquisitionStatus, posting: acquisition },
  depreciation: { accounts, accumulatedMinor: period && complete ? String(accumulated) : null, periods },
  carryingMinor: carrying, lossAccountRequired: carrying === null ? null : BigInt(carrying) > 0n, posting: posting ?? null };
}

async function disposalBasis(client, parameters, asset, lossAccount, { lockAccounts = true } = {}) {
  const { acquisition, contraAccount, accumulated, carrying } = await carryingBasis(client, parameters, asset);
  if (carrying > 0n && (typeof lossAccount !== 'string' || !account.test(lossAccount))) {
    fail(400, 'Informe a conta de despesa da perda na baixa.', 'INVALID_ASSET_DISPOSAL_LOSS_ACCOUNT');
  }
  if (carrying === 0n && lossAccount != null && lossAccount !== '') {
    fail(400, 'O ativo integralmente depreciado dispensa conta de perda.', 'INVALID_ASSET_DISPOSAL_LOSS_ACCOUNT');
  }
  const loss = carrying === 0n ? null : lossAccount;
  const { rows: accounts } = await client.query(`SELECT code, type FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable ORDER BY code${lockAccounts ? ' FOR SHARE' : ''}`,
  [asset.companyId, [acquisition.account, contraAccount, loss].filter(Boolean)]);
  const type = new Map(accounts.map(row => [row.code, row.type]));
  if (type.get(acquisition.account) !== 'ASSET' || (contraAccount && type.get(contraAccount) !== 'ASSET') || (loss && type.get(loss) !== 'EXPENSE')) {
    fail(422, 'Use contas analíticas ativas de ativo e de despesa.', 'INVALID_ASSET_DISPOSAL_ACCOUNTS');
  }
  const lines = [];
  if (contraAccount) lines.push({ account: contraAccount, debitMinor: Number(accumulated), creditMinor: 0 });
  if (loss) lines.push({ account: loss, debitMinor: Number(carrying), creditMinor: 0 });
  lines.push({ account: acquisition.account, debitMinor: 0, creditMinor: Number(acquisition.amount) });
  return { acquisitionId: acquisition.id, acquisitionMinor: acquisition.amount, accumulatedMinor: String(accumulated),
    assetAccount: acquisition.account, accumulatedAccount: contraAccount, lossAccount: loss, lines };
}

function reviewBlocker(actor, posting) {
  if (actor.role !== 'accounting_manager') return {
    statusCode: 403, code: 'ASSET_DISPOSAL_ACCESS_DENIED', message: 'Perfil sem acesso à revisão contábil da baixa.',
  };
  if (posting.createdBy === actor.id) return {
    statusCode: 403, code: 'ASSET_DISPOSAL_SEGREGATION', message: 'A contabilização exige revisão independente.',
  };
  if (posting.status !== 'PENDING') return {
    statusCode: 409, code: 'ASSET_DISPOSAL_ALREADY_REVIEWED', message: 'A baixa já recebeu uma decisão.',
  };
  return null;
}

async function validateApprovalBasis(db, parameters, asset, posting, options) {
  const basis = await disposalBasis(db, parameters, asset, posting.lossAccount, options);
  if (basis.acquisitionId !== posting.acquisitionId || !isDeepStrictEqual(basis.lines, posting.lines)
    || asset.disposalDate !== posting.disposalDate || asset.currency !== posting.currency || asset.assetTag !== posting.assetTag) {
    fail(409, 'A base contábil diverge da solicitação. Rejeite e registre nova baixa.', 'ASSET_DISPOSAL_SNAPSHOT_CHANGED');
  }
}

async function approvalBlocker(db, parameters, asset, posting) {
  try {
    await validateApprovalBasis(db, parameters, asset, posting, { lockAccounts: false });
  } catch (error) {
    if (!basisBlockers.has(error.code)) throw error;
    return { code: error.code, message: error.message };
  }
  const periodStatus = await disposalPeriodStatus(db, asset.companyId, posting.period);
  if (periodStatus === 'CLOSED') return {
    code: 'ACCOUNTING_PERIOD_CLOSED', message: `O período contábil ${posting.period} está fechado.`,
  };
  if (periodStatus === 'POLICY_MISSING') return {
    code: 'ACCOUNTING_POLICY_MISSING', message: 'Configure o calendário contábil da empresa.',
  };
  return null;
}

export async function listAssetDisposal(db, actor, assetId, { status, asOf, reviewActions } = {}) {
  const parameters = scope(actor);
  const statusFilter = assetPostingStatusFilter(status);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da baixa no formato AAAA-MM-DD.', 'INVALID_ASSET_DISPOSAL_CUTOFF');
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
    FROM erp_asset_disposal CROSS JOIN cutoff
    CROSS JOIN LATERAL (SELECT ends_at IS NULL OR reviewed_at < ends_at AS review_visible) review
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3
      AND (ends_at IS NULL OR created_at < ends_at)
  )
  SELECT * FROM visible WHERE ($4::text IS NULL OR status = $4)
  ORDER BY "createdAt" DESC, id DESC LIMIT 101`, [...parameters, assetId, statusFilter, asOf ?? null]);
  const postings = rows.slice(0, 100);
  if (reviewActions === '1') {
    for (const posting of postings) {
      const blocked = asOf === undefined ? reviewBlocker(actor, posting) : {
        code: 'ASSET_DISPOSAL_HISTORICAL_VIEW', message: 'A revisão está disponível na consulta atual.',
      };
      const rejection = blocked && { code: blocked.code, message: blocked.message };
      const approval = rejection ?? await approvalBlocker(db, parameters, asset, posting);
      posting.reviewActions = { approve: { allowed: !approval, blocker: approval }, reject: { allowed: !rejection, blocker: rejection } };
    }
  }
  return { postings, truncated: rows.length > 100, ...(asOf === undefined ? {} : { asOf }) };
}

export async function exportAssetDisposal(db, actor, assetId, { status, asOf } = {}) {
  const report = await listAssetDisposal(db, actor, assetId, { status, asOf });
  const filters = { ...(status === undefined ? {} : { status }), ...(asOf === undefined ? {} : { asOf }) };
  return { schemaVersion: 1, assetId: assetId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function exportAssetDisposalPosting(db, actor, assetId, id, selection) {
  return readAssetPostingDossier(db, scope(actor), assetId, id, {
    table: 'erp_asset_disposal', columns, module: 'asset_disposal', kind: 'DISPOSAL', label: 'baixa',
  }, selection);
}

export async function previewAssetSaleDisposal(db, actor, assetId, { saleId, invoiceId, shipmentId, sku } = {}) {
  const parameters = scope(actor);
  if (actor.role === 'asset_registrar') fail(403, 'Perfil sem acesso à conferência da alienação.', 'ASSET_DISPOSAL_ACCESS_DENIED');
  const fields = [invoiceId, shipmentId, sku];
  if (typeof saleId !== 'string' || saleId.length !== 36 || !uuid.test(saleId)
    || fields.some(value => typeof value !== 'string' || !value.trim() || value.trim().length > 120 || value.includes('\0'))) {
    fail(400, 'Informe o UUID da venda, a fatura, a expedição e o SKU.', 'INVALID_ASSET_DISPOSAL_SALE_INPUT');
  }
  const asset = await getAsset(db, actor, assetId);
  const [invoiceKey, shipmentKey, skuKey] = fields.map(value => value.trim());
  const { rows: [sale] } = await db.query(`SELECT snapshot FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [...parameters, saleId]);
  const invoice = sale?.snapshot.invoices?.find(row => row.id === invoiceKey);
  const matchesItem = item => item.shipmentId === shipmentKey && item.sku === skuKey;
  const item = invoice?.items?.find(matchesItem);
  if (!item) fail(404, 'Item da fatura de venda não encontrado nesta filial.', 'ASSET_DISPOSAL_SALE_ITEM_NOT_FOUND');

  const journal = sale.snapshot.journal?.find(entry => entry.kind === 'INVOICE' && entry.reference === invoiceKey);
  const { rows: [evidence] } = await db.query(`SELECT
      (SELECT jsonb_build_object('id', entry.id::text, 'period', to_char(entry.period, 'YYYY-MM'),
          'currency', entry.currency, 'lineCount', count(line.entry_id)::int,
          'debitMinor', coalesce(sum(line.debit_minor), 0)::text, 'creditMinor', coalesce(sum(line.credit_minor), 0)::text)
       FROM erp_ledger_entry entry LEFT JOIN erp_ledger_line line ON line.entry_id = entry.id
       WHERE (entry.company_id, entry.branch_id, entry.document_id) = ($1, $2, $3)
         AND entry.module = 'sales' AND entry.source_type = 'INVOICE' AND entry.source_reference = $4 AND entry.source_entry_id = $5
         AND NOT EXISTS (SELECT 1 FROM erp_ledger_entry reversal
           WHERE (reversal.company_id, reversal.branch_id, reversal.document_id, reversal.module, reversal.reversal_of) =
             (entry.company_id, entry.branch_id, entry.document_id, entry.module, entry.source_entry_id))
       GROUP BY entry.id) AS ledger,
      EXISTS (SELECT 1 FROM erp_asset_disposal posting
        WHERE (posting.company_id, posting.branch_id, posting.asset_id) = ($1, $2, $6)
          AND posting.status IN ('PENDING', 'APPROVED')) AS "disposalInProgress"`,
  [...parameters, saleId, invoiceKey, journal?.id ?? null, asset.id]);
  const returned = (sale.snapshot.returns ?? []).filter(record => record.invoiceId === invoiceKey)
    .flatMap(record => record.items ?? []).filter(matchesItem).reduce((sum, row) => sum + BigInt(row.quantity), 0n);
  const { ledger } = evidence;
  const ledgerMatches = ledger?.currency === sale.snapshot.currency && ledger.lineCount === 2
    && ledger.debitMinor === String(invoice.totalMinor) && ledger.creditMinor === String(invoice.totalMinor);
  const blockers = ['DISPOSAL_REVENUE_NOT_LINKED'];
  let carryingMinor = null;
  try {
    const { carrying } = await carryingBasis(db, parameters, asset);
    carryingMinor = String(carrying);
  } catch (error) {
    if (!['ASSET_DISPOSAL_NOT_RECORDED', 'ASSET_DISPOSAL_ACQUISITION_REQUIRED', 'ASSET_DISPOSAL_DEPRECIATION_REQUIRED',
      'ASSET_DISPOSAL_DEPRECIATION_ACCOUNTS'].includes(error.code)) throw error;
    blockers.push(error.code);
  }
  if (evidence.disposalInProgress) blockers.push('ASSET_DISPOSAL_EXISTS');
  if (sale.snapshot.currency !== asset.currency) blockers.push('CURRENCY_MISMATCH');
  if (item.quantity !== 1) blockers.push('MULTIPLE_UNITS');
  if (returned > 0n) blockers.push('ITEM_RETURNED');
  if (!ledgerMatches) blockers.push('INVOICE_LEDGER_UNAVAILABLE');
  if (ledger && asset.disposalDate && ledger.period !== asset.disposalDate.slice(0, 7)) blockers.push('PERIOD_MISMATCH');
  const resultMinor = blockers.length === 1 ? String(BigInt(item.totalMinor) - BigInt(carryingMinor)) : null;
  return { schemaVersion: 1, status: 'BLOCKED', asset: { id: asset.id, tag: asset.assetTag, currency: asset.currency,
    disposalDate: asset.disposalDate, carryingMinor }, source: { saleId: saleId.toLowerCase(), invoiceId: invoiceKey,
    shipmentId: shipmentKey, sku: skuKey, currency: sale.snapshot.currency, quantity: String(item.quantity),
    amountMinor: String(item.totalMinor), returnedQuantity: String(returned), ledger }, resultMinor, blockers };
}

export async function createAssetDisposal(client, actor, assetId, input = {}) {
  const parameters = scope(actor, 'asset_manager');
  if (Object.keys(input).some(key => !['lossAccount', 'reason'].includes(key))) {
    fail(400, 'Informe apenas a conta de perda e o motivo da baixa sem receita.', 'INVALID_ASSET_DISPOSAL_INPUT');
  }
  const { lossAccount, reason } = input;
  const justification = explanation(reason);
  const asset = await lockAsset(client, actor, assetId, parameters);
  const basis = await disposalBasis(client, parameters, asset, lossAccount);
  const { rows: [posting] } = await client.query(`INSERT INTO erp_asset_disposal
    (id, asset_id, acquisition_id, company_id, branch_id, asset_tag, disposal_date, currency, acquisition_minor,
     accumulated_minor, asset_account, accumulated_account, loss_account, lines, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [randomUUID(), assetId, basis.acquisitionId, ...parameters, asset.assetTag, asset.disposalDate, asset.currency,
    basis.acquisitionMinor, basis.accumulatedMinor, basis.assetAccount, basis.accumulatedAccount, basis.lossAccount,
    JSON.stringify(basis.lines), justification, actor.id]);
  if (!posting) fail(409, 'Já existe baixa em revisão ou contabilizada para este ativo.', 'ASSET_DISPOSAL_DUPLICATE');
  return posting;
}

export async function reviewAssetDisposal(client, actor, assetId, id, { decision, reason } = {}) {
  const parameters = scope(actor, 'accounting_manager');
  if (typeof id !== 'string' || !uuid.test(id) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe a baixa e a decisão de revisão.', 'INVALID_ASSET_DISPOSAL_REVIEW');
  }
  const justification = explanation(reason);
  const asset = await lockAsset(client, actor, assetId, parameters);
  const keys = [...parameters, assetId, id];
  const where = 'company_id = $1 AND branch_id = $2 AND asset_id = $3 AND id = $4';
  const { rows: [posting] } = await client.query(`SELECT ${columns} FROM erp_asset_disposal WHERE ${where} FOR UPDATE`, keys);
  if (!posting) fail(404, 'Baixa contábil não encontrada para este ativo.', 'ASSET_DISPOSAL_NOT_FOUND');
  const blocked = reviewBlocker(actor, posting);
  if (blocked) fail(blocked.statusCode, blocked.message, blocked.code);

  let effectiveAt = null;
  let postedEntryId = null;
  if (decision === 'approve') {
    await validateApprovalBasis(client, parameters, asset, posting);
    const { rows: [policy] } = await client.query(`SELECT $2::date::timestamp AT TIME ZONE time_zone AS effective
      FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE`, [actor.companyId, posting.disposalDate]);
    if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
    effectiveAt = policy.effective.toISOString();
    await postJournalDelta(client, actor, { module: 'asset_disposal', documentId: id, entries: [{ id, sourceType: 'asset_disposal',
      sourceId: posting.assetTag, occurredAt: effectiveAt, currency: posting.currency, lines: posting.lines }] });
    const { rows: [ledger] } = await client.query(`SELECT id FROM erp_ledger_entry WHERE company_id = $1 AND branch_id = $2
      AND module = 'asset_disposal' AND document_id = $3 AND source_entry_id = $3::text`, [...parameters, id]);
    postedEntryId = ledger.id;
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_asset_disposal SET status = $5, reviewed_by = $6,
    reviewed_at = clock_timestamp(), review_reason = $7, effective_at = $8, posted_entry_id = $9 WHERE ${where} RETURNING ${columns}`,
  [...keys, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification, effectiveAt, postedEntryId]);
  return reviewed;
}
