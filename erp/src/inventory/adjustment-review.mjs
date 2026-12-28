import { maxLedgerAmount } from '../accounting/index.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['controller', 'accounting_manager']);
const statuses = new Set(['ZERO_DIFFERENCE', 'MISSING_MOVEMENT', 'TRACE_CONFIRMED', 'DIVERGENT']);
const periodStatuses = new Set(['OPEN', 'CLOSED', 'PERIOD_MISSING', 'POLICY_MISSING']);
const reviewSteps = new Set(['NO_ADJUSTMENT', 'VERIFY_MOVEMENT', 'REVIEW_CALENDAR', 'REVIEW_POSTING_RULE',
  'REVIEW_VALUATION_BASIS', 'REVIEW_POSTING_AMOUNT', 'RECONCILE_VALUATION', 'AWAIT_OFFICIAL_VALUATION', 'AWAIT_POSTING', 'POSTED', 'REVERSED']);
const validPeriod = /^(?!0000)[0-9]{4}-(?:0[1-9]|1[0-2])$/;
const validCountId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cursorInstant = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9].[0-9]{6}Z$/;
const validMinorAmount = /^(0|[1-9]\d{0,25})$/;
const calendarBlockers = {
  POLICY_MISSING: 'ACCOUNTING_POLICY_MISSING',
  PERIOD_MISSING: 'ACCOUNTING_PERIOD_MISSING',
  CLOSED: 'ACCOUNTING_PERIOD_CLOSED',
};

// Both reports supply the scoped count as candidate and the company/branch as $1/$2.
export const inventoryAdjustmentTraceJoin = `CROSS JOIN LATERAL (
  SELECT totals.quantity, totals.has_quantity, totals.movement_id,
    CASE WHEN totals.quantity = 0 AND candidate.delta = 0 THEN 'ZERO_DIFFERENCE'
         WHEN totals.quantity = 0 THEN 'MISSING_MOVEMENT'
         WHEN totals.quantity = 1 AND candidate.delta <> 0 AND totals.matches THEN 'TRACE_CONFIRMED'
         ELSE 'DIVERGENT' END AS status
  FROM (
    SELECT count(*) AS quantity, min(mov.id) AS movement_id,
      bool_and(mov.sku = candidate.sku AND mov.on_hand_delta = candidate.delta AND mov.reserved_delta = 0) AS matches,
      coalesce(bool_or(mov.on_hand_delta <> 0), false) AS has_quantity
    FROM erp_stock_movement mov
    WHERE mov.company_id = $1 AND mov.branch_id = $2
      AND mov.source_type = 'inventory_count' AND mov.source_id = candidate."countId"
  ) totals
) trace`;

function withPostingReadiness({ accountingPeriod, accountingPeriodStatus, postingRule, valuationBasis, valuationReconciliation, ...adjustment }) {
  const blockers = [];
  let ledgerAmount;
  if (adjustment.status !== 'ZERO_DIFFERENCE') {
    if (adjustment.status !== 'TRACE_CONFIRMED') blockers.push('PHYSICAL_TRACE_UNCONFIRMED');
    if (calendarBlockers[accountingPeriodStatus]) blockers.push(calendarBlockers[accountingPeriodStatus]);
    if (adjustment.valuationStatus === 'PENDING_COST_BASIS') {
      blockers.push('STOCK_VALUATION_REQUIRED');
      if (!postingRule) blockers.push('POSTING_RULE_REQUIRED');
    }
  }
  if (valuationBasis) {
    const value = BigInt(valuationBasis.valueDeltaMinor);
    const amount = value < 0n ? -value : value;
    const status = amount > maxLedgerAmount ? 'OUT_OF_RANGE' : amount === 0n ? 'ZERO_VALUE' : 'WITHIN_LIMIT';
    if (status === 'OUT_OF_RANGE') blockers.push('LEDGER_AMOUNT_OUT_OF_RANGE');
    ledgerAmount = { status, amountMinor: amount.toString(), maxLineAmountMinor: maxLedgerAmount.toString() };
  }
  return { ...adjustment, valuationStatus: valuationBasis ? 'DOCUMENTED_COST_BASIS' : adjustment.valuationStatus, postingReadiness: {
    status: blockers.length ? 'BLOCKED' : 'NOT_REQUIRED',
    period: accountingPeriod, periodStatus: accountingPeriodStatus, blockers, rule: postingRule, valuationBasis, valuationReconciliation,
    ...(ledgerAmount ? { ledgerAmount } : {}),
  } };
}

export function requireAdjustmentAccess(actor) {
  if (!actor?.companyId || !actor.branchId || !roles.has(actor.role)) {
    fail(403, 'Perfil sem acesso à conferência de ajustes.', 'INVENTORY_ADJUSTMENT_ACCESS_DENIED');
  }
}

export async function listInventoryAdjustmentReview(db, actor, { from, to, sku, status, period, periodStatus, countId, reviewStep, cursor, limit = 50 } = {}) {
  requireAdjustmentAccess(actor);
  const code = typeof sku === 'string' ? sku.trim() : '';
  const pageSize = typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)
    || (sku !== undefined && (!code || code.length > 120 || code.includes('\0')))
    || (status !== undefined && !statuses.has(status)) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    fail(400, 'Informe datas em ordem, um SKU válido, uma situação de rastreio válida e um limite de 1 a 100.', 'INVALID_INVENTORY_ADJUSTMENT_FILTERS');
  }
  if (periodStatus !== undefined && !periodStatuses.has(periodStatus)) {
    fail(400, 'Informe uma situação válida da competência.', 'INVALID_INVENTORY_ADJUSTMENT_PERIOD_STATUS');
  }
  if (reviewStep !== undefined && !reviewSteps.has(reviewStep)) {
    fail(400, 'Informe uma etapa válida de conferência do ajuste.', 'INVALID_INVENTORY_ADJUSTMENT_REVIEW_STEP');
  }
  if (period !== undefined && (typeof period !== 'string' || !validPeriod.test(period))) {
    fail(400, 'Informe a competência contábil no formato AAAA-MM.', 'INVALID_INVENTORY_ADJUSTMENT_PERIOD');
  }
  if (countId !== undefined && (typeof countId !== 'string' || !validCountId.test(countId))) {
    fail(400, 'Informe o UUID completo da contagem.', 'INVALID_INVENTORY_ADJUSTMENT_ID');
  }
  const position = typeof cursor === 'string' ? cursor.split('|') : [];
  if (cursor !== undefined && (position.length !== 2 || !isBusinessDate(cursorInstant.exec(position[0])?.[1])
    || !validCountId.test(position[1]))) {
    fail(400, 'Informe um cursor válido para a conferência de ajustes.', 'INVALID_INVENTORY_ADJUSTMENT_CURSOR');
  }
  return readAdjustmentReview(db, actor, { from, to, code, pageSize, status, period, periodStatus,
    countId: countId?.toLowerCase(), reviewStep, position });
}

export const inventoryBranchZone = `CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
  ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
    THEN 'America/Sao_Paulo' ELSE 'UTC' END) END`;

async function readAdjustmentReview(db, actor, { from, to, code, pageSize, status, period, periodStatus, countId, reviewStep, position = [] }) {
  const { rows: [report] } = await db.query(`WITH scope AS (
      SELECT ${inventoryBranchZone} AS zone,
             policy.time_zone AS accounting_zone
      FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
      WHERE branch.company_id = $1 AND branch.id = $2
    ), month_bounds AS (
      SELECT zone, accounting_zone,
        (($12::date::timestamp AT TIME ZONE coalesce(accounting_zone, zone)) AT TIME ZONE zone)::date AS month_first_day,
        (((($12::date + interval '1 month') AT TIME ZONE coalesce(accounting_zone, zone)) - interval '1 microsecond')
          AT TIME ZONE zone)::date AS month_last_day
      FROM scope
    ), latest AS (
      SELECT *, coalesce($4::date, month_last_day, (statement_timestamp() AT TIME ZONE zone)::date) AS last_day FROM month_bounds
    ), bounds AS (
      SELECT zone, accounting_zone, coalesce($3::date, month_first_day, greatest(date '0001-01-01', last_day - 29)) AS first_day, last_day FROM latest
    ), candidates AS (
      SELECT count_row.id AS "countId", count_row.sku, count_row.decided_at AS "approvedAt",
             to_char(count_row.decided_at AT TIME ZONE bounds.zone, 'YYYY-MM-DD') AS "approvedOn",
             count_row.decided_by AS "approvedBy", count_row.reason, count_row.expected_on_hand::text AS "expectedQuantity",
             count_row.counted_quantity::text AS "countedQuantity", count_row.counted_quantity - count_row.expected_on_hand AS delta,
             to_char(calendar.period, 'YYYY-MM') AS "accountingPeriod",
             CASE WHEN bounds.accounting_zone IS NULL THEN 'POLICY_MISSING'
                  ELSE coalesce(accounting.status, 'PERIOD_MISSING') END AS "accountingPeriodStatus"
      FROM erp_inventory_count count_row CROSS JOIN bounds
      CROSS JOIN LATERAL (
        SELECT date_trunc('month', count_row.decided_at AT TIME ZONE bounds.accounting_zone)::date AS period
      ) calendar
      LEFT JOIN erp_accounting_period accounting ON accounting.company_id = $1 AND accounting.period = calendar.period
      WHERE count_row.company_id = $1 AND count_row.branch_id = $2 AND count_row.status = 'APPROVED'
        AND (($8::uuid IS NOT NULL AND $3::date IS NULL)
          OR count_row.decided_at >= (bounds.first_day::timestamp AT TIME ZONE bounds.zone))
        AND (($8::uuid IS NOT NULL AND $4::date IS NULL)
          OR count_row.decided_at < ((bounds.last_day + 1)::timestamp AT TIME ZONE bounds.zone))
        AND ($8::uuid IS NULL OR count_row.id = $8)
        AND ($5::text IS NULL OR count_row.sku = $5)
        AND ($12::date IS NULL OR calendar.period = $12)
    ), latest_rules AS (
      SELECT DISTINCT ON (direction) * FROM erp_inventory_adjustment_posting_rule
      WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
      ORDER BY direction, sequence DESC
    ), eligible_rules AS (
      SELECT approved.* FROM latest_rules approved
      JOIN erp_chart_account debit ON debit.company_id = approved.company_id AND debit.code = approved.debit_account
      JOIN erp_chart_account credit ON credit.company_id = approved.company_id AND credit.code = approved.credit_account
      WHERE debit.active AND debit.postable AND credit.active AND credit.postable
        AND ((approved.direction = 'SURPLUS' AND debit.type = 'ASSET' AND credit.type = 'REVENUE')
          OR (approved.direction = 'SHORTAGE' AND debit.type = 'EXPENSE' AND credit.type = 'ASSET'))
    ), classified AS (
      SELECT candidate."countId", candidate.sku, candidate."approvedAt", candidate."approvedOn", candidate."approvedBy", candidate.reason,
             candidate."expectedQuantity", candidate."countedQuantity", candidate.delta::text AS "expectedDelta",
             candidate."accountingPeriod", candidate."accountingPeriodStatus",
             trace.quantity::text AS "movementCount", trace.status, rule.id AS "ruleId", basis.id AS "basisId",
             basis.currency AS "basisCurrency", basis.value_delta_minor AS "basisValueMinor",
             approved_reconciliation.id AS "approvedReconciliationId",
             CASE WHEN candidate.delta = 0 AND NOT trace.has_quantity THEN 'NOT_REQUIRED'
                  ELSE 'PENDING_COST_BASIS' END AS "valuationStatus",
             CASE WHEN reversal.count_id IS NOT NULL THEN 'REVERSED'
                  WHEN posting.count_id IS NOT NULL THEN 'POSTED'
                  WHEN trace.status = 'ZERO_DIFFERENCE' THEN 'NO_ADJUSTMENT'
                  WHEN trace.status <> 'TRACE_CONFIRMED' THEN 'VERIFY_MOVEMENT'
                  WHEN candidate."accountingPeriodStatus" <> 'OPEN' THEN 'REVIEW_CALENDAR'
                  WHEN rule.id IS NULL THEN 'REVIEW_POSTING_RULE'
                  WHEN basis.id IS NULL THEN 'REVIEW_VALUATION_BASIS'
                  WHEN abs(basis.value_delta_minor) > $14::numeric THEN 'REVIEW_POSTING_AMOUNT'
                  WHEN approved_reconciliation.id IS NULL THEN 'RECONCILE_VALUATION'
                  WHEN official.count_id IS NOT NULL THEN 'AWAIT_POSTING'
                  ELSE 'AWAIT_OFFICIAL_VALUATION' END AS "reviewStep"
      FROM candidates candidate
      ${inventoryAdjustmentTraceJoin}
      LEFT JOIN eligible_rules rule ON rule.direction = CASE WHEN candidate.delta > 0 THEN 'SURPLUS' WHEN candidate.delta < 0 THEN 'SHORTAGE' END
      LEFT JOIN erp_inventory_adjustment_valuation_basis basis ON basis.company_id = $1 AND basis.branch_id = $2
        AND basis.count_id = candidate."countId" AND trace.status = 'TRACE_CONFIRMED' AND basis.status = 'APPROVED'
        AND basis.movement_id = trace.movement_id AND basis.quantity_delta = candidate.delta
      LEFT JOIN erp_inventory_adjustment_valuation_reconciliation approved_reconciliation
        ON approved_reconciliation.company_id = $1 AND approved_reconciliation.branch_id = $2
        AND approved_reconciliation.count_id = candidate."countId"
        AND approved_reconciliation.basis_id = basis.id AND approved_reconciliation.status = 'APPROVED'
      LEFT JOIN erp_inventory_adjustment_official_valuation official ON official.count_id = candidate."countId"
      LEFT JOIN erp_inventory_adjustment_posting posting ON posting.count_id = official.count_id
      LEFT JOIN erp_inventory_adjustment_posting_reversal reversal ON reversal.count_id = posting.count_id
    ), selected AS (
      SELECT * FROM classified WHERE ($7::text IS NULL OR status = $7)
        AND ($11::text IS NULL OR "accountingPeriodStatus" = $11)
    ), filtered AS (
      SELECT * FROM selected WHERE ($13::text IS NULL OR "reviewStep" = $13)
    ), workflow AS (
      SELECT "reviewStep", count(*)::text AS count FROM selected GROUP BY "reviewStep"
    ), valuation_impact AS (
      SELECT "accountingPeriod" AS period, "basisCurrency" AS currency,
             count(*)::text AS "adjustmentCount",
             count("basisId")::text AS "documentedCount",
             count("approvedReconciliationId")::text AS "reconciledCount",
             coalesce(sum(-"basisValueMinor") FILTER (WHERE "basisValueMinor" < 0), 0)::text AS "shortageMinor",
             coalesce(sum("basisValueMinor") FILTER (WHERE "basisValueMinor" > 0), 0)::text AS "surplusMinor",
             coalesce(sum("basisValueMinor"), 0)::text AS "netMinor"
      FROM filtered WHERE status = 'TRACE_CONFIRMED'
      GROUP BY "accountingPeriod", "basisCurrency"
    ), page AS (
      SELECT *, to_char("approvedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
      FROM filtered WHERE $9::timestamptz IS NULL OR ("approvedAt", "countId") < ($9::timestamptz, $10::uuid)
      ORDER BY "approvedAt" DESC, "countId" DESC LIMIT $6
    ), details AS (
      SELECT page.*, evidence.movements,
             rule.evidence AS "postingRule", valuation.evidence AS "valuationBasis", reconciliation.evidence AS "valuationReconciliation"
      FROM page
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('id', approved.id, 'direction', approved.direction, 'debitAccount', approved.debit_account,
          'creditAccount', approved.credit_account, 'reviewedBy', approved.reviewed_by, 'reviewedAt', approved.reviewed_at) AS evidence
        FROM eligible_rules approved WHERE approved.id = page."ruleId"
      ) rule ON true
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(to_jsonb(movement) ORDER BY movement.id::bigint), '[]') AS movements
        FROM (SELECT mov.id::text, mov.sku, mov.occurred_at AS "occurredAt",
                     mov.on_hand_delta::text AS "onHandDelta", mov.reserved_delta::text AS "reservedDelta"
              FROM erp_stock_movement mov
              WHERE mov.company_id = $1 AND mov.branch_id = $2 AND mov.source_type = 'inventory_count' AND mov.source_id = page."countId"
              ORDER BY mov.id LIMIT 10) movement
      ) evidence
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('id', basis.id, 'countId', basis.count_id, 'movementId', basis.movement_id::text,
          'currency', basis.currency, 'unitCostMinor', basis.unit_cost_minor::text, 'quantityDelta', basis.quantity_delta::text,
          'valueDeltaMinor', basis.value_delta_minor::text, 'evidenceReference', basis.evidence_reference,
          'reason', basis.reason, 'status', basis.status, 'createdBy', basis.created_by, 'createdAt', basis.created_at,
          'reviewedBy', basis.reviewed_by, 'reviewedAt', basis.reviewed_at, 'reviewReason', basis.review_reason) AS evidence
        FROM erp_inventory_adjustment_valuation_basis basis
        WHERE basis.id = page."basisId"
      ) valuation ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('id', record.id, 'basisId', record.basis_id, 'valuationReference', record.valuation_reference,
          'movementId', record.movement_id::text, 'currency', record.currency, 'quantityDelta', record.quantity_delta::text,
          'valueDeltaMinor', record.value_delta_minor::text, 'status', record.status, 'reason', record.reason,
          'createdBy', record.created_by, 'createdAt', record.created_at,
          'reviewedBy', record.reviewed_by, 'reviewedAt', record.reviewed_at, 'reviewReason', record.review_reason) AS evidence
        FROM erp_inventory_adjustment_valuation_reconciliation record
        WHERE record.id = page."approvedReconciliationId"
      ) reconciliation ON true
    )
    SELECT zone AS "timeZone", to_char(first_day, 'YYYY-MM-DD') AS "from", to_char(last_day, 'YYYY-MM-DD') AS "to",
           (SELECT jsonb_build_object('total', count(*)::text,
             'zeroDifference', count(*) FILTER (WHERE status = 'ZERO_DIFFERENCE')::text,
             'missingMovement', count(*) FILTER (WHERE status = 'MISSING_MOVEMENT')::text,
             'traceConfirmed', count(*) FILTER (WHERE status = 'TRACE_CONFIRMED')::text,
             'divergent', count(*) FILTER (WHERE status = 'DIVERGENT')::text) FROM filtered) AS summary,
           coalesce((SELECT jsonb_agg(to_jsonb(workflow) ORDER BY "reviewStep") FROM workflow), '[]') AS workflow,
           coalesce((SELECT jsonb_agg(to_jsonb(valuation_impact) ORDER BY period, currency) FROM valuation_impact), '[]') AS "valuationImpact",
           coalesce((SELECT jsonb_agg(to_jsonb(details) - ARRAY['basisCurrency', 'basisValueMinor', 'approvedReconciliationId']
             ORDER BY "approvedAt" DESC, "countId" DESC) FROM details), '[]') AS adjustments
    FROM bounds`, [actor.companyId, actor.branchId, from ?? null, to ?? null, code || null, pageSize + 1,
    status ?? null, countId ?? null, position[0] ?? null, position[1] ?? null, periodStatus ?? null, period === undefined ? null : `${period}-01`,
    reviewStep ?? null, maxLedgerAmount.toString()]);
  if (!report) fail(404, 'Filial não encontrada no escopo do perfil.', 'INVENTORY_ADJUSTMENT_BRANCH_NOT_FOUND');
  if (countId === undefined && report.from > report.to) fail(400, 'Informe datas válidas em ordem.', 'INVALID_INVENTORY_ADJUSTMENT_FILTERS');
  const { adjustments, ...reportScope } = report;
  const page = adjustments.slice(0, pageSize);
  const truncated = adjustments.length > pageSize;
  const last = page.at(-1);
  return { ...reportScope, ...(period === undefined ? {} : { period }), ...(periodStatus === undefined ? {} : { periodStatus }),
    ...(reviewStep === undefined ? {} : { reviewStep }),
    ...(countId === undefined ? {} : { countId, from: from ?? null, to: to ?? null }),
    adjustments: page.map(({ cursorAt, ruleId, basisId, ...adjustment }) => withPostingReadiness(adjustment)), truncated,
    nextCursor: truncated ? `${last.cursorAt}|${last.countId}` : null };
}

export async function exportInventoryAdjustmentReview(db, actor, filters) {
  const report = await listInventoryAdjustmentReview(db, actor, filters);
  return { schemaVersion: 1, ...report };
}

export function validateInventoryAdjustmentScope(actor, countId) {
  requireAdjustmentAccess(actor);
  if (typeof countId !== 'string' || !validCountId.test(countId)) {
    fail(400, 'Informe uma contagem válida.', 'INVALID_INVENTORY_ADJUSTMENT_ID');
  }
}

export async function readInventoryAdjustment(db, actor, countId) {
  validateInventoryAdjustmentScope(actor, countId);
  const { adjustments: [adjustment] } = await readAdjustmentReview(db, actor, { countId, pageSize: 1 });
  if (!adjustment) fail(404, 'Contagem aprovada não encontrada nesta filial.', 'INVENTORY_ADJUSTMENT_NOT_FOUND');
  return adjustment;
}

export async function exportInventoryAdjustmentDossier(db, actor, countId) {
  return { schemaVersion: 1, adjustment: await readInventoryAdjustment(db, actor, countId) };
}

export async function readTracedAdjustment(db, actor, countId) {
  const adjustment = await readInventoryAdjustment(db, actor, countId);
  if (adjustment.status !== 'TRACE_CONFIRMED') {
    fail(409, 'A prévia exige uma diferença com movimento físico conferido.', 'INVENTORY_ADJUSTMENT_TRACE_REQUIRED');
  }
  return adjustment;
}

export async function previewInventoryAdjustmentValuation(db, actor, countId, input) {
  validateInventoryAdjustmentScope(actor, countId);
  const currency = typeof input?.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  const amount = input?.unitCostMinor;
  const unitCostMinor = Number.isSafeInteger(amount) ? String(amount) : amount;
  if (!/^[A-Z]{3}$/.test(currency) || typeof unitCostMinor !== 'string' || !validMinorAmount.test(unitCostMinor)) {
    fail(400, 'Informe a moeda e um custo unitário não negativo em unidades monetárias mínimas.', 'INVALID_INVENTORY_ADJUSTMENT_VALUATION');
  }
  const adjustment = await readTracedAdjustment(db, actor, countId);
  const quantityDelta = adjustment.expectedDelta;
  const valueDeltaMinor = (BigInt(quantityDelta) * BigInt(unitCostMinor)).toString();
  return { schemaVersion: 1, mode: 'SCENARIO', currency, unitCostMinor, quantityDelta, valueDeltaMinor, adjustment };
}

export async function previewInventoryAdjustmentPosting(db, actor, countId) {
  const adjustment = await readTracedAdjustment(db, actor, countId);
  const { period, periodStatus, rule, valuationBasis, ledgerAmount } = adjustment.postingReadiness;
  if (periodStatus !== 'OPEN') {
    fail(409, 'A prévia contábil exige uma competência existente e aberta.', 'INVENTORY_ADJUSTMENT_POSTING_PERIOD_NOT_OPEN');
  }
  if (!rule) {
    fail(409, 'A prévia contábil exige uma regra aprovada para este ajuste.', 'INVENTORY_ADJUSTMENT_POSTING_RULE_REQUIRED');
  }
  if (!valuationBasis) {
    fail(409, 'A prévia contábil exige uma base de custo documental aprovada para o movimento conferido.',
      'INVENTORY_ADJUSTMENT_POSTING_BASIS_REQUIRED');
  }

  return { schemaVersion: 1, mode: 'SCENARIO', status: 'BLOCKED',
    ...projectInventoryAdjustmentPosting({ period, rule, valuationBasis, ledgerAmount }), adjustment };
}

export function projectInventoryAdjustmentPosting({ period, rule, valuationBasis, ledgerAmount }) {
  const { currency } = valuationBasis;
  const { amountMinor } = ledgerAmount;
  const lines = amountMinor === '0' ? [] : [
    { account: rule.debitAccount, debitMinor: amountMinor, creditMinor: '0' },
    { account: rule.creditAccount, debitMinor: '0', creditMinor: amountMinor },
  ];
  return { period, currency, amountMinor, lines };
}
