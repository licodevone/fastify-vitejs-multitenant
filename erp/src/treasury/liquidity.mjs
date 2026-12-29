import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { amountFields, getCashForecast } from './index.mjs';

const roles = ['treasury', 'controller', 'accounting_manager'];
const dayLength = 86400000;
const listLimit = 100;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const utcCutoff = parameter => `((${parameter}::date + 1)::timestamp AT TIME ZONE 'UTC')`;
const selectPlan = cutoff => `SELECT plan.id, plan.reference, plan.currency, to_char(plan.as_of, 'YYYY-MM-DD') AS "asOf",
  to_char(plan.through_date, 'YYYY-MM-DD') AS through, plan.opening_minor::text AS "openingMinor", plan.minimum_minor::text AS "minimumMinor",
  plan.reason, COALESCE(review.status, 'PENDING') AS status, plan.created_by AS "createdBy", plan.created_at AS "createdAt",
  review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_liquidity_plan plan LEFT JOIN erp_liquidity_plan_review review ON review.plan_id = plan.id
    AND (${cutoff} IS NULL OR review.reviewed_at < ${cutoff})
  WHERE plan.company_id = $1 AND plan.branch_id = $2 AND (${cutoff} IS NULL OR plan.created_at < ${cutoff})`;

function scope(actor, permitted = roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !permitted.includes(actor.role)) {
    fail(403, 'O perfil não tem acesso ao orçamento de liquidez.', 'LIQUIDITY_PLAN_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(400, 'Informe um plano de liquidez válido.', 'INVALID_LIQUIDITY_PLAN_ID');
  return value;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_LIQUIDITY_PLAN_INPUT');
  }
  return value.trim();
}

function amount(value, signed) {
  const input = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof input !== 'string' || input.trim() !== input || !/^-?(0|[1-9][0-9]{0,29})$/.test(input) || (!signed && input.startsWith('-'))) {
    fail(400, 'Informe saldo e limite em unidades monetárias mínimas. O limite deve ser não negativo.', 'INVALID_LIQUIDITY_PLAN_AMOUNT');
  }
  return BigInt(input).toString();
}

function utcMillis(value) { return Date.parse(`${value}T00:00:00.000Z`); }

function validateRecordedThrough(value) {
  if (value !== undefined && !isBusinessDate(value)) {
    fail(400, 'Informe uma data de corte válida no formato AAAA-MM-DD.', 'INVALID_LIQUIDITY_PLAN_RECORDED_THROUGH');
  }
}

function includeReviewAction(value) {
  if (value !== undefined && value !== '1') {
    fail(400, 'Use reviewAction=1 para consultar a disponibilidade de parecer.', 'INVALID_LIQUIDITY_PLAN_REVIEW_ACTION');
  }
  return value === '1';
}

function planReviewBlocker(actor, plan) {
  if (actor.role !== 'controller') return 'LIQUIDITY_PLAN_ACCESS_DENIED';
  if (plan.createdBy === actor.id) return 'LIQUIDITY_PLAN_SEGREGATION';
  return plan.status === 'PENDING' ? null : 'LIQUIDITY_PLAN_ALREADY_REVIEWED';
}

function withReviewAction(actor, plan, requested, recordedThrough) {
  if (!requested) return plan;
  const blocker = recordedThrough === undefined ? planReviewBlocker(actor, plan) : 'LIQUIDITY_PLAN_HISTORICAL_READ_ONLY';
  return { ...plan, reviewAction: { allowed: blocker === null, blocker } };
}

async function getPlan(db, parameters, id, { lock = false, recordedThrough } = {}) {
  const { rows: [plan] } = await db.query(`${selectPlan(utcCutoff('$4'))} AND plan.id = $3${lock ? ' FOR UPDATE OF plan' : ''}`,
    [...parameters, id, recordedThrough ?? null]);
  if (!plan) fail(404, 'Plano de liquidez não encontrado nesta filial.', 'LIQUIDITY_PLAN_NOT_FOUND');
  return plan;
}

async function readLiquidityPlanRegistry(db, actor, {
  status, currency, reference, from, to, planId, cursor, limit, includeTotal, recordedThrough, reviewedFrom, reviewedTo, reviewAction,
} = {}) {
  const parameters = scope(actor);
  validateRecordedThrough(recordedThrough);
  const diagnose = includeReviewAction(reviewAction);
  if (status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    fail(400, 'Informe uma situação válida para os planos de liquidez.', 'INVALID_LIQUIDITY_PLAN_STATUS');
  }
  if (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || currency.length !== 3)) {
    fail(400, 'Informe uma moeda de três letras.', 'INVALID_LIQUIDITY_PLAN_CURRENCY');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)) {
    fail(400, 'Informe um intervalo válido para o horizonte dos planos.', 'INVALID_LIQUIDITY_PLAN_RANGE');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe um intervalo válido de parecer em UTC.', 'INVALID_LIQUIDITY_PLAN_REVIEW_RANGE');
  }
  const search = reference === undefined ? undefined : requiredText(reference, 'a referência do plano', 120);
  const id = planId === undefined ? undefined : identifier(planId).toLowerCase();
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o cadastro de liquidez.', 'INVALID_LIQUIDITY_PLAN_CURSOR');
  }
  const size = limit === undefined ? listLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > listLimit) {
    fail(400, 'Informe um limite entre 1 e 100 planos.', 'INVALID_LIQUIDITY_PLAN_LIMIT');
  }
  if (includeTotal !== undefined && includeTotal !== '1') {
    fail(400, 'Use includeTotal=1 para consultar o total dos planos.', 'INVALID_LIQUIDITY_PLAN_TOTAL');
  }
  const cutoff = utcCutoff('$12');
  const { rows } = await db.query(`WITH filtered AS NOT MATERIALIZED (${selectPlan(cutoff)}
    AND ($3::text IS NULL OR COALESCE(review.status, 'PENDING') = $3)
    AND ($5::text IS NULL OR plan.currency = $5)
    AND ($6::text IS NULL OR strpos(lower(plan.reference), lower($6)) > 0)
    AND ($7::date IS NULL OR plan.through_date >= $7)
    AND ($8::date IS NULL OR plan.as_of <= $8)
    AND ($9::uuid IS NULL OR plan.id = $9)
    AND ($13::date IS NULL OR review.reviewed_at >= ($13::date::timestamp AT TIME ZONE 'UTC'))
    AND ($14::date IS NULL OR review.reviewed_at < ${utcCutoff('$14')})
  ), anchor AS (
    SELECT created_at, id FROM erp_liquidity_plan WHERE company_id = $1 AND branch_id = $2 AND id = $10
      AND (${cutoff} IS NULL OR created_at < ${cutoff})
      AND (($13::date IS NULL AND $14::date IS NULL) OR EXISTS (SELECT 1 FROM filtered WHERE id = $10))
  ), page AS (
    SELECT * FROM filtered
    WHERE $10::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
    ORDER BY "createdAt" DESC, id DESC LIMIT $4
  )
  SELECT page.*, validation."cursorFound", validation.total FROM (
    SELECT $10::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor) AS "cursorFound",
      CASE WHEN $11::boolean THEN (SELECT count(*)::text FROM filtered) END AS total
  ) validation LEFT JOIN page ON true ORDER BY page."createdAt" DESC, page.id DESC`, [
    ...parameters, status ?? null, size + 1, currency ?? null, search ?? null, from ?? null, to ?? null, id ?? null, cursor ?? null, includeTotal === '1',
    recordedThrough ?? null, reviewedFrom ?? null, reviewedTo ?? null,
  ]);
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor de plano desta filial.', 'INVALID_LIQUIDITY_PLAN_CURSOR');
  const plans = rows[0].id ? rows.slice(0, size)
    .map(({ cursorFound, total, ...plan }) => withReviewAction(actor, plan, diagnose, recordedThrough)) : [];
  const truncated = rows.length > size;
  const filters = Object.fromEntries(Object.entries({ status: status ?? null, currency, reference: search, from, to, planId: id,
    cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size, includeTotal, recordedThrough, reviewedFrom, reviewedTo, reviewAction })
    .filter(([, value]) => value !== undefined));
  return { filters, registry: { plans, truncated, ...(truncated ? { nextCursor: plans.at(-1).id } : {}),
    ...(includeTotal === '1' ? { total: rows[0].total } : {}) } };
}

export async function listLiquidityPlans(db, actor, selection) {
  return (await readLiquidityPlanRegistry(db, actor, selection)).registry;
}

export async function exportLiquidityPlanRegistry(db, actor, selection) {
  const { filters, registry } = await readLiquidityPlanRegistry(db, actor, selection);
  return { schemaVersion: 1, filters, ...registry };
}

export async function exportLiquidityPlanDossier(db, actor, id, { recordedThrough, reviewAction } = {}) {
  const parameters = scope(actor);
  validateRecordedThrough(recordedThrough);
  const diagnose = includeReviewAction(reviewAction);
  const plan = await getPlan(db, parameters, identifier(id), { recordedThrough });
  const filters = { ...(recordedThrough === undefined ? {} : { recordedThrough }), ...(diagnose ? { reviewAction } : {}) };
  return { schemaVersion: 1, ...(Object.keys(filters).length ? { filters } : {}),
    plan: withReviewAction(actor, plan, diagnose, recordedThrough) };
}

export async function createLiquidityPlan(client, actor, { reference, currency, asOf, through, openingMinor, minimumMinor, reason } = {}) {
  const parameters = scope(actor, ['treasury']);
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    fail(400, 'Informe uma moeda de três letras.', 'INVALID_LIQUIDITY_PLAN_CURRENCY');
  }
  if (!isBusinessDate(asOf) || !isBusinessDate(through) || through < asOf || utcMillis(through) - utcMillis(asOf) > 365 * dayLength) {
    fail(400, 'Informe um intervalo de até 366 dias, incluindo a data inicial e a final.', 'INVALID_LIQUIDITY_PLAN_RANGE');
  }
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_liquidity_plan
    (id, company_id, branch_id, reference, currency, as_of, through_date, opening_minor, minimum_minor, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING`,
  [id, ...parameters, requiredText(reference, 'a referência', 120), currency, asOf, through,
    amount(openingMinor, true), amount(minimumMinor, false), requiredText(reason, 'a justificativa', 400), actor.id]);
  if (!rowCount) fail(409, 'Já existe um plano com esta referência na filial.', 'LIQUIDITY_PLAN_DUPLICATE_REFERENCE');
  return getPlan(client, parameters, id);
}

export async function reviewLiquidityPlan(client, actor, id, { decision, reason } = {}) {
  const parameters = scope(actor, ['controller']);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'INVALID_LIQUIDITY_PLAN_DECISION');
  const plan = await getPlan(client, parameters, identifier(id), { lock: true });
  const blocker = planReviewBlocker(actor, plan);
  if (blocker === 'LIQUIDITY_PLAN_SEGREGATION') fail(403, 'A decisão exige revisão independente.', blocker);
  if (blocker === 'LIQUIDITY_PLAN_ALREADY_REVIEWED') fail(409, 'O plano já recebeu uma decisão.', blocker);
  const { rowCount } = await client.query(`INSERT INTO erp_liquidity_plan_review (plan_id, created_by, status, reason, reviewed_by)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (plan_id) DO NOTHING`,
  [plan.id, plan.createdBy, decision === 'approve' ? 'APPROVED' : 'REJECTED', requiredText(reason, 'a justificativa da decisão', 400), actor.id]);
  if (!rowCount) fail(409, 'O plano já recebeu uma decisão.', 'LIQUIDITY_PLAN_ALREADY_REVIEWED');
  return getPlan(client, parameters, id);
}

function flow() { return { inflow: 0n, outflow: 0n }; }

async function approvedPlan(db, actor, id) {
  const plan = await getPlan(db, scope(actor), identifier(id));
  if (plan.status !== 'APPROVED') fail(409, 'A projeção exige um plano aprovado.', 'LIQUIDITY_PLAN_NOT_APPROVED');
  return plan;
}

const bankMovementColumns = ['entryCount', 'creditMinor', 'debitMinor'];

function reconcileBankMovements(totals, matched) {
  const unmatched = Object.fromEntries(bankMovementColumns.map(key => [key, String(BigInt(totals[key]) - BigInt(matched[key]))]));
  const net = row => String(BigInt(row.creditMinor) - BigInt(row.debitMinor));
  return { matched: { ...matched, netMinor: net(matched) }, unmatched: { ...unmatched, netMinor: net(unmatched) } };
}

export async function compareLiquidityBankOpenings(db, actor, id, { baselineOn, accounts, reconciliation } = {}) {
  const plan = await approvedPlan(db, actor, id);
  if (reconciliation !== undefined && reconciliation !== '1') {
    fail(400, 'Use reconciliation=1 para detalhar a conciliação bancária.', 'INVALID_LIQUIDITY_BANK_RECONCILIATION');
  }
  if (!Array.isArray(accounts) || accounts.length < 1 || accounts.length > 30) {
    fail(400, 'Informe de 1 a 30 contas de extrato.', 'INVALID_LIQUIDITY_BANK_ACCOUNTS');
  }
  if (!isBusinessDate(baselineOn) || baselineOn >= plan.asOf) {
    fail(400, 'Informe uma data de saldo bancário anterior ao início do plano.', 'INVALID_LIQUIDITY_BANK_BASELINE_DATE');
  }
  const baselines = new Map();
  for (const account of accounts) {
    const code = typeof account?.accountCode === 'string' ? account.accountCode.trim().toUpperCase() : '';
    if (!/^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(code)) {
      fail(400, 'Informe o código interno da conta do extrato.', 'INVALID_LIQUIDITY_BANK_ACCOUNT');
    }
    if (baselines.has(code)) fail(400, 'Informe cada conta de extrato uma única vez.', 'DUPLICATE_LIQUIDITY_BANK_ACCOUNT');
    baselines.set(code, amount(account.baselineMinor, true));
  }
  const includeReconciliation = reconciliation === '1';
  const matched = '(entry.matched_purchase_id IS NOT NULL OR entry.matched_sale_id IS NOT NULL)';
  const { rows } = await db.query(`SELECT account.code, account.label, count(entry.id)::text AS "entryCount",
      coalesce(sum(entry.amount_minor) FILTER (WHERE entry.direction = 'CREDIT'), 0)::text AS "creditMinor",
      coalesce(sum(entry.amount_minor) FILTER (WHERE entry.direction = 'DEBIT'), 0)::text AS "debitMinor",
      CASE WHEN $7::boolean THEN jsonb_build_object(
        'entryCount', (count(*) FILTER (WHERE ${matched}))::text,
        'creditMinor', coalesce(sum(entry.amount_minor) FILTER (WHERE ${matched} AND entry.direction = 'CREDIT'), 0)::text,
        'debitMinor', coalesce(sum(entry.amount_minor) FILTER (WHERE ${matched} AND entry.direction = 'DEBIT'), 0)::text
      ) END AS matched
    FROM erp_bank_statement_account account LEFT JOIN erp_bank_statement_entry entry
      ON (entry.company_id, entry.branch_id, entry.account_id) = (account.company_id, account.branch_id, account.id)
      AND entry.currency = $4 AND entry.posted_on > $5::date AND entry.posted_on < $6::date
    WHERE account.company_id = $1 AND account.branch_id = $2 AND account.code = ANY($3::text[])
    GROUP BY account.id`, [...scope(actor), [...baselines.keys()], plan.currency, baselineOn, plan.asOf, includeReconciliation]);
  if (rows.length !== baselines.size) fail(404, 'Conta de extrato não encontrada nesta filial.', 'LIQUIDITY_BANK_ACCOUNT_NOT_FOUND');
  const statements = new Map(rows.map(row => [row.code, row]));
  const evidence = [...baselines].map(([code, baselineMinor]) => {
    const { label, entryCount, creditMinor, debitMinor, matched } = statements.get(code);
    const net = BigInt(creditMinor) - BigInt(debitMinor);
    return { account: { code, label }, baselineMinor, entryCount, creditMinor, debitMinor, netMinor: String(net),
      calculatedOpeningMinor: String(BigInt(baselineMinor) + net),
      ...(includeReconciliation ? { reconciliation: reconcileBankMovements({ entryCount, creditMinor, debitMinor }, matched) } : {}) };
  });
  const columns = ['baselineMinor', 'entryCount', 'creditMinor', 'debitMinor', 'netMinor', 'calculatedOpeningMinor'];
  const totals = Object.fromEntries(columns.map(key => [key, String(evidence.reduce((sum, row) => sum + BigInt(row[key]), 0n))]));
  const reconciliationEvidence = includeReconciliation ? {
    reconciliation: reconcileBankMovements(totals, Object.fromEntries(bankMovementColumns.map(key => [key,
      String(evidence.reduce((sum, row) => sum + BigInt(row.reconciliation.matched[key]), 0n))]))),
  } : {};
  return { schemaVersion: 1, basis: 'DECLARED_CLOSING_AND_IMPORTED_ENTRIES', planId: plan.id, currency: plan.currency, baselineOn,
    planAsOf: plan.asOf, accounts: evidence, totals, planOpeningMinor: plan.openingMinor,
    differenceMinor: String(BigInt(totals.calculatedOpeningMinor) - BigInt(plan.openingMinor)), ...reconciliationEvidence };
}

export async function compareLiquidityBankOpening(db, actor, id, { accountCode, baselineOn, baselineMinor, reconciliation } = {}) {
  const { accounts, totals, ...report } = await compareLiquidityBankOpenings(db, actor, id, {
    baselineOn, accounts: [{ accountCode, baselineMinor }], reconciliation,
  });
  return { ...report, ...totals, account: accounts[0].account };
}

const exclusionReasons = new Set(['BLOCKED', 'UNDATED', 'AFTER_HORIZON']);

function buildProjectionFlows({ documents, basis }, plan, {
  detailDate, exclusionReason, receiptDelay, outflowAdvance, shiftedDocuments, openingExposure,
} = {}) {
  const selectedDocuments = [];
  const byDay = new Map();
  const excluded = { BLOCKED: flow(), UNDATED: flow(), AFTER_HORIZON: flow() };
  for (const document of documents) {
    const quantity = BigInt(document.amountMinor);
    const direction = document.field === 'collectibleMinor' ? 'inflow' : 'outflow';
    const reason = document.field === 'blockedPayableMinor' ? 'BLOCKED'
      : !document.dueDate ? 'UNDATED' : document.dueDate > plan.through ? 'AFTER_HORIZON' : null;
    if (reason) {
      excluded[reason][direction] += quantity;
      if (reason === exclusionReason) selectedDocuments.push({ ...document, direction });
      continue;
    }
    const fromDate = document.dueDate < plan.asOf ? plan.asOf : document.dueDate;
    let date = fromDate;
    const recordShift = toDate => {
      if (!shiftedDocuments) return;
      const { documentId, invoiceId, field, amountMinor, dueDate } = document;
      shiftedDocuments.push({ documentId, invoiceId, field, amountMinor, dueDate, direction, fromDate, toDate });
    };
    if (receiptDelay?.days && direction === 'inflow') {
      receiptDelay.count += 1;
      receiptDelay.amount += quantity;
      const shifted = utcMillis(date) + receiptDelay.days * dayLength;
      if (shifted > utcMillis(plan.through)) {
        receiptDelay.beyond += quantity;
        excluded.AFTER_HORIZON.inflow += quantity;
        recordShift(null);
        continue;
      }
      date = new Date(shifted).toISOString().slice(0, 10);
      recordShift(date);
    }
    if (outflowAdvance?.days && direction === 'outflow' && date > plan.asOf) {
      const shifted = utcMillis(date) - outflowAdvance.days * dayLength;
      date = new Date(Math.max(shifted, utcMillis(plan.asOf))).toISOString().slice(0, 10);
      outflowAdvance.count += 1;
      outflowAdvance.amount += quantity;
      recordShift(date);
    }
    if (date === detailDate) selectedDocuments.push({ ...document, direction, carriedForward: document.dueDate < plan.asOf });
    if (openingExposure && date === plan.asOf) {
      const timing = document.dueDate < plan.asOf ? 'overdue' : 'dueOnDay';
      openingExposure[timing][direction] += quantity;
      openingExposure[timing].documentCount++;
    }
    if (!byDay.has(date)) byDay.set(date, flow());
    byDay.get(date)[direction] += quantity;
  }
  const { BLOCKED: blocked, UNDATED: undated, AFTER_HORIZON: beyondHorizon } = excluded;
  return { byDay, basis, ...(detailDate || exclusionReason ? { selectedDocuments } : {}), blockedMinor: String(blocked.outflow),
    undatedMinor: String(undated.inflow - undated.outflow), beyondHorizonMinor: String(beyondHorizon.inflow - beyondHorizon.outflow),
    undatedInflowMinor: String(undated.inflow), undatedOutflowMinor: String(undated.outflow),
    beyondHorizonInflowMinor: String(beyondHorizon.inflow), beyondHorizonOutflowMinor: String(beyondHorizon.outflow) };
}

async function projectionFlows(db, actor, plan, selection) {
  const forecast = await getCashForecast(db, actor, { asOf: plan.asOf, currency: plan.currency });
  return buildProjectionFlows(forecast, plan, selection);
}

function projectDays({ asOf, through, openingMinor, minimumMinor }, { byDay, ...totals }, adjustments = []) {
  const days = [];
  const shortfallPeriods = [];
  let closing = BigInt(openingMinor);
  const minimum = BigInt(minimumMinor);
  const adjustmentFlows = new Map();
  for (const { date, direction, amountMinor } of adjustments) {
    const adjustment = adjustmentFlows.get(date) ?? flow();
    const field = direction === 'INFLOW' ? 'inflow' : 'outflow';
    adjustment[field] += BigInt(amountMinor);
    adjustmentFlows.set(date, adjustment);
  }
  let period = null;
  for (let cursor = utcMillis(asOf); cursor <= utcMillis(through); cursor += dayLength) {
    const date = new Date(cursor).toISOString().slice(0, 10);
    const projected = byDay.get(date) ?? flow();
    const extraordinary = adjustmentFlows.get(date) ?? flow();
    const inflow = projected.inflow + extraordinary.inflow;
    const outflow = projected.outflow + extraordinary.outflow;
    closing += inflow - outflow;
    const shortfall = closing < minimum ? minimum - closing : 0n;
    if (!shortfall && period) {
      period.recoveryDate = date;
      period = null;
    } else if (shortfall && !period) {
      period = { from: date, through: date, dayCount: 1, peakDate: date, peakShortfallMinor: String(shortfall), recoveryDate: null };
      shortfallPeriods.push(period);
    } else if (shortfall) {
      period.through = date;
      period.dayCount++;
      if (shortfall > BigInt(period.peakShortfallMinor)) {
        period.peakDate = date;
        period.peakShortfallMinor = String(shortfall);
      }
    }
    days.push({ date, inflowMinor: String(inflow), outflowMinor: String(outflow), closingMinor: String(closing), shortfallMinor: String(shortfall) });
  }
  return { ...totals, days, firstShortfallDate: shortfallPeriods[0]?.from ?? null, shortfallPeriods };
}

function summarizeProjection(days, balances) {
  let inflow = 0n;
  let outflow = 0n;
  let activeDays = 0;
  for (const day of days) {
    inflow += BigInt(day.inflowMinor);
    outflow += BigInt(day.outflowMinor);
    if (day.inflowMinor !== '0' || day.outflowMinor !== '0') activeDays++;
  }
  return { inflowMinor: String(inflow), outflowMinor: String(outflow), netMinor: String(inflow - outflow),
    closingMinor: days.at(-1).closingMinor, activeDays, ...summarizeShortfall({ days }, balances) };
}

function monthlyCashProjection(days, plan) {
  const months = new Map();
  for (const day of days) {
    const month = day.date.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(day);
  }
  let openingMinor = plan.openingMinor;
  return [...months].map(([month, dates]) => {
    const summary = summarizeProjection(dates, { openingMinor, minimumMinor: plan.minimumMinor });
    const report = { month, from: dates[0].date, to: dates.at(-1).date, openingMinor, ...summary };
    openingMinor = summary.closingMinor;
    return report;
  });
}

function compareMonthlyCashProjections(baseMonths, alternativeMonths) {
  const fields = ['openingMinor', 'inflowMinor', 'outflowMinor', 'netMinor', 'closingMinor', 'lowestClosingMinor', 'additionalOpeningMinor'];
  return baseMonths.map(({ month, from, to, ...baseline }, index) => {
    const { month: alternativeMonth, from: alternativeFrom, to: alternativeTo, ...alternative } = alternativeMonths[index];
    const variation = Object.fromEntries(fields.map(field => [field, String(BigInt(alternative[field]) - BigInt(baseline[field]))]));
    return { month, from, to, baseline, alternative,
      variation: { ...variation, daysBelowMinimum: alternative.daysBelowMinimum - baseline.daysBelowMinimum } };
  });
}

function validateFundingAvailability(plan, fundingAvailableFrom) {
  if (fundingAvailableFrom !== undefined && (!isBusinessDate(fundingAvailableFrom)
      || fundingAvailableFrom < plan.asOf || fundingAvailableFrom > plan.through)) {
    fail(400, 'Informe a primeira data de aporte dentro do horizonte do plano.', 'INVALID_LIQUIDITY_FUNDING_AVAILABILITY');
  }
}

function buildFundingSchedule(days, { limitMinor, availableFrom, dailyLimitMinor }) {
  let total = 0n;
  const contributions = [];
  const limit = limitMinor === null ? null : BigInt(limitMinor);
  const dailyLimit = dailyLimitMinor === null ? null : BigInt(dailyLimitMinor);
  let firstUnfundedDate = null;
  let peakUnfunded = 0n;
  let unfundedDays = 0;
  for (const { date, shortfallMinor, closingMinor } of days) {
    const shortfall = BigInt(shortfallMinor);
    const funded = limit !== null && shortfall > limit ? limit : shortfall;
    if ((availableFrom === undefined || date >= availableFrom) && funded > total) {
      const needed = funded - total;
      const amount = dailyLimit !== null && needed > dailyLimit ? dailyLimit : needed;
      if (amount > 0n) {
        total += amount;
        contributions.push({ date, amountMinor: String(amount), cumulativeMinor: String(total),
          closingAfterFundingMinor: String(BigInt(closingMinor) + total) });
      }
    }
    if (shortfall > total) {
      firstUnfundedDate ??= date;
      unfundedDays++;
      const residual = shortfall - total;
      if (residual > peakUnfunded) peakUnfunded = residual;
    }
  }
  return { totalMinor: String(total), contributions,
    closingAfterFundingMinor: String(BigInt(days.at(-1).closingMinor) + total),
    ...(limit === null ? {} : { limitMinor, remainingLimitMinor: String(limit - total) }),
    ...(availableFrom === undefined ? {} : { availableFrom }),
    ...(dailyLimit === null ? {} : { dailyLimitMinor }),
    ...(limit === null && availableFrom === undefined && dailyLimit === null
      ? {} : { firstUnfundedDate, peakUnfundedMinor: String(peakUnfunded), unfundedDays }) };
}

function fundingConstraints(plan, { fundingLimitMinor, fundingAvailableFrom, fundingDailyLimitMinor }) {
  validateFundingAvailability(plan, fundingAvailableFrom);
  return { limitMinor: fundingLimitMinor === undefined ? null : amount(fundingLimitMinor, false),
    availableFrom: fundingAvailableFrom,
    dailyLimitMinor: fundingDailyLimitMinor === undefined ? null : amount(fundingDailyLimitMinor, false) };
}

export async function projectLiquidityPlan(db, actor, id, {
  summary, monthly, openingExposure, fundingSchedule, fundingLimitMinor, fundingAvailableFrom, fundingDailyLimitMinor,
} = {}) {
  const plan = await approvedPlan(db, actor, id);
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar o resumo do horizonte.', 'INVALID_LIQUIDITY_PROJECTION_SUMMARY');
  }
  if (monthly !== undefined && monthly !== '1') {
    fail(400, 'Use monthly=1 para consultar a projeção agrupada por mês.', 'INVALID_LIQUIDITY_PROJECTION_MONTHLY');
  }
  if (openingExposure !== undefined && openingExposure !== '1') {
    fail(400, 'Use openingExposure=1 para consultar os vencimentos na abertura.', 'INVALID_LIQUIDITY_OPENING_EXPOSURE');
  }
  if (fundingSchedule !== undefined && fundingSchedule !== '1') {
    fail(400, 'Use fundingSchedule=1 para consultar o cronograma de aportes.', 'INVALID_LIQUIDITY_FUNDING_SCHEDULE');
  }
  const funding = fundingConstraints(plan, { fundingLimitMinor, fundingAvailableFrom, fundingDailyLimitMinor });
  const exposure = openingExposure === '1' ? {
    overdue: { ...flow(), documentCount: 0 }, dueOnDay: { ...flow(), documentCount: 0 },
  } : undefined;
  const projection = projectDays(plan, await projectionFlows(db, actor, plan, { openingExposure: exposure }));
  return { plan, projection, ...(summary === '1' ? { summary: summarizeProjection(projection.days, plan) } : {}),
    ...(monthly === '1' ? { months: monthlyCashProjection(projection.days, plan) } : {}),
    ...(exposure ? { openingExposure: Object.fromEntries(Object.entries(exposure).map(([timing, { inflow, outflow, documentCount }]) =>
      [timing, { inflowMinor: String(inflow), outflowMinor: String(outflow), netMinor: String(inflow - outflow), documentCount }])) } : {}),
    ...(fundingSchedule === '1' || funding.limitMinor !== null || funding.availableFrom !== undefined || funding.dailyLimitMinor !== null
      ? { fundingSchedule: buildFundingSchedule(projection.days, funding) } : {}) };
}

export async function exportLiquidityPlanProjection(db, actor, id, selection) {
  const report = await projectLiquidityPlan(db, actor, id, selection);
  return { schemaVersion: 1, ...report };
}

function dayPageInteger(value, maximum, minimum) {
  const parsed = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && value === String(Number(value)) ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    fail(400, 'Informe uma página válida para os documentos de liquidez.', 'INVALID_LIQUIDITY_DAY_PAGE');
  }
  return parsed;
}

function documentPage(documents, limit, offset) {
  const end = Math.min(offset + limit, documents.length);
  return { documents: documents.slice(offset, end), pagination: { limit, offset, total: documents.length,
    nextOffset: end < documents.length ? end : null } };
}

function documentFilters({ documentId, invoiceId, field, minAmountMinor, maxAmountMinor, dueFrom, dueTo }) {
  if (documentId !== undefined && (typeof documentId !== 'string' || documentId.length !== 36 || !uuid.test(documentId))) {
    fail(400, 'Informe o UUID completo do pedido para consultar os documentos de liquidez.', 'INVALID_LIQUIDITY_DOCUMENT_ID');
  }
  if (field !== undefined && !amountFields.includes(field)) {
    fail(400, 'Informe um tipo de documento de liquidez válido.', 'INVALID_LIQUIDITY_DOCUMENT_FIELD');
  }
  const minimum = minAmountMinor === undefined ? null : amount(minAmountMinor, false);
  const maximum = maxAmountMinor === undefined ? null : amount(maxAmountMinor, false);
  if (minimum !== null && maximum !== null && BigInt(minimum) > BigInt(maximum)) {
    fail(400, 'O valor mínimo do documento deve ser menor ou igual ao máximo.', 'INVALID_LIQUIDITY_DOCUMENT_AMOUNT_RANGE');
  }
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo))
    || (dueFrom && dueTo && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo válido para o vencimento do documento.', 'INVALID_LIQUIDITY_DOCUMENT_DUE_RANGE');
  }
  return { ...(documentId === undefined ? {} : { documentId: documentId.toLowerCase() }),
    ...(invoiceId === undefined ? {} : { invoiceId: requiredText(invoiceId, 'a referência completa da nota ou fatura', 120) }),
    ...(field === undefined ? {} : { field }),
    ...(minimum === null ? {} : { minAmountMinor: minimum }), ...(maximum === null ? {} : { maxAmountMinor: maximum }),
    ...(dueFrom === undefined ? {} : { dueFrom }), ...(dueTo === undefined ? {} : { dueTo }) };
}

function selectEvidenceDocuments(documents, { documentId, invoiceId, field, minAmountMinor, maxAmountMinor, dueFrom, dueTo }) {
  const minimum = minAmountMinor === undefined ? null : BigInt(minAmountMinor);
  const maximum = maxAmountMinor === undefined ? null : BigInt(maxAmountMinor);
  return documents.filter(row => (!documentId || row.documentId === documentId) && (!invoiceId || row.invoiceId === invoiceId)
    && (field === undefined || row.field === field)
    && (minimum === null || BigInt(row.amountMinor) >= minimum) && (maximum === null || BigInt(row.amountMinor) <= maximum)
    && (dueFrom === undefined || (row.dueDate && row.dueDate >= dueFrom))
    && (dueTo === undefined || (row.dueDate && row.dueDate <= dueTo)));
}

function documentTotals(documents) {
  const sums = flow();
  for (const row of documents) sums[row.direction] += BigInt(row.amountMinor);
  return { inflowMinor: String(sums.inflow), outflowMinor: String(sums.outflow) };
}

export async function getLiquidityPlanDay(db, actor, id, date, { limit = 50, offset = 0, direction, timing, ...selection } = {}) {
  const plan = await approvedPlan(db, actor, id);
  if (!isBusinessDate(date) || date < plan.asOf || date > plan.through) {
    fail(400, 'Selecione uma data dentro do horizonte do plano aprovado.', 'INVALID_LIQUIDITY_DAY_DATE');
  }
  const size = dayPageInteger(limit, 100, 1);
  const start = dayPageInteger(offset, Number.MAX_SAFE_INTEGER, 0);
  if ((direction !== undefined && !['INFLOW', 'OUTFLOW'].includes(direction))
    || (timing !== undefined && !['OVERDUE', 'DUE_ON_DAY'].includes(timing))) {
    fail(400, 'Informe uma direção ou situação de vencimento válida.', 'INVALID_LIQUIDITY_DAY_FILTER');
  }
  const documentSelection = documentFilters(selection);
  const { selectedDocuments, ...flows } = await projectionFlows(db, actor, plan, { detailDate: date });
  const projection = projectDays(plan, flows);
  const selectedDirection = direction?.toLowerCase();
  const documents = selectEvidenceDocuments(selectedDocuments, documentSelection).filter(row => (!selectedDirection || row.direction === selectedDirection)
    && (timing === undefined || row.carriedForward === (timing === 'OVERDUE')));
  const filters = { ...(direction === undefined ? {} : { direction }), ...(timing === undefined ? {} : { timing }), ...documentSelection };
  const evidence = Object.keys(filters).length ? { filters, totals: documentTotals(documents) } : {};
  return { planId: plan.id, currency: plan.currency, basis: projection.basis, day: projection.days.find(row => row.date === date),
    ...evidence, ...documentPage(documents, size, start) };
}

export async function exportLiquidityPlanDay(db, actor, id, date, selection) {
  return { schemaVersion: 1, ...await getLiquidityPlanDay(db, actor, id, date, selection) };
}

export async function getLiquidityPlanExclusions(db, actor, id, { reason, limit = 50, offset = 0, ...selection } = {}) {
  const plan = await approvedPlan(db, actor, id);
  if (!exclusionReasons.has(reason)) fail(400, 'Selecione um motivo de exclusão válido.', 'INVALID_LIQUIDITY_EXCLUSION_REASON');
  const size = dayPageInteger(limit, 100, 1);
  const start = dayPageInteger(offset, Number.MAX_SAFE_INTEGER, 0);
  const filters = documentFilters(selection);
  const { basis, selectedDocuments } = await projectionFlows(db, actor, plan, { exclusionReason: reason });
  const documents = selectEvidenceDocuments(selectedDocuments, filters);
  return { planId: plan.id, currency: plan.currency, basis, reason, totals: documentTotals(documents),
    ...(Object.keys(filters).length ? { filters } : {}), ...documentPage(documents, size, start) };
}

export async function exportLiquidityPlanExclusions(db, actor, id, selection) {
  return { schemaVersion: 1, ...await getLiquidityPlanExclusions(db, actor, id, selection) };
}

function summarizeShortfall({ days }, { openingMinor, minimumMinor }) {
  let lowestClosing = days[0];
  let daysBelowMinimum = 0;
  for (const day of days) {
    if (BigInt(day.closingMinor) < BigInt(lowestClosing.closingMinor)) lowestClosing = day;
    if (day.shortfallMinor !== '0') daysBelowMinimum++;
  }
  const requiredOpening = BigInt(openingMinor) + BigInt(minimumMinor) - BigInt(lowestClosing.closingMinor);
  return { daysBelowMinimum, lowestClosingDate: lowestClosing.date, lowestClosingMinor: lowestClosing.closingMinor,
    requiredOpeningMinor: String(requiredOpening), additionalOpeningMinor: lowestClosing.shortfallMinor };
}

function scenarioDays(value, message, code) {
  const parsed = typeof value === 'string' && value === String(Number(value)) ? Number(value) : value;
  if (parsed !== undefined && (!Number.isInteger(parsed) || parsed < 0 || parsed > 365)) fail(400, message, code);
  return parsed;
}

function scenarioAdjustment(plan, date, direction, value) {
  const amountMinor = Number.isSafeInteger(value) ? String(value) : value;
  if (!isBusinessDate(date) || date < plan.asOf || date > plan.through || !['INFLOW', 'OUTFLOW'].includes(direction)
    || typeof amountMinor !== 'string' || amountMinor.trim() !== amountMinor || !/^[1-9][0-9]{0,29}$/.test(amountMinor)) {
    fail(400, 'Informe a data do ajuste dentro do horizonte, a direção e um valor positivo em unidades monetárias mínimas.',
      'INVALID_LIQUIDITY_SCENARIO_ADJUSTMENT');
  }
  return { date, direction, amountMinor };
}

function scenarioAdjustmentList(plan, input, hasSingleAdjustment) {
  const invalidList = () => fail(400, 'Informe de um a dez movimentos extraordinários. Use a lista ou os campos de um único movimento.',
    'INVALID_LIQUIDITY_SCENARIO_ADJUSTMENT');
  if (hasSingleAdjustment) invalidList();
  let entries = input;
  if (typeof input === 'string') {
    if (input.length > 2048) invalidList();
    try { entries = JSON.parse(input); }
    catch { invalidList(); }
  }
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 10) invalidList();
  return entries.map(entry => scenarioAdjustment(plan, entry?.date, entry?.direction, entry?.amountMinor));
}

export async function compareLiquidityPlanScenario(db, actor, id, {
  openingMinor, minimumMinor, receiptDelayDays, outflowAdvanceDays, shiftedLimit, shiftedOffset,
  adjustmentDate, adjustmentDirection, adjustmentMinor, adjustments, monthly, fundingLimitMinor, fundingAvailableFrom,
  fundingDailyLimitMinor,
} = {}) {
  const plan = await approvedPlan(db, actor, id);
  if (monthly !== undefined && monthly !== '1') {
    fail(400, 'Use monthly=1 para comparar os cenários por mês.', 'INVALID_LIQUIDITY_SCENARIO_MONTHLY');
  }
  const scenario = { openingMinor: amount(openingMinor, true), minimumMinor: amount(minimumMinor, false) };
  const funding = fundingConstraints(plan, { fundingLimitMinor, fundingAvailableFrom, fundingDailyLimitMinor });
  const hasSingleAdjustment = [adjustmentDate, adjustmentDirection, adjustmentMinor].some(value => value !== undefined);
  const adjustment = hasSingleAdjustment && adjustments === undefined
    ? scenarioAdjustment(plan, adjustmentDate, adjustmentDirection, adjustmentMinor) : undefined;
  const listedAdjustments = adjustments === undefined ? undefined : scenarioAdjustmentList(plan, adjustments, hasSingleAdjustment);
  const delay = scenarioDays(receiptDelayDays, 'Informe um atraso entre 0 e 365 dias para os recebimentos.', 'INVALID_LIQUIDITY_RECEIPT_DELAY');
  const advance = scenarioDays(outflowAdvanceDays, 'Informe uma antecipação entre 0 e 365 dias para as saídas.', 'INVALID_LIQUIDITY_OUTFLOW_ADVANCE');
  const includeShifted = shiftedLimit !== undefined || shiftedOffset !== undefined;
  const size = includeShifted ? dayPageInteger(shiftedLimit ?? 25, 100, 1) : null;
  const start = includeShifted ? dayPageInteger(shiftedOffset ?? 0, Number.MAX_SAFE_INTEGER, 0) : null;
  const shiftedDocuments = includeShifted ? [] : undefined;
  const forecast = await getCashForecast(db, actor, { asOf: plan.asOf, currency: plan.currency });
  const flows = buildProjectionFlows(forecast, plan);
  const projection = projectDays(plan, flows);
  const receiptDelay = { days: delay, count: 0, amount: 0n, beyond: 0n };
  const outflowAdvance = { days: advance, count: 0, amount: 0n };
  const alternativePlan = { ...plan, ...scenario };
  const alternative = projectDays(alternativePlan,
    delay || advance ? buildProjectionFlows(forecast, plan, { receiptDelay, outflowAdvance, shiftedDocuments }) : flows,
    listedAdjustments ?? (adjustment ? [adjustment] : []));
  return { plan, projection, scenario: { ...scenario, projection: alternative,
    ...(delay === undefined ? {} : { receiptDelay: { days: delay, affectedDocumentCount: receiptDelay.count,
      affectedMinor: String(receiptDelay.amount), deferredBeyondHorizonMinor: String(receiptDelay.beyond) } }),
    ...(advance === undefined ? {} : { outflowAdvance: { days: advance, affectedDocumentCount: outflowAdvance.count,
      affectedMinor: String(outflowAdvance.amount) } }),
    ...(adjustment ? { adjustment } : {}),
    ...(listedAdjustments ? { adjustments: listedAdjustments } : {}),
    ...(includeShifted ? { shiftedDocuments: documentPage(shiftedDocuments, size, start) } : {}) },
    shortfall: { baseline: summarizeShortfall(projection, plan), alternative: summarizeShortfall(alternative, scenario) },
    ...(funding.limitMinor === null && funding.availableFrom === undefined && funding.dailyLimitMinor === null ? {} : { fundingComparison: {
      baseline: buildFundingSchedule(projection.days, funding),
      alternative: buildFundingSchedule(alternative.days, funding),
    } }),
    ...(monthly === '1' ? { months: compareMonthlyCashProjections(
      monthlyCashProjection(projection.days, plan), monthlyCashProjection(alternative.days, alternativePlan),
    ) } : {}) };
}

export async function exportLiquidityPlanScenario(db, actor, id, assumptions) {
  const comparison = await compareLiquidityPlanScenario(db, actor, id, assumptions);
  return { schemaVersion: 1, ...comparison };
}
