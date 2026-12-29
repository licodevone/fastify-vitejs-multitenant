import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['asset_registrar', 'asset_manager', 'accounting_manager']);
const statuses = new Set(['DRAFT', 'ACTIVE', 'DISPOSED']);
const registryLimit = 100;
const postingStatuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const actions = new Map([
  ['activate', { from: 'DRAFT', to: 'ACTIVE' }],
  ['dispose', { from: 'ACTIVE', to: 'DISPOSED' }],
]);
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const columns = `a.*, to_char(a.acquisition_date, 'YYYY-MM-DD') AS acquisition_iso,
  to_char(a.activation_date, 'YYYY-MM-DD') AS activation_iso, to_char(a.disposal_date, 'YYYY-MM-DD') AS disposal_iso`;

function authorize(actor, role) {
  if (!roles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não pode executar esta operação de patrimônio.', 'ASSET_ACCESS_DENIED');
  }
}

function identifier(id) {
  if (typeof id !== 'string' || !uuidPattern.test(id)) fail(400, 'Informe um ativo válido.', 'INVALID_ASSET_IDENTIFIER');
  return id;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_ASSET_INPUT');
  }
  return value.trim();
}

function date(value, field) {
  if (!isBusinessDate(value)) fail(400, `Informe ${field} no formato AAAA-MM-DD.`, 'INVALID_ASSET_DATE');
  return value;
}

function financial(amount, residual, life, currency) {
  if (!Number.isSafeInteger(amount) || amount < 1 || !Number.isSafeInteger(residual) || residual < 0 || residual > amount) {
    fail(400, 'Informe custo positivo e residual entre zero e o custo, em unidades monetárias mínimas inteiras.', 'INVALID_ASSET_AMOUNT');
  }
  if (!Number.isSafeInteger(life) || life < 1 || life > 1200) fail(400, 'Informe a vida útil entre 1 e 1200 meses.', 'INVALID_ASSET_LIFE');
  validateCurrency(currency);
}

function validateCurrency(currency) {
  if (typeof currency !== 'string' || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)) {
    fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_ASSET_CURRENCY');
  }
}

function monthIndex(value) {
  return Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7)) - 1;
}

function period(index) {
  const year = Math.floor(index / 12);
  const month = index % 12 + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function assetData(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, assetTag: row.asset_tag, name: row.name,
    currency: row.currency, acquisitionDate: row.acquisition_iso, acquisitionAmountMinor: Number(row.acquisition_amount_minor),
    residualAmountMinor: Number(row.residual_amount_minor), usefulLifeMonths: row.useful_life_months, status: row.status,
    createdBy: row.created_by, createdAt: row.created_at, activatedBy: row.activated_by, activationDate: row.activation_iso,
    disposedBy: row.disposed_by, disposalDate: row.disposal_iso,
  };
}

export function projectDepreciation(asset) {
  const { id, currency, acquisitionAmountMinor: cost, residualAmountMinor: residual, usefulLifeMonths: life } = asset;
  financial(cost, residual, life, currency);
  const depreciable = BigInt(cost) - BigInt(residual);
  const periods = [];
  let calculated = 0n;
  if (asset.activationDate != null) {
    const activation = date(asset.activationDate, 'a data de ativação');
    const begin = monthIndex(activation);
    const end = asset.disposalDate == null ? begin + life : monthIndex(date(asset.disposalDate, 'a data de baixa'));
    if (asset.disposalDate != null && asset.disposalDate < activation) fail(409, 'A baixa não pode anteceder a ativação.', 'ASSET_DATE_ORDER');
    const fullMonths = BigInt(life);
    const base = depreciable / fullMonths;
    const remainder = depreciable % fullMonths;
    for (let offset = 0; offset < life && begin + offset < end; offset += 1) {
      const current = period(begin + offset);
      if (current.length > 7) fail(400, 'A vida útil excede o último período suportado.', 'INVALID_ASSET_DATE');
      const depreciation = base + (BigInt(offset) < remainder ? 1n : 0n);
      calculated += depreciation;
      periods.push({
        period: current, depreciationMinor: Number(depreciation), accumulatedDepreciationMinor: Number(calculated),
        projectedBookValueMinor: Number(BigInt(cost) - calculated),
      });
    }
  }
  return {
    assetId: id, currency, method: 'STRAIGHT_LINE_MONTHLY', depreciableAmountMinor: Number(depreciable),
    projectedDepreciationMinor: Number(calculated), projectedBookValueMinor: Number(BigInt(cost) - calculated), periods,
  };
}

async function event(client, assetId, actor, action, previous, next, effectiveDate, reason = null) {
  await client.query(
    `INSERT INTO erp_fixed_asset_event (asset_id, actor_id, action, previous_status, next_status, effective_date, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`, [assetId, actor.id, action, previous, next, effectiveDate, reason],
  );
}

export function assetPostingStatusFilter(status) {
  if (status === undefined) return null;
  if (!postingStatuses.has(status)) fail(400, 'Informe uma situação válida para os lançamentos patrimoniais.', 'INVALID_ASSET_POSTING_STATUS');
  return status;
}

async function readAssetRegistry(db, actor, { status, q = '', currency, acquiredFrom, acquiredTo, limit, cursor, asOf } = {}) {
  authorize(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte UTC válida para o cadastro patrimonial.', 'INVALID_ASSET_CUTOFF');
  }
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para o cadastro patrimonial.', 'INVALID_ASSET_STATUS');
  }
  if (typeof q !== 'string' || q.includes('\0') || q.trim().length > 160) {
    fail(400, 'Informe até 160 caracteres do nome ou da identificação patrimonial.', 'INVALID_ASSET_SEARCH');
  }
  const term = q.trim();
  if (currency !== undefined) validateCurrency(currency);
  if ((acquiredFrom !== undefined && !isBusinessDate(acquiredFrom))
    || (acquiredTo !== undefined && !isBusinessDate(acquiredTo))
    || (acquiredFrom && acquiredTo && acquiredFrom > acquiredTo)) {
    fail(400, 'Informe datas de aquisição válidas em ordem cronológica.', 'INVALID_ASSET_ACQUISITION_RANGE');
  }
  const hasAcquisitionRange = acquiredFrom !== undefined || acquiredTo !== undefined;
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? registryLimit : limit;
  if (!Number.isInteger(size) || size < 1 || size > registryLimit) {
    fail(400, 'Informe um limite de 1 a 100 ativos.', 'INVALID_ASSET_REGISTRY_LIMIT');
  }
  const cursorError = () => fail(400, 'Informe um cursor de ativo desta filial.', 'INVALID_ASSET_REGISTRY_CURSOR');
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuidPattern.test(cursor))) cursorError();
  const paged = limit !== undefined || cursor !== undefined;
  const scopedAssets = asOf === undefined ? 'SELECT * FROM erp_fixed_asset WHERE company_id = $1 AND branch_id = $2'
    : `SELECT a.id, a.company_id, a.branch_id, a.asset_tag, a.name, a.currency, a.acquisition_date, a.acquisition_amount_minor,
        a.residual_amount_minor, a.useful_life_months, a.created_by, a.created_at,
        CASE WHEN events.disposal_date IS NOT NULL THEN 'DISPOSED'
          WHEN events.activation_date IS NOT NULL THEN 'ACTIVE' ELSE 'DRAFT' END AS status,
        events.activated_by, events.activation_date, events.disposed_by, events.disposal_date
      FROM erp_fixed_asset a CROSS JOIN (SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at) cutoff
      CROSS JOIN LATERAL (
        SELECT max(actor_id) FILTER (WHERE action = 'activate') AS activated_by,
          max(effective_date) FILTER (WHERE action = 'activate') AS activation_date,
          max(actor_id) FILTER (WHERE action = 'dispose') AS disposed_by,
          max(effective_date) FILTER (WHERE action = 'dispose') AS disposal_date
        FROM erp_fixed_asset_event WHERE asset_id = a.id AND occurred_at < ends_at
      ) events
      WHERE a.company_id = $1 AND a.branch_id = $2 AND a.created_at < ends_at`;
  const { rows } = await db.query(
    `WITH scoped AS NOT MATERIALIZED (
      ${scopedAssets}
    ), filtered AS NOT MATERIALIZED (
      SELECT * FROM scoped WHERE ($3::text IS NULL OR status = $3)
        AND ($4 = '' OR strpos(lower(asset_tag), lower($4)) > 0 OR strpos(lower(name), lower($4)) > 0)
        AND ($6::text IS NULL OR currency = $6)
        AND ($9::date IS NULL OR acquisition_date >= $9)
        AND ($10::date IS NULL OR acquisition_date <= $10)
    ), anchor AS (
      SELECT created_at, id FROM ${asOf === undefined ? 'scoped' : 'filtered'} WHERE id = $7::uuid
    ), acquisition_totals AS (
      SELECT currency, count(*)::text AS "assetCount", sum(acquisition_amount_minor)::text AS "acquisitionAmountMinor",
        sum(residual_amount_minor)::text AS "residualAmountMinor"
      FROM filtered WHERE $9::date IS NOT NULL OR $10::date IS NOT NULL GROUP BY currency
    ), page AS (
      SELECT * FROM filtered WHERE $7::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY created_at DESC, id DESC LIMIT $5
    ) SELECT ${columns}, totals.total, totals."acquisitionSummary", ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
    FROM (SELECT CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
      coalesce((SELECT jsonb_agg(to_jsonb(acquisition_totals) ORDER BY currency) FROM acquisition_totals), '[]'::jsonb) AS "acquisitionSummary") totals
    LEFT JOIN page a ON true ORDER BY a.created_at DESC, a.id DESC`,
    [actor.companyId, actor.branchId, status ?? null, term, size + 1, currency ?? null, cursor ?? null, paged, acquiredFrom ?? null,
      acquiredTo ?? null, ...(asOf === undefined ? [] : [asOf])],
  );
  if (!rows[0].cursorFound) cursorError();
  const assets = rows[0].id === null ? [] : rows.slice(0, size).map(assetData);
  const truncated = rows.length > size;
  const filters = { status: status ?? null, ...(term ? { q: term } : {}), ...(currency === undefined ? {} : { currency }),
    ...(acquiredFrom === undefined ? {} : { acquiredFrom }), ...(acquiredTo === undefined ? {} : { acquiredTo }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(limit === undefined ? {} : { limit: size }), ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }) };
  return { filters, assets, truncated, ...(hasAcquisitionRange ? { acquisitionSummary: rows[0].acquisitionSummary } : {}),
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? assets.at(-1).id : null } : {}) };
}

export async function listAssets(db, actor, selection) {
  const { assets } = await readAssetRegistry(db, actor, selection);
  return assets;
}

export async function listAssetRegistry(db, actor, selection) {
  const { assets, total, nextCursor, truncated, acquisitionSummary } = await readAssetRegistry(db, actor, selection);
  return { assets, ...(selection?.asOf === undefined ? {} : { asOf: selection.asOf }), ...(total === undefined ? {} : { total, nextCursor, truncated }),
    ...(acquisitionSummary === undefined ? {} : { acquisitionSummary }) };
}

export async function exportAssetRegistry(db, actor, selection) {
  const registry = await readAssetRegistry(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

export async function getAsset(db, actor, id, { asOf } = {}) {
  authorize(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte UTC válida para o ativo.', 'INVALID_ASSET_CUTOFF');
  }
  const { rows: [row] } = await db.query(
    `WITH cutoff AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
     SELECT ${columns}, coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
      'previousStatus', e.previous_status, 'nextStatus', e.next_status, 'effectiveDate', to_char(e.effective_date, 'YYYY-MM-DD'),
      'reason', e.reason, 'occurredAt', e.occurred_at) ORDER BY e.id)
      FROM erp_fixed_asset_event e WHERE e.asset_id = a.id AND (ends_at IS NULL OR e.occurred_at < ends_at)), '[]'::jsonb) AS history
     FROM erp_fixed_asset a CROSS JOIN cutoff
     WHERE a.company_id = $1 AND a.branch_id = $2 AND a.id = $3 AND (ends_at IS NULL OR a.created_at < ends_at)`,
    [actor.companyId, actor.branchId, identifier(id), asOf ?? null],
  );
  if (!row) fail(404, 'Ativo não encontrado nesta filial.', 'ASSET_NOT_FOUND');
  const asset = { ...assetData(row), history: row.history };
  if (asOf === undefined) return asset;
  const activation = asset.history.findLast(entry => entry.action === 'activate');
  const disposal = asset.history.findLast(entry => entry.action === 'dispose');
  return { ...asset, asOf, status: asset.history.at(-1)?.nextStatus ?? 'DRAFT',
    activatedBy: activation?.actorId ?? null, activationDate: activation?.effectiveDate ?? null,
    disposedBy: disposal?.actorId ?? null, disposalDate: disposal?.effectiveDate ?? null };
}

function projectAssetSnapshot(asset) {
  return { ...projectDepreciation(asset), ...(asset.asOf === undefined ? {} : { asOf: asset.asOf }) };
}

export async function getAssetSchedule(db, actor, id, selection) {
  return projectAssetSnapshot(await getAsset(db, actor, id, selection));
}

export async function exportAssetDossier(db, actor, id, selection) {
  return { schemaVersion: 1, asset: await getAsset(db, actor, id, selection) };
}

export async function exportAssetSchedule(db, actor, id, selection) {
  const asset = await getAsset(db, actor, id, selection);
  const { assetTag, name, status, activationDate, disposalDate } = asset;
  return {
    schemaVersion: 1,
    asset: { id: asset.id, assetTag, name, status, activationDate, disposalDate },
    schedule: projectAssetSnapshot(asset),
  };
}

export async function createAsset(client, actor, payload) {
  authorize(actor, 'asset_registrar');
  const { acquisitionDate, acquisitionAmountMinor, residualAmountMinor = 0, usefulLifeMonths, currency = 'BRL' } = payload;
  const tag = text(payload.assetTag, 'a identificação patrimonial', 50);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag)) fail(400, 'Use somente letras, números, ponto, sublinhado ou hífen na identificação.', 'INVALID_ASSET_TAG');
  const name = text(payload.name, 'o nome do ativo', 160);
  date(acquisitionDate, 'a data de aquisição');
  financial(acquisitionAmountMinor, residualAmountMinor, usefulLifeMonths, currency);
  const id = randomUUID();
  const inserted = await client.query(
    `INSERT INTO erp_fixed_asset (id, company_id, branch_id, asset_tag, name, currency, acquisition_date,
      acquisition_amount_minor, residual_amount_minor, useful_life_months, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'DRAFT', $11)
     ON CONFLICT (company_id, asset_tag) DO NOTHING`,
    [id, actor.companyId, actor.branchId, tag.toUpperCase(), name, currency, acquisitionDate,
      acquisitionAmountMinor, residualAmountMinor, usefulLifeMonths, actor.id],
  );
  if (!inserted.rowCount) fail(409, 'A identificação patrimonial já está em uso nesta empresa.', 'ASSET_TAG_DUPLICATE');
  await event(client, id, actor, 'create', null, 'DRAFT', acquisitionDate);
  return getAsset(client, actor, id);
}

export async function actOnAsset(client, actor, id, action, { effectiveDate, reason }) {
  const transition = actions.get(action);
  if (!transition) fail(400, 'Ação de patrimônio inválida.', 'INVALID_ASSET_ACTION');
  authorize(actor, 'asset_manager');
  date(effectiveDate, 'a data da ação');
  reason = text(reason, 'o motivo da ação', 400);
  const { rows: [row] } = await client.query(
    `SELECT ${columns} FROM erp_fixed_asset a WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    [actor.companyId, actor.branchId, identifier(id)],
  );
  if (!row) fail(404, 'Ativo não encontrado nesta filial.', 'ASSET_NOT_FOUND');
  if (row.status !== transition.from) fail(409, 'O ativo não está no estado necessário para a ação.', 'ASSET_STATE_CONFLICT');
  if (row.created_by === actor.id) fail(403, 'Ativação e baixa exigem identidade diferente de quem cadastrou o ativo.', 'ASSET_SEGREGATION_REQUIRED');
  const earliest = action === 'activate' ? row.acquisition_iso : row.activation_iso;
  if (effectiveDate < earliest) fail(409, 'A data informada antecede a operação anterior do ativo.', 'ASSET_DATE_ORDER');
  if (action === 'activate' && period(monthIndex(effectiveDate) + row.useful_life_months - 1).length > 7) {
    fail(400, 'A vida útil excede o último período suportado.', 'INVALID_ASSET_DATE');
  }
  try {
    await client.query(
      `UPDATE erp_fixed_asset SET status = $2,
        activated_by = CASE WHEN $5 = 'activate' THEN $3 ELSE activated_by END,
        activation_date = CASE WHEN $5 = 'activate' THEN $4::date ELSE activation_date END,
        disposed_by = CASE WHEN $5 = 'dispose' THEN $3 ELSE disposed_by END,
        disposal_date = CASE WHEN $5 = 'dispose' THEN $4::date ELSE disposal_date END
       WHERE id = $1`, [id, transition.to, actor.id, effectiveDate, action],
    );
  } catch (error) {
    if (error.code === 'P8401') fail(409, 'A baixa conflita com uma depreciação já contabilizada. Informe competência posterior.', 'ASSET_DISPOSAL_DEPRECIATION_CONFLICT');
    throw error;
  }
  await event(client, id, actor, action, row.status, transition.to, effectiveDate, reason);
  return getAsset(client, actor, id);
}
