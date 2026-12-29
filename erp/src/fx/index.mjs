import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const makerRole = 'fx_maker';
const checkerRole = 'fx_checker';
const readers = new Set([makerRole, checkerRole, 'controller', 'accounting_manager', 'treasury']);
const currencyPattern = /^[A-Z]{3}$/;
const datePattern = /^(?!0000)\d{4}-\d{2}-\d{2}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ratePattern = /^(0|[1-9]\d{0,11})(?:\.\d{1,12})?$/;
const moneyPattern = /^(?:0|-?[1-9]\d{0,29})$/;
const pageSize = 100;

const quoteFields = `id, base_currency AS "baseCurrency", quote_currency AS "quoteCurrency",
  to_char(rate_date, 'YYYY-MM-DD') AS "rateDate", source, trim_scale(rate)::text AS rate, version,
  created_by AS "createdBy", created_at AS "createdAt"`;
const fields = `${quoteFields}, status, reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt",
  review_reason AS "reviewReason"`;

function readPermission(actor) {
  if (!readers.has(actor.role)) fail(403, 'Perfil sem acesso às cotações.', 'FX_ACCESS_DENIED');
}

function validateCurrency(currency) {
  if (typeof currency !== 'string' || currency.length !== 3 || !currencyPattern.test(currency)) {
    fail(400, 'Informe o código da moeda com três letras maiúsculas.', 'INVALID_FX_CURRENCY');
  }
  return currency;
}

function validateDate(date) {
  if (typeof date !== 'string' || !datePattern.test(date)
    || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    fail(400, 'Informe uma data de cotação válida no formato AAAA-MM-DD.', 'INVALID_FX_DATE');
  }
  return date;
}

function label(value, field, max) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max || /[\u0000-\u001F\u007F]/.test(normalized)) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_FX_INPUT');
  }
  return normalized;
}

function pair(input) {
  const baseCurrency = validateCurrency(input.baseCurrency);
  const quoteCurrency = validateCurrency(input.quoteCurrency);
  if (baseCurrency === quoteCurrency) fail(400, 'As moedas de origem e destino devem ser distintas.', 'INVALID_FX_PAIR');
  return [baseCurrency, quoteCurrency];
}

function series(actor, input) {
  return [actor.companyId, ...pair(input), validateDate(input.rateDate), label(input.source, 'a fonte', 120)];
}

function rateDecimal(value) {
  if (typeof value !== 'string' || !ratePattern.test(value)) {
    fail(400, 'Informe uma taxa decimal positiva em texto, com até 12 dígitos inteiros e 12 casas decimais.', 'INVALID_FX_RATE');
  }
  const [whole, fraction = ''] = value.split('.');
  const coefficient = BigInt(whole + fraction);
  if (coefficient === 0n) fail(400, 'A taxa deve ser maior que zero.', 'INVALID_FX_RATE');
  return { coefficient, scale: fraction.length };
}

function inputMoney(value) {
  if (typeof value !== 'string' || !moneyPattern.test(value)) {
    fail(400, 'Informe o valor em unidades mínimas como inteiro textual de até 30 dígitos.', 'INVALID_FX_AMOUNT');
  }
  return BigInt(value);
}

function scale(value) {
  if (!Number.isInteger(value) || value < 0 || value > 6) {
    fail(400, 'Informe a escala monetária explicitamente, entre zero e seis.', 'INVALID_FX_SCALE');
  }
  return value;
}

export async function createFxQuote(client, actor, input) {
  if (actor.role !== makerRole) fail(403, 'Somente o registrador pode criar cotações.', 'FX_ACCESS_DENIED');
  const values = series(actor, input);
  rateDecimal(input.rate);
  await client.query(
    `INSERT INTO erp_fx_series (company_id, base_currency, quote_currency, rate_date, source)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, values,
  );
  await client.query(
    `SELECT company_id FROM erp_fx_series WHERE company_id = $1 AND base_currency = $2
     AND quote_currency = $3 AND rate_date = $4 AND source = $5 FOR UPDATE`, values,
  );
  const { rows: [previous] } = await client.query(
    `SELECT version, status FROM erp_fx_quote WHERE company_id = $1 AND base_currency = $2
     AND quote_currency = $3 AND rate_date = $4 AND source = $5 ORDER BY version DESC LIMIT 1`, values,
  );
  if (previous?.status === 'PENDING') fail(409, 'Já existe uma versão aguardando revisão.', 'FX_PENDING_QUOTE_EXISTS');
  const { rows: [quote] } = await client.query(
    `INSERT INTO erp_fx_quote (company_id, base_currency, quote_currency, rate_date, source, id, rate, version, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${fields}`,
    [...values, randomUUID(), input.rate, (previous?.version ?? 0) + 1, actor.id],
  );
  return quote;
}

function quoteReviewBlocker(actor, quote) {
  if (actor.role !== checkerRole) return 'FX_ACCESS_DENIED';
  if (actor.id === quote.createdBy) return 'FX_SEGREGATION_REQUIRED';
  return quote.status === 'PENDING' ? null : 'FX_ALREADY_REVIEWED';
}

export async function reviewFxQuote(client, actor, id, input) {
  if (actor.role !== checkerRole) fail(403, 'Somente o revisor pode decidir uma cotação.', 'FX_ACCESS_DENIED');
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Cotação não encontrada.', 'FX_QUOTE_NOT_FOUND');
  if (!['approve', 'reject'].includes(input.decision)) fail(400, 'Informe uma decisão válida.', 'INVALID_FX_DECISION');
  const reason = label(input.reason, 'a justificativa', 400);
  const { rows: [previous] } = await client.query(
    'SELECT status, created_by AS "createdBy" FROM erp_fx_quote WHERE company_id = $1 AND id = $2 FOR UPDATE',
    [actor.companyId, id],
  );
  if (!previous) fail(404, 'Cotação não encontrada.', 'FX_QUOTE_NOT_FOUND');
  const blocker = quoteReviewBlocker(actor, previous);
  if (blocker === 'FX_SEGREGATION_REQUIRED') fail(403, 'O registrador não pode revisar a própria cotação.', blocker);
  if (blocker === 'FX_ALREADY_REVIEWED') fail(409, 'A cotação já foi revisada.', blocker);
  const { rows: [quote] } = await client.query(
    `UPDATE erp_fx_quote SET status = $3, reviewed_by = $4, reviewed_at = GREATEST(clock_timestamp(), created_at),
       review_reason = $5 WHERE company_id = $1 AND id = $2 RETURNING ${fields}`,
    [actor.companyId, id, input.decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, reason],
  );
  return quote;
}

async function queryFxQuotes(db, actor, {
  baseCurrency = null, quoteCurrency = null, rateDate = null, source = null, cursor = null,
  status, rateFrom, rateTo, createdFrom, createdTo, reviewedFrom, reviewedTo, approvalUse, asOf, minPendingDays, limit,
} = {}) {
  readPermission(actor);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (limit === null || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 cotações.', 'INVALID_FX_LIMIT');
  }
  if (cursor !== null && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) fail(400, 'Cursor inválido.', 'INVALID_CURSOR');
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação de revisão válida.', 'FX_INVALID_STATUS');
  }
  if (approvalUse !== undefined && !['CURRENT', 'HISTORICAL'].includes(approvalUse)) {
    fail(400, 'Selecione a aprovação utilizável ou as aprovações históricas.', 'INVALID_FX_APPROVAL_USE');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_FX_REGISTRY_CUTOFF');
  }
  const pendingDays = typeof minPendingDays === 'string' && /^(0|[1-9]\d{0,4})$/.test(minPendingDays)
    ? Number(minPendingDays) : minPendingDays;
  if (pendingDays !== undefined && (!Number.isInteger(pendingDays) || pendingDays < 0 || pendingDays > 36500)) {
    fail(400, 'Informe uma idade mínima entre 0 e 36500 dias.', 'INVALID_FX_PENDING_AGE');
  }
  const from = rateFrom === undefined ? undefined : validateDate(rateFrom);
  const to = rateTo === undefined ? undefined : validateDate(rateTo);
  if (from && to && from > to) fail(400, 'Informe as datas de cotação em ordem.', 'INVALID_FX_DATE_RANGE');
  const registeredFrom = createdFrom === undefined ? undefined : validateDate(createdFrom);
  const registeredTo = createdTo === undefined ? undefined : validateDate(createdTo);
  if (registeredFrom && registeredTo && registeredFrom > registeredTo) {
    fail(400, 'Informe as datas de registro em ordem.', 'INVALID_FX_CREATED_RANGE');
  }
  const reviewFrom = reviewedFrom === undefined ? undefined : validateDate(reviewedFrom);
  const reviewTo = reviewedTo === undefined ? undefined : validateDate(reviewedTo);
  if (reviewFrom && reviewTo && reviewFrom > reviewTo) {
    fail(400, 'Informe as datas de revisão em ordem.', 'INVALID_FX_REVIEW_RANGE');
  }
  const filters = {
    baseCurrency: baseCurrency === null ? null : validateCurrency(baseCurrency),
    quoteCurrency: quoteCurrency === null ? null : validateCurrency(quoteCurrency),
    rateDate: rateDate === null ? null : validateDate(rateDate),
    source: source === null ? null : label(source, 'a fonte', 120),
    cursor: cursor?.toLowerCase() ?? null,
    ...(status === undefined ? {} : { status }),
    ...(from === undefined ? {} : { rateFrom: from }), ...(to === undefined ? {} : { rateTo: to }),
    ...(registeredFrom === undefined ? {} : { createdFrom: registeredFrom }), ...(registeredTo === undefined ? {} : { createdTo: registeredTo }),
    ...(reviewFrom === undefined ? {} : { reviewedFrom: reviewFrom }), ...(reviewTo === undefined ? {} : { reviewedTo: reviewTo }),
    ...(approvalUse === undefined ? {} : { approvalUse }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(pendingDays === undefined ? {} : { minPendingDays: pendingDays }),
  };
  const { rows } = await db.query(
    `WITH cutoff AS (
      SELECT (($15::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at,
        coalesce($15::date, (statement_timestamp() AT TIME ZONE 'UTC')::date) AS age_date
    ), scoped AS NOT MATERIALIZED (
    SELECT ${quoteFields}, decision.effective_status AS status,
      CASE WHEN decision.visible THEN quote.reviewed_by END AS "reviewedBy",
      CASE WHEN decision.visible THEN quote.reviewed_at END AS "reviewedAt",
      CASE WHEN decision.visible THEN quote.review_reason END AS "reviewReason", usage.approval_use AS "approvalUse",
      age.days AS "pendingDays"
    FROM erp_fx_quote quote CROSS JOIN cutoff
    CROSS JOIN LATERAL (
      SELECT cutoff.age_date - (quote.created_at AT TIME ZONE 'UTC')::date AS days
    ) age
    CROSS JOIN LATERAL (
      SELECT cutoff.ends_at IS NULL OR quote.reviewed_at < cutoff.ends_at AS visible,
        CASE WHEN quote.reviewed_at >= cutoff.ends_at THEN 'PENDING' ELSE quote.status END AS effective_status
    ) decision
    CROSS JOIN LATERAL (
      SELECT CASE WHEN decision.effective_status <> 'APPROVED' THEN NULL
        WHEN EXISTS (
          SELECT 1 FROM erp_fx_quote later
          WHERE later.company_id = quote.company_id AND later.base_currency = quote.base_currency
            AND later.quote_currency = quote.quote_currency AND later.rate_date = quote.rate_date
            AND later.source = quote.source AND later.status = 'APPROVED' AND later.version > quote.version
            AND (cutoff.ends_at IS NULL OR (later.created_at < cutoff.ends_at AND later.reviewed_at < cutoff.ends_at))
        ) THEN 'HISTORICAL' ELSE 'CURRENT' END AS approval_use
    ) usage
    WHERE company_id = $1 AND ($2::text IS NULL OR base_currency = $2)
     AND ($3::text IS NULL OR quote_currency = $3) AND ($4::date IS NULL OR rate_date = $4)
     AND ($5::text IS NULL OR source = $5)
     AND (cutoff.ends_at IS NULL OR quote.created_at < cutoff.ends_at)
     AND ($7::text IS NULL OR decision.effective_status = $7) AND ($9::date IS NULL OR rate_date >= $9)
     AND ($10::date IS NULL OR rate_date <= $10)
     AND ($11::text IS NULL OR usage.approval_use = $11)
     AND ($13::date IS NULL OR (decision.visible AND quote.reviewed_at >= ($13::date::timestamp AT TIME ZONE 'UTC')))
     AND ($14::date IS NULL OR (decision.visible AND quote.reviewed_at < (($14::date + 1)::timestamp AT TIME ZONE 'UTC')))
     AND ($16::integer IS NULL OR (decision.effective_status = 'PENDING' AND age.days >= $16))
     AND ($17::date IS NULL OR quote.created_at >= ($17::date::timestamp AT TIME ZONE 'UTC'))
     AND ($18::date IS NULL OR quote.created_at < (($18::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), page AS (
      SELECT * FROM scoped WHERE ($6::uuid IS NULL OR id > $6) ORDER BY id LIMIT $8
    ) SELECT page.*, summary.total FROM (
      SELECT CASE WHEN $12::boolean THEN (SELECT count(*)::text FROM scoped) END AS total
    ) summary LEFT JOIN page ON true ORDER BY page.id`,
    [actor.companyId, filters.baseCurrency, filters.quoteCurrency, filters.rateDate,
      filters.source, filters.cursor, status ?? null, size + 1, from ?? null, to ?? null, approvalUse ?? null, limit !== undefined,
      reviewFrom ?? null, reviewTo ?? null, asOf ?? null, pendingDays ?? null, registeredFrom ?? null, registeredTo ?? null],
  );
  const quotes = rows[0].id === null ? [] : rows.slice(0, size).map(({ total, pendingDays: age, ...quote }) =>
    pendingDays === undefined ? quote : { ...quote, pendingDays: age });
  const nextCursor = rows.length > size ? quotes.at(-1).id : null;
  return { size, filters, report: { quotes, nextCursor, ...(limit === undefined ? {} : { total: rows[0].total }) } };
}

export async function listFxQuotes(db, actor, filters) {
  const { report } = await queryFxQuotes(db, actor, filters);
  return report;
}

export async function exportFxQuotes(db, actor, filters) {
  const { report, filters: applied, size } = await queryFxQuotes(db, actor, filters);
  return { schemaVersion: 1, ...report, filters: { ...applied, limit: size } };
}

const versionCutoff = `WITH cutoff AS (SELECT (($3::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at), selected AS (
  SELECT quote.*, cutoff.ends_at FROM erp_fx_quote quote CROSS JOIN cutoff
  WHERE company_id = $1 AND id = $2 AND (ends_at IS NULL OR created_at < ends_at)
)`;
const versionFields = `${quoteFields}, CASE WHEN reviewed_at >= ends_at THEN 'PENDING' ELSE status END AS status,
  CASE WHEN ends_at IS NULL OR reviewed_at < ends_at THEN reviewed_by END AS "reviewedBy",
  CASE WHEN ends_at IS NULL OR reviewed_at < ends_at THEN reviewed_at END AS "reviewedAt",
  CASE WHEN ends_at IS NULL OR reviewed_at < ends_at THEN review_reason END AS "reviewReason"`;

function quoteVersionParameters(actor, id, asOf) {
  readPermission(actor);
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(404, 'Cotação não encontrada.', 'FX_QUOTE_NOT_FOUND');
  if (asOf !== undefined && !isBusinessDate(asOf)) fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_FX_REGISTRY_CUTOFF');
  return [actor.companyId, id, asOf ?? null];
}

export async function exportFxQuoteDossier(db, actor, id, { asOf } = {}) {
  const params = quoteVersionParameters(actor, id, asOf);
  const { rows: [quote] } = await db.query(`${versionCutoff} SELECT ${versionFields} FROM selected`, params);
  if (!quote) fail(404, 'Cotação não encontrada.', 'FX_QUOTE_NOT_FOUND');
  return { schemaVersion: 1, quote, ...(asOf === undefined ? {} : { asOf }) };
}

export async function compareFxQuoteVersion(db, actor, id, { asOf, reviewAction } = {}) {
  const params = quoteVersionParameters(actor, id, asOf);
  if (reviewAction !== undefined && reviewAction !== '1') {
    fail(400, 'Use reviewAction=1 para consultar a disponibilidade do parecer.', 'INVALID_FX_REVIEW_ACTION');
  }
  const { rows: [report] } = await db.query(`${versionCutoff}, previous AS (
    SELECT quote.* FROM erp_fx_quote quote JOIN selected ON
      (quote.company_id, quote.base_currency, quote.quote_currency, quote.rate_date, quote.source) =
      (selected.company_id, selected.base_currency, selected.quote_currency, selected.rate_date, selected.source)
    WHERE quote.status = 'APPROVED' AND quote.version < selected.version
      AND (selected.ends_at IS NULL OR (quote.reviewed_at < selected.ends_at AND quote.created_at < selected.ends_at))
    ORDER BY quote.version DESC LIMIT 1
  ) SELECT (SELECT to_jsonb(record) FROM (SELECT ${versionFields} FROM selected) record) AS quote,
    (SELECT to_jsonb(record) FROM (SELECT ${fields} FROM previous) record) AS "previousApproval"`, params);
  if (!report.quote) fail(404, 'Cotação não encontrada.', 'FX_QUOTE_NOT_FOUND');
  const { quote, previousApproval } = report;
  const blocker = asOf === undefined ? quoteReviewBlocker(actor, quote) : 'FX_HISTORICAL_READ_ONLY';
  return { schemaVersion: 1, quote, previousApproval, ...(asOf === undefined ? {} : { asOf }),
    ...(reviewAction === '1' ? { reviewAction: { allowed: blocker === null, blocker } } : {}),
    difference: previousApproval ? rateDifference(previousApproval.rate, quote.rate) : null };
}

function onlyCoverageGaps(value) {
  if (value !== undefined && value !== '1') {
    fail(400, 'Use gapsOnly=1 para consultar somente datas sem aprovação utilizável.', 'INVALID_FX_COVERAGE_GAPS');
  }
  return value === '1';
}

export async function readFxCoverage(db, actor, input = {}) {
  readPermission(actor);
  if (input.minAbsoluteDifference !== undefined) {
    fail(400, 'Informe uma segunda fonte para filtrar pela diferença de taxas.', 'INVALID_FX_DIFFERENCE_FILTER');
  }
  const gapsOnly = onlyCoverageGaps(input.gapsOnly);
  const { asOf } = input;
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte em UTC no formato AAAA-MM-DD.', 'INVALID_FX_COVERAGE_CUTOFF');
  }
  const [baseCurrency, quoteCurrency] = pair(input);
  const source = label(input.source, 'a fonte', 120);
  const rateFrom = validateDate(input.rateFrom);
  const rateTo = validateDate(input.rateTo);
  if (rateFrom > rateTo || Date.parse(rateTo) - Date.parse(rateFrom) > 365 * 86_400_000) {
    fail(400, 'Informe um intervalo de até 366 datas de cotação em ordem cronológica.', 'INVALID_FX_DATE_RANGE');
  }
  const { rows: days } = await db.query(`WITH cutoff AS (
      SELECT (($7::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
    )
    SELECT to_char(day.rate_date, 'YYYY-MM-DD') AS "rateDate",
      CASE WHEN approved.id IS NOT NULL THEN 'AVAILABLE'
        WHEN latest.status = 'PENDING' THEN 'PENDING'
        WHEN latest.status = 'REJECTED' THEN 'REJECTED'
        ELSE 'MISSING' END AS status,
      CASE WHEN approved.id IS NOT NULL THEN jsonb_build_object('id', approved.id, 'version', approved.version,
        'rate', trim_scale(approved.rate)::text, 'reviewedAt', approved.reviewed_at) END AS "approvedQuote",
      CASE WHEN latest.id IS NOT NULL THEN jsonb_build_object('id', latest.id, 'version', latest.version,
        'status', latest.status) END AS "latestVersion"
    FROM (SELECT $5::date + day_offset AS rate_date
      FROM generate_series(0, $6::date - $5::date) AS offsets(day_offset)) day CROSS JOIN cutoff
    LEFT JOIN LATERAL (
      SELECT id, version, CASE WHEN reviewed_at >= ends_at THEN 'PENDING' ELSE status END AS status FROM erp_fx_quote
      WHERE company_id = $1 AND base_currency = $2 AND quote_currency = $3 AND source = $4 AND rate_date = day.rate_date
        AND (ends_at IS NULL OR created_at < ends_at)
      ORDER BY version DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT id, version, rate, reviewed_at FROM erp_fx_quote
      WHERE company_id = $1 AND base_currency = $2 AND quote_currency = $3 AND source = $4 AND rate_date = day.rate_date
        AND status = 'APPROVED' AND (ends_at IS NULL OR (created_at < ends_at AND reviewed_at < ends_at))
      ORDER BY version DESC LIMIT 1
    ) approved ON true
    ORDER BY day.rate_date`, [actor.companyId, baseCurrency, quoteCurrency, source, rateFrom, rateTo, asOf ?? null]);
  const counts = { AVAILABLE: 0, PENDING: 0, REJECTED: 0, MISSING: 0 };
  let pendingReplacements = 0;
  for (const { status, latestVersion } of days) {
    counts[status] += 1;
    if (status === 'AVAILABLE' && latestVersion.status === 'PENDING') pendingReplacements += 1;
  }
  const selected = gapsOnly ? days.filter(day => !day.approvedQuote) : days;
  return { schemaVersion: 1, filters: { baseCurrency, quoteCurrency, source, rateFrom, rateTo,
    ...(asOf === undefined ? {} : { asOf }),
    ...(gapsOnly ? { gapsOnly: '1' } : {}) }, summary: { days: days.length, counts, pendingReplacements }, days: selected };
}

const rateFactor = 10n ** 12n;

function scaledRate(rate) {
  const { coefficient, scale } = rateDecimal(rate);
  return coefficient * 10n ** BigInt(12 - scale);
}

function formatRateDifference(difference) {
  const absolute = difference < 0n ? -difference : difference;
  const decimals = String(absolute % rateFactor).padStart(12, '0').replace(/0+$/, '');
  return `${difference < 0n ? '-' : ''}${absolute / rateFactor}${decimals ? `.${decimals}` : ''}`;
}

function rateDifference(before, after) {
  return formatRateDifference(scaledRate(after) - scaledRate(before));
}

export async function compareFxCoverage(db, actor, { gapsOnly: selection, minAbsoluteDifference, ...input } = {}) {
  readPermission(actor);
  const gapsOnly = onlyCoverageGaps(selection);
  if (minAbsoluteDifference !== undefined && gapsOnly) {
    fail(400, 'Escolha o filtro de lacunas ou a diferença mínima entre taxas aprovadas.', 'INVALID_FX_DIFFERENCE_FILTER');
  }
  const minimum = minAbsoluteDifference === undefined ? null : scaledRate(minAbsoluteDifference);
  const source = label(input.source, 'a fonte de referência', 120);
  const compareSource = label(input.compareSource, 'a fonte comparada', 120);
  if (source === compareSource) fail(400, 'Selecione fontes de cotação distintas.', 'INVALID_FX_COMPARISON_SOURCE');
  const primary = await readFxCoverage(db, actor, { ...input, source });
  const secondary = await readFxCoverage(db, actor, { ...input, source: compareSource });
  const summary = { comparable: 0, equalRates: 0, differentRates: 0, primaryOnly: 0, secondaryOnly: 0, neither: 0 };
  const days = primary.days.flatMap((day, index) => {
    const compared = secondary.days[index];
    const { rateDate, ...primaryDay } = day;
    const { approvedQuote, latestVersion, status } = compared;
    let difference = null;
    let matches = minimum === null;
    if (day.approvedQuote && approvedQuote) {
      const delta = scaledRate(approvedQuote.rate) - scaledRate(day.approvedQuote.rate);
      summary.comparable += 1;
      difference = formatRateDifference(delta);
      summary[delta === 0n ? 'equalRates' : 'differentRates'] += 1;
      matches = minimum === null || delta >= minimum || delta <= -minimum;
    } else if (day.approvedQuote) summary.primaryOnly += 1;
    else if (approvedQuote) summary.secondaryOnly += 1;
    else summary.neither += 1;
    return matches ? [{ rateDate, primary: primaryDay, secondary: { approvedQuote, latestVersion, status }, difference }] : [];
  });
  const selected = gapsOnly ? days.filter(day => !day.primary.approvedQuote || !day.secondary.approvedQuote) : days;
  return {
    schemaVersion: 1,
    filters: { ...primary.filters, compareSource, ...(gapsOnly ? { gapsOnly: '1' } : {}),
      ...(minimum === null ? {} : { minAbsoluteDifference: formatRateDifference(minimum) }) },
    summary: minimum === null ? summary : { ...summary, atOrAboveMinimum: selected.length },
    days: selected,
  };
}

export async function convertFx(db, actor, input) {
  readPermission(actor);
  const selected = series(actor, input);
  const amount = inputMoney(input.amountMinor);
  const baseScale = scale(input.baseScale);
  const quoteScale = scale(input.quoteScale);
  const quoteId = input.quoteId ?? null;
  if (quoteId !== null && (typeof quoteId !== 'string' || !uuid.test(quoteId))) {
    fail(400, 'Informe um identificador de cotação válido.', 'INVALID_FX_QUOTE_ID');
  }
  const { rows: [quote] } = await db.query(
    `SELECT ${fields} FROM erp_fx_quote WHERE company_id = $1 AND base_currency = $2
     AND quote_currency = $3 AND rate_date = $4 AND source = $5 AND status = 'APPROVED'
     AND ($6::uuid IS NULL OR id = $6) ORDER BY version DESC LIMIT 1`,
    [...selected, quoteId],
  );
  if (!quote) fail(404, 'Cotação aprovada indisponível para esse par, data e fonte.', 'FX_APPROVED_QUOTE_NOT_FOUND');
  const rate = rateDecimal(quote.rate);
  const sign = amount < 0n ? -1n : 1n;
  const numerator = (amount * sign) * rate.coefficient * 10n ** BigInt(quoteScale);
  const divisor = 10n ** BigInt(baseScale + rate.scale);
  const rounded = numerator / divisor + (2n * (numerator % divisor) >= divisor ? 1n : 0n);
  return { inputMinor: input.amountMinor, outputMinor: (rounded * sign).toString(),
    baseCurrency: quote.baseCurrency, quoteCurrency: quote.quoteCurrency, baseScale, quoteScale,
    rounding: 'HALF_AWAY_FROM_ZERO', quote };
}
