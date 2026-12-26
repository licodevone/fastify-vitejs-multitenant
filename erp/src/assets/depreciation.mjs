import { randomUUID } from 'node:crypto';
import { postJournalDelta } from '../accounting/index.mjs';
import { fail } from '../platform/errors.mjs';
import { assetPostingStatusFilter, getAsset, projectDepreciation } from './index.mjs';

const roles = ['asset_manager', 'asset_registrar', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const month = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const account = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const columns = `id, asset_id AS "assetId", asset_tag AS "assetTag", to_char(period, 'YYYY-MM') AS period,
  currency, amount_minor::text AS "amountMinor", debit_account AS "debitAccount", credit_account AS "creditAccount",
  status, reason, created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason", posted_entry_id::text AS "postedEntryId"`;

function scope(actor, role) {
  if (!(role ? actor?.role === role : roles.includes(actor?.role)) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso ao lançamento de depreciação.', 'ASSET_DEPRECIATION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function explanation(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe justificativa de até 400 caracteres.', 'INVALID_ASSET_DEPRECIATION_REASON');
  }
  return reason.trim();
}

async function lockAsset(client, actor, id, params) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400, 'Informe um ativo válido.', 'INVALID_ASSET_IDENTIFIER');
  const { rowCount } = await client.query(`SELECT id FROM erp_fixed_asset WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...params, id]);
  if (!rowCount) fail(404, 'Ativo não encontrado nesta filial.', 'ASSET_NOT_FOUND');
  return getAsset(client, actor, id);
}

function scheduledAmount(asset, period) {
  const amount = projectDepreciation(asset).periods.find(row => row.period === period)?.depreciationMinor;
  if (!amount) fail(409, 'O ativo não possui depreciação positiva na competência informada.', 'ASSET_DEPRECIATION_NOT_SCHEDULED');
  return amount;
}

async function checkAccounts(client, companyId, debitAccount, creditAccount) {
  const { rows } = await client.query(`SELECT code, type FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable ORDER BY code FOR SHARE`, [companyId, [debitAccount, creditAccount]]);
  if (!rows.some(row => row.code === debitAccount && row.type === 'EXPENSE') || !rows.some(row => row.code === creditAccount && row.type === 'ASSET')) {
    fail(422, 'Use conta analítica ativa de despesa no débito e de ativo no crédito.', 'INVALID_ASSET_DEPRECIATION_ACCOUNTS');
  }
}

async function readAssetDepreciation(db, actor, assetId, { status, period } = {}) {
  const params = scope(actor);
  const statusFilter = assetPostingStatusFilter(status);
  if (period !== undefined && (typeof period !== 'string' || period.length !== 7 || !month.test(period))) {
    fail(400, 'Informe a competência da depreciação no formato AAAA-MM.', 'INVALID_ASSET_DEPRECIATION_PERIOD');
  }
  await getAsset(db, actor, assetId);
  const { rows } = await db.query(`SELECT ${columns} FROM erp_asset_depreciation
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND ($4::text IS NULL OR status = $4)
      AND ($5::date IS NULL OR period = $5)
    ORDER BY period DESC, created_at DESC, id DESC LIMIT 101`, [...params, assetId, statusFilter, period ? `${period}-01` : null]);
  const filters = Object.fromEntries(Object.entries({ status, period }).filter(([, value]) => value !== undefined));
  return { filters, registry: { postings: rows.slice(0, 100), truncated: rows.length > 100 } };
}

export async function listAssetDepreciation(db, actor, assetId, selection) {
  return (await readAssetDepreciation(db, actor, assetId, selection)).registry;
}

export async function exportAssetDepreciation(db, actor, assetId, selection) {
  const { filters, registry } = await readAssetDepreciation(db, actor, assetId, selection);
  return { schemaVersion: 1, assetId: assetId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...registry };
}

export async function exportAssetDepreciationPosting(db, actor, assetId, id) {
  const params = scope(actor);
  if ([assetId, id].some(value => typeof value !== 'string' || value.length !== 36 || !uuid.test(value))) {
    fail(400, 'Informe um ativo e um lançamento de depreciação válidos.', 'INVALID_ASSET_DEPRECIATION_IDENTIFIER');
  }
  const { rows: [row] } = await db.query(`SELECT ${columns}, (
      SELECT jsonb_build_object('id', entry.id::text, 'period', to_char(entry.period, 'YYYY-MM'), 'currency', entry.currency,
        'occurredAt', entry.occurred_at, 'lines', ARRAY(SELECT jsonb_build_object('account', line.account,
          'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
          FROM erp_ledger_line line WHERE line.entry_id = entry.id ORDER BY line.line_number))
      FROM erp_ledger_entry entry WHERE posting.status = 'APPROVED' AND entry.id = posting.posted_entry_id
        AND entry.company_id = posting.company_id AND entry.branch_id = posting.branch_id
        AND entry.module = 'depreciation' AND entry.document_id = posting.id AND entry.source_entry_id = posting.id::text
    ) AS "ledgerEntry" FROM erp_asset_depreciation posting
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3 AND id = $4`, [...params, assetId, id]);
  if (!row) fail(404, 'Depreciação não encontrada para este ativo.', 'ASSET_DEPRECIATION_NOT_FOUND');
  const { ledgerEntry, ...posting } = row;
  return { schemaVersion: 1, posting, ledgerEntry: ledgerEntry ? { ...ledgerEntry, occurredAt: new Date(ledgerEntry.occurredAt).toISOString() } : null };
}

export async function createAssetDepreciation(client, actor, assetId, { period, debitAccount, creditAccount, reason } = {}) {
  const params = scope(actor, 'asset_manager');
  if (typeof period !== 'string' || !month.test(period) || typeof debitAccount !== 'string' || !account.test(debitAccount)
    || typeof creditAccount !== 'string' || !account.test(creditAccount) || debitAccount === creditAccount) {
    fail(400, 'Informe competência e contas contábeis válidas.', 'INVALID_ASSET_DEPRECIATION_INPUT');
  }
  const justification = explanation(reason);
  const asset = await lockAsset(client, actor, assetId, params);
  const amount = scheduledAmount(asset, period);
  await checkAccounts(client, actor.companyId, debitAccount, creditAccount);
  const { rows: [posting] } = await client.query(`INSERT INTO erp_asset_depreciation
    (id, asset_id, company_id, branch_id, asset_tag, period, currency, amount_minor, debit_account, credit_account, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (asset_id, period) WHERE status <> 'REJECTED' DO NOTHING RETURNING ${columns}`,
  [randomUUID(), assetId, ...params, asset.assetTag, `${period}-01`, asset.currency, amount, debitAccount, creditAccount, justification, actor.id]);
  if (!posting) fail(409, 'Já existe depreciação em revisão ou lançada para o ativo e a competência.', 'ASSET_DEPRECIATION_DUPLICATE');
  return posting;
}

export async function reviewAssetDepreciation(client, actor, assetId, id, { decision, reason } = {}) {
  const params = scope(actor, 'accounting_manager');
  if (typeof id !== 'string' || !uuid.test(id) || !['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe o lançamento e a decisão de revisão.', 'INVALID_ASSET_DEPRECIATION_REVIEW');
  }
  const justification = explanation(reason);
  const asset = await lockAsset(client, actor, assetId, params);
  const keys = [...params, assetId, id];
  const where = 'company_id = $1 AND branch_id = $2 AND asset_id = $3 AND id = $4';
  const { rows: [posting] } = await client.query(`SELECT ${columns} FROM erp_asset_depreciation WHERE ${where} FOR UPDATE`, keys);
  if (!posting) fail(404, 'Depreciação não encontrada para este ativo.', 'ASSET_DEPRECIATION_NOT_FOUND');
  if (posting.createdBy === actor.id) fail(403, 'O lançamento exige revisão independente.', 'ASSET_DEPRECIATION_SEGREGATION');
  if (posting.status !== 'PENDING') fail(409, 'O lançamento já recebeu uma decisão.', 'ASSET_DEPRECIATION_ALREADY_REVIEWED');

  let effectiveAt = null;
  let postedEntryId = null;
  if (decision === 'approve') {
    const amount = scheduledAmount(asset, posting.period);
    if (String(amount) !== posting.amountMinor || asset.currency !== posting.currency) {
      fail(409, 'A projeção diverge da solicitação. Rejeite e registre nova depreciação.', 'ASSET_DEPRECIATION_SCHEDULE_CHANGED');
    }
    await checkAccounts(client, actor.companyId, posting.debitAccount, posting.creditAccount);
    const { rows: [policy] } = await client.query(`SELECT ($2::date + interval '1 month - 1 day') AT TIME ZONE time_zone AS effective
      FROM erp_accounting_policy WHERE company_id = $1 FOR SHARE`, [actor.companyId, `${posting.period}-01`]);
    if (!policy) fail(409, 'Configure o calendário contábil da empresa.', 'ACCOUNTING_POLICY_MISSING');
    effectiveAt = policy.effective.toISOString();
    await postJournalDelta(client, actor, { module: 'depreciation', documentId: id, entries: [{ id, sourceType: 'asset_depreciation',
      sourceId: posting.assetTag, occurredAt: effectiveAt, currency: posting.currency, lines: [
        { account: posting.debitAccount, debitMinor: amount, creditMinor: 0 },
        { account: posting.creditAccount, debitMinor: 0, creditMinor: amount },
      ] }] });
    const { rows: [ledger] } = await client.query(`SELECT id FROM erp_ledger_entry WHERE company_id = $1 AND branch_id = $2
      AND module = 'depreciation' AND document_id = $3 AND source_entry_id = $3::text`, [...params, id]);
    postedEntryId = ledger.id;
  }
  const { rows: [reviewed] } = await client.query(`UPDATE erp_asset_depreciation SET status = $5, reviewed_by = $6, reviewed_at = clock_timestamp(),
    review_reason = $7, effective_at = $8, posted_entry_id = $9 WHERE ${where} RETURNING ${columns}`,
  [...keys, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification, effectiveAt, postedEntryId]);
  return reviewed;
}
