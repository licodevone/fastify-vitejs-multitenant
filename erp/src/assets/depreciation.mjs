import { randomUUID } from 'node:crypto';
import { postJournalDelta } from '../accounting/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { assetPostingStatusFilter, getAsset, projectDepreciation } from './index.mjs';
import { readAssetPostingDossier } from './posting-dossier.mjs';

const roles = ['asset_manager', 'asset_registrar', 'accounting_manager'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const month = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const account = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const coverageStatuses = new Set(['MISSING', 'PENDING', 'APPROVED']);
const amountStates = new Set(['ALL', 'MATCHED', 'DIVERGENT', 'WITHOUT_POSTING']);
const assetTag = /^[A-Z0-9][A-Z0-9._-]{0,49}$/;
const baseColumns = `id, asset_id AS "assetId", asset_tag AS "assetTag", to_char(period, 'YYYY-MM') AS period,
  currency, amount_minor::text AS "amountMinor", debit_account AS "debitAccount", credit_account AS "creditAccount",
  reason, created_by AS "createdBy", created_at AS "createdAt"`;
const columns = `${baseColumns}, status, reviewed_by AS "reviewedBy",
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

async function readAssetDepreciation(db, actor, assetId, { status, period, asOf } = {}) {
  const params = scope(actor);
  const statusFilter = assetPostingStatusFilter(status);
  if (period !== undefined && (typeof period !== 'string' || period.length !== 7 || !month.test(period))) {
    fail(400, 'Informe a competência da depreciação no formato AAAA-MM.', 'INVALID_ASSET_DEPRECIATION_PERIOD');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da depreciação no formato AAAA-MM-DD.', 'INVALID_ASSET_DEPRECIATION_CUTOFF');
  }
  await getAsset(db, actor, assetId);
  const { rows } = await db.query(`WITH cutoff AS (
    SELECT (($6::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
  ), visible AS NOT MATERIALIZED (
    SELECT ${baseColumns}, period AS "periodDate", CASE WHEN review.visible THEN status ELSE 'PENDING' END AS status,
      CASE WHEN review.visible THEN reviewed_by END AS "reviewedBy",
      CASE WHEN review.visible THEN reviewed_at END AS "reviewedAt",
      CASE WHEN review.visible THEN review_reason END AS "reviewReason",
      CASE WHEN review.visible THEN posted_entry_id::text END AS "postedEntryId"
    FROM erp_asset_depreciation CROSS JOIN cutoff
    CROSS JOIN LATERAL (SELECT ends_at IS NULL OR reviewed_at < ends_at AS visible) review
    WHERE company_id = $1 AND branch_id = $2 AND asset_id = $3
      AND ($5::date IS NULL OR period = $5) AND (ends_at IS NULL OR created_at < ends_at)
  )
  SELECT * FROM visible WHERE ($4::text IS NULL OR status = $4)
  ORDER BY "periodDate" DESC, "createdAt" DESC, id DESC LIMIT 101`,
  [...params, assetId, statusFilter, period ? `${period}-01` : null, asOf ?? null]);
  const filters = Object.fromEntries(Object.entries({ status, period, asOf }).filter(([, value]) => value !== undefined));
  const postings = rows.slice(0, 100).map(({ periodDate, ...row }) => row);
  return { filters, registry: { postings, truncated: rows.length > 100, ...(asOf === undefined ? {} : { asOf }) } };
}

export async function listAssetDepreciation(db, actor, assetId, selection) {
  return (await readAssetDepreciation(db, actor, assetId, selection)).registry;
}

export async function readDepreciationCoverage(db, actor, {
  period, status, cursor, amountState, currency, q, reviewTiming, minPendingDays, minScheduledMinor, maxScheduledMinor,
} = {}) {
  const params = scope(actor);
  if (typeof period !== 'string' || period.length !== 7 || !month.test(period)) {
    fail(400, 'Informe a competência da depreciação no formato AAAA-MM.', 'INVALID_ASSET_DEPRECIATION_PERIOD');
  }
  if (status !== undefined && !coverageStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a cobertura.', 'INVALID_ASSET_DEPRECIATION_COVERAGE_STATUS');
  }
  if (amountState !== undefined && !amountStates.has(amountState)) {
    fail(400, 'Informe uma situação válida para a conferência do valor previsto.', 'INVALID_ASSET_DEPRECIATION_AMOUNT_STATE');
  }
  for (const bound of [minScheduledMinor, maxScheduledMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound.trim() !== bound || !/^(0|[1-9][0-9]{0,18})$/.test(bound))) {
      fail(400, 'Informe valores inteiros de até 19 dígitos em unidades monetárias mínimas.', 'INVALID_ASSET_DEPRECIATION_SCHEDULED_AMOUNT');
    }
  }
  if (minScheduledMinor !== undefined && maxScheduledMinor !== undefined && BigInt(minScheduledMinor) > BigInt(maxScheduledMinor)) {
    fail(400, 'O valor previsto mínimo deve ser menor ou igual ao máximo.', 'INVALID_ASSET_DEPRECIATION_SCHEDULED_AMOUNT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 50 || /\s/.test(cursor) || !assetTag.test(cursor))) {
    fail(400, 'Informe uma identificação patrimonial válida para avançar.', 'INVALID_ASSET_DEPRECIATION_COVERAGE_CURSOR');
  }
  if (currency !== undefined && (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
    fail(400, 'Informe a moeda do ativo com três letras maiúsculas.', 'INVALID_ASSET_DEPRECIATION_COVERAGE_CURRENCY');
  }
  if (reviewTiming !== undefined && reviewTiming !== '1') {
    fail(400, 'Use reviewTiming=1 para consultar o tempo da revisão.', 'INVALID_ASSET_DEPRECIATION_REVIEW_TIMING');
  }
  const minimum = typeof minPendingDays === 'string' && /^(?:0|[1-9][0-9]{0,3})$/.test(minPendingDays)
    ? Number(minPendingDays) : minPendingDays;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 3650)) {
    fail(400, 'Informe um mínimo entre zero e 3650 dias completos.', 'INVALID_ASSET_DEPRECIATION_MIN_PENDING_DAYS');
  }
  const term = typeof q === 'string' ? q.trim() : q;
  if (term !== undefined && (typeof term !== 'string' || !term.length || term.length > 160 || term.includes('\0'))) {
    fail(400, 'Informe até 160 caracteres do nome ou da identificação patrimonial.', 'INVALID_ASSET_DEPRECIATION_COVERAGE_SEARCH');
  }
  const { rows: [result] } = await db.query(`WITH candidates AS (
    SELECT a.id AS "assetId", a.asset_tag AS "assetTag", a.name, a.currency,
      a.acquisition_amount_minor - a.residual_amount_minor AS depreciable, a.useful_life_months AS life,
      (extract(year FROM $3::date)::int - extract(year FROM a.activation_date)::int) * 12
        + extract(month FROM $3::date)::int - extract(month FROM a.activation_date)::int AS elapsed
    FROM erp_fixed_asset a WHERE a.company_id = $1 AND a.branch_id = $2
      AND ($7::text IS NULL OR a.currency = $7)
      AND ($8::text IS NULL OR strpos(lower(a.asset_tag), lower($8)) > 0 OR strpos(lower(a.name), lower($8)) > 0)
      AND date_trunc('month', a.activation_date::timestamp)::date <= $3::date
      AND (a.disposal_date IS NULL OR date_trunc('month', a.disposal_date::timestamp)::date > $3::date)
  ), scheduled AS (
    SELECT "assetId", "assetTag", name, currency, depreciable / life
      + CASE WHEN elapsed < depreciable % life THEN 1 ELSE 0 END AS amount
    FROM candidates WHERE elapsed < life
  ), coverage AS (
    SELECT scheduled.*, coalesce(posting.status, 'MISSING') AS status,
      posting.id AS "postingId", posting.amount_minor::text AS "postingAmountMinor", posting.posted_entry_id::text AS "postedEntryId",
      posting.currency AS "postingCurrency",
      CASE WHEN $9::boolean AND posting.id IS NOT NULL THEN
        greatest(0, floor(extract(epoch FROM
          (coalesce(posting.reviewed_at, statement_timestamp()) - posting.created_at)) / 86400))::text
      END AS "reviewDays",
      posting.created_at,
      CASE WHEN posting.id IS NULL THEN 'WITHOUT_POSTING'
        WHEN posting.currency <> scheduled.currency OR posting.amount_minor <> scheduled.amount THEN 'DIVERGENT'
        ELSE 'MATCHED' END AS "amountState",
      CASE WHEN posting.currency = scheduled.currency THEN (posting.amount_minor - scheduled.amount)::text END AS "amountDifferenceMinor"
    FROM scheduled LEFT JOIN erp_asset_depreciation posting ON posting.asset_id = scheduled."assetId"
      AND posting.company_id = $1 AND posting.branch_id = $2 AND posting.period = $3 AND posting.status <> 'REJECTED'
    WHERE scheduled.amount > 0
  ), filtered AS MATERIALIZED (
    SELECT * FROM coverage WHERE ($4::text IS NULL OR status = $4)
      AND ($6::text IS NULL OR $6 = 'ALL' OR "amountState" = $6)
      AND ($10::int IS NULL OR (status = 'PENDING' AND created_at <= statement_timestamp() - $10 * interval '24 hours'))
      AND ($11::numeric IS NULL OR amount >= $11) AND ($12::numeric IS NULL OR amount <= $12)
  ), summary AS (
    SELECT currency, status, count(*)::text AS "assetCount", sum(amount)::text AS "scheduledMinor"
    FROM filtered GROUP BY currency, status
  ), page AS (
    SELECT "assetId", "assetTag", name, currency, status, amount::text AS "scheduledMinor",
      "postingId", "postingAmountMinor", "postedEntryId", "postingCurrency", "amountState", "amountDifferenceMinor", "reviewDays"
    FROM filtered WHERE $5::text IS NULL OR "assetTag" > $5
    ORDER BY "assetTag" LIMIT 101
  ) SELECT ARRAY(SELECT to_jsonb(summary) FROM summary ORDER BY currency, status) AS summary,
    ARRAY(SELECT to_jsonb(page) - (
      CASE WHEN $6::text IS NULL THEN ARRAY['postingCurrency', 'amountState', 'amountDifferenceMinor'] ELSE ARRAY[]::text[] END
      || CASE WHEN $9::boolean THEN ARRAY[]::text[] ELSE ARRAY['reviewDays'] END
    ) FROM page ORDER BY "assetTag") AS assets`,
  [...params, `${period}-01`, status ?? null, cursor ?? null, amountState ?? null, currency ?? null, term ?? null,
    reviewTiming === '1' || minimum !== undefined, minimum ?? null, minScheduledMinor ?? null, maxScheduledMinor ?? null]);
  const assets = result.assets.slice(0, 100);
  const truncated = result.assets.length > 100;
  return { schemaVersion: 1, period, filters: { status: status ?? null, ...(cursor === undefined ? {} : { cursor }),
    ...(amountState === undefined ? {} : { amountState }), ...(currency === undefined ? {} : { currency }),
    ...(reviewTiming === undefined ? {} : { reviewTiming }), ...(minimum === undefined ? {} : { minPendingDays: minimum }),
    ...(minScheduledMinor === undefined ? {} : { minScheduledMinor }), ...(maxScheduledMinor === undefined ? {} : { maxScheduledMinor }),
    ...(term === undefined ? {} : { q: term }) },
    summary: result.summary, assets, truncated, ...(truncated ? { nextCursor: assets.at(-1).assetTag } : {}) };
}

export async function exportAssetDepreciation(db, actor, assetId, selection) {
  const { filters, registry } = await readAssetDepreciation(db, actor, assetId, selection);
  return { schemaVersion: 1, assetId: assetId.toLowerCase(), ...(Object.keys(filters).length ? { filters } : {}), ...registry };
}

export async function exportAssetDepreciationPosting(db, actor, assetId, id, selection) {
  return readAssetPostingDossier(db, scope(actor), assetId, id, {
    table: 'erp_asset_depreciation', columns, module: 'depreciation', kind: 'DEPRECIATION', label: 'depreciação',
  }, selection);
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
