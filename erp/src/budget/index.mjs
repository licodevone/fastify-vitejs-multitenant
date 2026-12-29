import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const periodPattern = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const codeFormat = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
const readRoles = ['budget_manager', 'budget_approver', 'controller', 'requester', 'approver'];
const approvalRoles = ['budget_approver'];
const usageRoles = ['budget_manager', 'budget_approver', 'controller'];
const releaseActions = new Set(['reject', 'amend', 'cancel']);
const allocationStatuses = new Set(['RESERVED', 'COMMITTED', 'RELEASED']);
const usagePageSize = 100;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta ação de orçamento.', 'BUDGET_ACCESS_DENIED');
}

function label(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_BUDGET_FIELD');
  }
  return value.trim();
}

function periodDate(value) {
  if (typeof value !== 'string' || value.length !== 7 || !periodPattern.test(value)) fail(400, 'Informe a competência no formato AAAA-MM.', 'INVALID_BUDGET_PERIOD');
  return `${value}-01`;
}

function money(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail(400, 'Informe um valor inteiro não negativo em unidades monetárias mínimas.', 'INVALID_BUDGET_AMOUNT');
  return value;
}

function validCurrency(value) {
  if (typeof value !== 'string' || value.length !== 3 || !/^[A-Z]{3}$/.test(value)) fail(400, 'Informe a moeda com três letras maiúsculas.', 'INVALID_BUDGET_CURRENCY');
  return value;
}

function validId(value, code) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(404, 'Registro orçamentário não encontrado.', code);
  return value;
}

function centerRow(row) {
  return { id: row.id, code: row.code, name: row.name, createdBy: row.created_by, createdAt: row.created_at };
}

function budgetRow(row) {
  const amountMinor = Number(row.amount_minor);
  const reservedMinor = Number(row.reserved_minor ?? 0);
  const committedMinor = Number(row.committed_minor ?? 0);
  return {
    id: row.id, costCenterId: row.cost_center_id, period: row.period_text, currency: row.currency,
    amountMinor, status: row.status, reservedMinor, committedMinor,
    availableMinor: row.status === 'APPROVED' ? amountMinor - reservedMinor - committedMinor : 0,
    createdBy: row.created_by, createdAt: row.created_at, approvedBy: row.approved_by,
    approvedAt: row.approved_at, approvalReason: row.approval_reason,
  };
}

const limitPeriod = `to_char(period, 'YYYY-MM') AS period_text`;

function normalizeCostCenterCode(value) {
  if (value === undefined) return undefined;
  const code = label(value, 'o código do centro de custo', 32).toUpperCase();
  if (!codeFormat.test(code)) fail(400, 'Informe um código de centro de custo válido.', 'INVALID_COST_CENTER_CODE');
  return code;
}

function budgetApprovalBlocker(actor, budget) {
  if (!approvalRoles.includes(actor.role)) return 'BUDGET_ACCESS_DENIED';
  if (budget.created_by === actor.id) return 'BUDGET_SEGREGATION';
  return budget.status === 'DRAFT' ? null : 'BUDGET_INVALID_STATE';
}

async function readBudgetRegistry(db, actor, { status, costCenterCode, period, currency, cursor, limit, approvalAction,
  minLimitMinor, maxLimitMinor,
} = {}) {
  authorize(actor, readRoles);
  if (approvalAction !== undefined && approvalAction !== '1') {
    fail(400, 'Use approvalAction=1 para consultar a disponibilidade da aprovação.', 'INVALID_BUDGET_APPROVAL_ACTION');
  }
  if (status !== undefined && !['DRAFT', 'APPROVED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as dotações.', 'INVALID_BUDGET_STATUS');
  }
  validateAmountRange(minLimitMinor, maxLimitMinor, 'INVALID_BUDGET_REGISTRY_AMOUNT');
  const code = normalizeCostCenterCode(costCenterCode);
  const selectedPeriod = period === undefined ? null : periodDate(period);
  const selectedCurrency = currency === undefined ? null : validCurrency(currency);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? usagePageSize;
  if (!Number.isInteger(size) || size < 1 || size > usagePageSize) {
    fail(400, 'Informe um limite de 1 a 100 dotações.', 'INVALID_BUDGET_REGISTRY_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido de dotação.', 'INVALID_BUDGET_REGISTRY_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const scope = [actor.companyId, actor.branchId];
  const budgets = await db.query(
    `WITH filtered AS NOT MATERIALIZED (
       SELECT lim.* FROM erp_budget_limit lim
       WHERE lim.company_id = $1 AND lim.branch_id = $2 AND ($3::text IS NULL OR lim.status = $3)
         AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM erp_cost_center center
           WHERE center.company_id = lim.company_id AND center.branch_id = lim.branch_id AND center.id = lim.cost_center_id AND center.code = $4))
         AND ($5::date IS NULL OR lim.period = $5) AND ($6::text IS NULL OR lim.currency = $6)
         AND ($10::numeric IS NULL OR lim.amount_minor >= $10) AND ($11::numeric IS NULL OR lim.amount_minor <= $11)
     ), anchor AS (
       SELECT period, cost_center_id, currency FROM filtered WHERE id = $7::uuid
     ), page AS (
       SELECT * FROM filtered WHERE $7::uuid IS NULL OR EXISTS (
         SELECT 1 FROM anchor WHERE filtered.period < anchor.period OR (filtered.period = anchor.period
           AND (filtered.cost_center_id, filtered.currency) > (anchor.cost_center_id, anchor.currency))
       )
       ORDER BY period DESC, cost_center_id, currency LIMIT $8
     )
     SELECT lim.*, to_char(lim.period, 'YYYY-MM') AS period_text, totals.reserved_minor, totals.committed_minor,
       meta.total, ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"
     FROM (SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
     LEFT JOIN page lim ON true
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(amount_minor) FILTER (WHERE status = 'RESERVED'), 0) AS reserved_minor,
              COALESCE(SUM(amount_minor) FILTER (WHERE status = 'COMMITTED'), 0) AS committed_minor
       FROM erp_purchase_budget_allocation WHERE budget_id = lim.id AND status IN ('RESERVED', 'COMMITTED')
     ) totals ON lim.id IS NOT NULL
     ORDER BY lim.period DESC, lim.cost_center_id, lim.currency`, [
      ...scope, status ?? null, code ?? null, selectedPeriod, selectedCurrency, cursor ?? null, paged ? size + 1 : size, paged,
      minLimitMinor ?? null, maxLimitMinor ?? null,
    ],
  );
  if (!budgets.rows[0].cursorFound) fail(400, 'Use um cursor do recorte de dotações consultado.', 'INVALID_BUDGET_REGISTRY_CURSOR');
  const page = budgets.rows[0].id ? budgets.rows.slice(0, size).map(row => {
    const budget = budgetRow(row);
    if (approvalAction === '1') {
      const blocker = budgetApprovalBlocker(actor, row);
      budget.approvalAction = { allowed: blocker === null, blocker };
    }
    return budget;
  }) : [];
  const centers = await db.query(
    `(SELECT * FROM erp_cost_center WHERE company_id = $1 AND branch_id = $2
       AND ($3::text IS NULL OR code = $3) ORDER BY code LIMIT 100)
     UNION (SELECT * FROM erp_cost_center WHERE company_id = $1 AND branch_id = $2 AND id = ANY($4::uuid[]))
     ORDER BY code`, [...scope, code ?? null, paged ? page.map(row => row.costCenterId) : []],
  );
  const filters = Object.fromEntries(Object.entries({ status, costCenterCode: code, period, currency, approvalAction, minLimitMinor, maxLimitMinor,
    cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined));
  return { filters, registry: { centers: centers.rows.map(centerRow), budgets: page,
    ...(paged ? { total: budgets.rows[0].total, nextCursor: budgets.rows.length > size ? page.at(-1).id : null } : {}) } };
}

export async function listBudgetRegistry(db, actor, selection) {
  return (await readBudgetRegistry(db, actor, selection)).registry;
}

export async function exportBudgetRegistry(db, actor, selection) {
  const { filters, registry } = await readBudgetRegistry(db, actor, selection);
  return { schemaVersion: 1, ...(Object.keys(filters).length ? { filters } : {}), ...registry };
}

function budgetUsageCtes(mode = 'allocation') {
  const budgetSelection = mode === 'period'
    ? "lim.period IN ($3::date, $7::date) AND lim.status = 'APPROVED' AND ($4::text IS NULL OR lim.currency = $4) AND ($5::text IS NULL OR center.code = $5)"
    : 'lim.id = $3';
  const selection = mode === 'revision' ? 'AND allocation.purchase_id = $4 AND allocation.revision = $5' : '';
  return `
    WITH budget AS (
      SELECT lim.*, center.code AS center_code, center.name AS center_name
      FROM erp_budget_limit lim
      JOIN erp_cost_center center ON (center.company_id, center.branch_id, center.id)
        = (lim.company_id, lim.branch_id, lim.cost_center_id)
      WHERE lim.company_id = $1 AND lim.branch_id = $2 AND ${budgetSelection}
    ), links AS (
      SELECT budget.id AS budget_id, allocation.purchase_id, allocation.revision, allocation.status, allocation.amount_minor, purchase.snapshot,
        allocation.reserved_by, allocation.reserved_at, allocation.committed_by, allocation.committed_at,
        allocation.released_by, allocation.released_at, allocation.release_action,
        CASE WHEN allocation.status <> 'RELEASED' THEN COALESCE(
          (purchase.snapshot->>'revision') = allocation.revision::text
          AND purchase.snapshot->>'currency' = budget.currency
          AND purchase.snapshot#>>'{budget,costCenterId}' = budget.cost_center_id::text
          AND purchase.snapshot#>>'{budget,period}' = to_char(budget.period, 'YYYY-MM')
          AND purchase.snapshot->>'totalMinor' = allocation.amount_minor::text, false)
        END AS source_matches
      FROM budget
      JOIN erp_purchase_budget_allocation allocation ON (allocation.company_id, allocation.branch_id, allocation.budget_id)
        = (budget.company_id, budget.branch_id, budget.id)
      LEFT JOIN erp_purchase purchase ON (purchase.company_id, purchase.branch_id, purchase.id)
        = (allocation.company_id, allocation.branch_id, allocation.purchase_id)
      WHERE budget.status = 'APPROVED' ${selection}
    ), usage AS (
      SELECT link.budget_id, link.purchase_id, link.revision, link.status, link.amount_minor, link.source_matches,
        link.reserved_by, link.reserved_at, link.committed_by, link.committed_at,
        link.released_by, link.released_at, link.release_action,
        invoices.invoiced, invoices.blocked, payments.paid,
        invoices.invoiced - payments.paid AS open_payable,
        CASE WHEN link.status = 'COMMITTED' AND link.source_matches THEN invoices.invoiced - link.amount_minor
             ELSE 0 END AS variance
      FROM links link
      CROSS JOIN LATERAL (
        SELECT coalesce(sum((invoice->>'totalMinor')::numeric) FILTER (
          WHERE invoice->>'status' IN ('OPEN', 'PARTIALLY_PAID', 'PAID') AND invoice->>'journalId' IS NOT NULL), 0) AS invoiced,
          coalesce(sum((invoice->>'totalMinor')::numeric) FILTER (WHERE invoice->>'status' = 'BLOCKED'), 0) AS blocked
        FROM jsonb_array_elements(CASE WHEN link.status = 'COMMITTED' AND link.source_matches
          THEN coalesce(link.snapshot->'invoices', '[]'::jsonb) ELSE '[]'::jsonb END) invoice
      ) invoices
      CROSS JOIN LATERAL (
        SELECT coalesce(sum((payment->>'amountMinor')::numeric), 0) AS paid
        FROM jsonb_array_elements(CASE WHEN link.status = 'COMMITTED' AND link.source_matches
          THEN coalesce(link.snapshot->'payments', '[]'::jsonb) ELSE '[]'::jsonb END) payment
        WHERE payment->>'status' IN ('RECORDED', 'RECONCILED') AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(coalesce(link.snapshot->'invoices', '[]'::jsonb)) invoice
          WHERE invoice->>'id' = payment->>'invoiceId' AND invoice->>'journalId' IS NOT NULL
            AND invoice->>'status' IN ('OPEN', 'PARTIALLY_PAID', 'PAID'))
      ) payments
    )`;
}

function compareBudgetTotals(currentRows, referenceRows) {
  const keyFor = ({ currency, costCenterCode }) => JSON.stringify([currency, costCenterCode ?? null]);
  const current = new Map(currentRows.map(row => [keyFor(row), row]));
  const reference = new Map(referenceRows.map(row => [keyFor(row), row]));
  return [...new Set([...current.keys(), ...reference.keys()])].sort().map(key => {
    const currentRow = current.get(key);
    const referenceRow = reference.get(key);
    const { currency, costCenterCode, costCenterName, ...totals } = currentRow ?? referenceRow;
    const differences = Object.keys(totals).map(field => [field,
      (BigInt(currentRow?.[field] ?? '0') - BigInt(referenceRow?.[field] ?? '0')).toString()]);
    return { currency, ...(costCenterCode === undefined ? {} : { costCenterCode, costCenterName }), ...Object.fromEntries(differences) };
  });
}

export async function getBudgetPeriodUsage(db, actor, { period, currency, costCenterCode, byCenter, compareTo } = {}) {
  authorize(actor, usageRoles);
  const date = periodDate(period);
  const referenceDate = compareTo === undefined ? null : periodDate(compareTo);
  if (referenceDate && referenceDate >= date) {
    fail(400, 'Escolha uma competência de referência anterior à consultada.', 'INVALID_BUDGET_COMPARISON_PERIOD');
  }
  const selectedCurrency = currency === undefined ? null : validCurrency(currency);
  const code = normalizeCostCenterCode(costCenterCode);
  if (byCenter !== undefined && byCenter !== '1') {
    fail(400, 'Use byCenter=1 para detalhar a execução por centro de custo.', 'INVALID_BUDGET_PERIOD_DETAIL');
  }
  const { rows } = await db.query(`${budgetUsageCtes('period')}, execution AS (
    SELECT usage.budget_id,
      sum(usage.amount_minor) FILTER (WHERE usage.status = 'RESERVED') AS reserved,
      sum(usage.amount_minor) FILTER (WHERE usage.status = 'COMMITTED') AS committed,
      sum(usage.amount_minor) FILTER (WHERE usage.status = 'RELEASED') AS released,
      sum(usage.invoiced) AS invoiced, sum(usage.paid) AS paid,
      sum(usage.open_payable) AS open_payable, sum(usage.blocked) AS blocked,
      count(*) FILTER (WHERE usage.source_matches IS FALSE) AS mismatches
    FROM usage GROUP BY usage.budget_id
  ), totals AS (
    SELECT budget.period, currency, center_code, center_name, count(*) AS budget_count, sum(amount_minor) AS approved,
      sum(reserved) AS reserved, sum(committed) AS committed, sum(released) AS released, sum(invoiced) AS invoiced,
      sum(paid) AS paid, sum(open_payable) AS open_payable, sum(blocked) AS blocked, sum(mismatches) AS mismatches
    FROM budget LEFT JOIN execution ON execution.budget_id = budget.id
    GROUP BY budget.period, currency, GROUPING SETS ((), (center_code, center_name))
    HAVING GROUPING(center_code) = 1 OR $6::boolean
  )
  SELECT to_char(period, 'YYYY-MM') AS "budgetPeriod", currency, center_code AS "costCenterCode", center_name AS "costCenterName",
    budget_count::text AS "budgetCount", approved::text AS "approvedMinor",
    coalesce(reserved, 0)::text AS "reservedMinor", coalesce(committed, 0)::text AS "committedMinor",
    (approved - coalesce(reserved, 0) - coalesce(committed, 0))::text AS "availableMinor",
    coalesce(released, 0)::text AS "releasedMinor", coalesce(invoiced, 0)::text AS "invoicedMinor",
    coalesce(paid, 0)::text AS "paidMinor", coalesce(open_payable, 0)::text AS "openPayableMinor",
    coalesce(blocked, 0)::text AS "blockedInvoiceMinor", coalesce(mismatches, 0)::text AS "mismatchCount"
  FROM totals ORDER BY period, currency, center_code`,
  [actor.companyId, actor.branchId, date, selectedCurrency, code ?? null, byCenter === '1', referenceDate]);
  const currencyTotals = month => rows.filter(row => row.budgetPeriod === month && row.costCenterCode === null)
    .map(({ budgetPeriod: _period, costCenterCode: _code, costCenterName: _name, ...values }) => values);
  const centerTotals = month => rows.filter(row => row.budgetPeriod === month && row.costCenterCode !== null)
    .map(({ budgetPeriod: _period, ...center }) => center);
  const currencies = currencyTotals(period);
  const referenceCurrencies = currencyTotals(compareTo);
  const centers = byCenter === '1' ? centerTotals(period) : undefined;
  const referenceCenters = centers && referenceDate ? centerTotals(compareTo) : undefined;
  return { period, currency: selectedCurrency, currencies, ...(code === undefined ? {} : { costCenterCode: code }),
    ...(centers === undefined ? {} : { centers }),
    ...(referenceDate ? { comparison: { period: compareTo, currencies: referenceCurrencies,
      differences: compareBudgetTotals(currencies, referenceCurrencies),
      ...(referenceCenters === undefined ? {} : { centers: referenceCenters, centerDifferences: compareBudgetTotals(centers, referenceCenters) }),
    } } : {}) };
}

const usageBudget = `jsonb_build_object('id', budget.id, 'costCenterId', budget.cost_center_id, 'costCenterCode', budget.center_code,
  'costCenterName', budget.center_name, 'period', to_char(budget.period, 'YYYY-MM'),
  'currency', budget.currency, 'amountMinor', budget.amount_minor::text)`;

const usageDetail = `jsonb_build_object('purchaseId', detail.purchase_id, 'revision', detail.revision,
  'status', detail.status, 'amountMinor', detail.amount_minor::text, 'sourceMatches', detail.source_matches,
  'invoicedMinor', detail.invoiced::text, 'paidMinor', detail.paid::text, 'openPayableMinor', detail.open_payable::text,
  'blockedInvoiceMinor', detail.blocked::text, 'varianceMinor', detail.variance::text)`;

function assertApprovedBudget(report) {
  if (!report) fail(404, 'Orçamento não encontrado na filial.', 'BUDGET_NOT_FOUND');
  if (report.status !== 'APPROVED') fail(409, 'A conferência exige um orçamento aprovado.', 'BUDGET_NOT_APPROVED');
}

function validateAmountRange(min, max, errorCode) {
  for (const bound of [min, max]) {
    if (bound !== undefined && (typeof bound !== 'string' || !/^(0|[1-9][0-9]{0,29})$/.test(bound) || bound.trim() !== bound)) {
      fail(400, 'Informe valores inteiros de até 30 dígitos em unidades monetárias mínimas.', errorCode);
    }
  }
  if (min !== undefined && max !== undefined && BigInt(min) > BigInt(max)) {
    fail(400, 'O valor mínimo deve ser menor ou igual ao máximo.', errorCode);
  }
}

export async function getBudgetInvoiceLedgerEvidence(db, actor, budgetId, {
  exceptionStatus, cursor, limit, expenseDetails, minInvoiceMinor, maxInvoiceMinor,
} = {}) {
  authorize(actor, usageRoles);
  const id = validId(budgetId, 'BUDGET_NOT_FOUND');
  if (exceptionStatus !== undefined && !['MISSING', 'MISMATCH'].includes(exceptionStatus)) {
    fail(400, 'Informe uma situação válida de pendência contábil.', 'INVALID_BUDGET_INVOICE_EXCEPTION_STATUS');
  }
  validateAmountRange(minInvoiceMinor, maxInvoiceMinor, 'INVALID_BUDGET_INVOICE_EXCEPTION_AMOUNT');
  if (expenseDetails !== undefined && expenseDetails !== '1') {
    fail(400, 'Use expenseDetails=1 para consultar as despesas conferidas.', 'INVALID_BUDGET_EXPENSE_DETAILS');
  }
  const size = limit === undefined ? usagePageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > usagePageSize) {
    fail(400, 'Informe um limite de 1 a 100 pendências.', 'INVALID_BUDGET_INVOICE_EXCEPTION_LIMIT');
  }
  const afterPurchase = typeof cursor === 'string' ? cursor.slice(0, 36) : '';
  const afterInvoice = typeof cursor === 'string' ? cursor.slice(37) : '';
  if (cursor !== undefined && (!uuid.test(afterPurchase) || cursor[36] !== '/' || !afterInvoice || afterInvoice.length > 120 || afterInvoice.includes('\0'))) {
    fail(400, 'Informe um cursor válido para as pendências de notas.', 'INVALID_BUDGET_INVOICE_EXCEPTION_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined || exceptionStatus !== undefined ||
    minInvoiceMinor !== undefined || maxInvoiceMinor !== undefined;
  const { rows: [report] } = await db.query(`${budgetUsageCtes()}, invoices AS (
    SELECT link.purchase_id, link.revision, invoice->>'id' AS invoice_id, invoice->>'journalId' AS journal_id,
      (invoice->>'totalMinor')::numeric AS expected_minor, source.lines AS expected_lines
    FROM links link CROSS JOIN LATERAL jsonb_array_elements(link.snapshot->'invoices') invoice
    LEFT JOIN LATERAL (
      SELECT ARRAY(SELECT jsonb_build_array(item.number, item.value->>'account',
        item.value->>'debitMinor', item.value->>'creditMinor')
        FROM jsonb_array_elements(journal.value->'lines') WITH ORDINALITY item(value, number) ORDER BY item.number) AS lines
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(link.snapshot->'journal') = 'array'
        THEN link.snapshot->'journal' ELSE '[]'::jsonb END) WITH ORDINALITY journal(value, position)
      WHERE journal.value->>'id' = invoice->>'journalId' AND jsonb_typeof(journal.value->'lines') = 'array'
      ORDER BY journal.position LIMIT 1
    ) source ON true
    WHERE link.status = 'COMMITTED' AND link.source_matches
      AND invoice->>'status' IN ('OPEN', 'PARTIALLY_PAID', 'PAID')
  ), evidence AS (
    SELECT invoices.*, entry.id AS ledger_id, entry.period,
      CASE WHEN entry.id IS NULL THEN 'NOT_POSTED'
        WHEN expected_lines IS NULL THEN 'UNAVAILABLE'
        WHEN expected_lines IS DISTINCT FROM lines.posted THEN 'MISMATCH' ELSE 'MATCHED' END AS line_status,
      CASE WHEN entry.id IS NULL THEN 'MISSING'
        WHEN entry.currency <> budget.currency OR entry.source_type <> 'invoice' OR entry.source_reference IS DISTINCT FROM invoice_id
          OR lines.payable IS DISTINCT FROM expected_minor OR lines.debit IS DISTINCT FROM lines.credit OR lines.line_count < 2
          OR (expected_lines IS NOT NULL AND expected_lines IS DISTINCT FROM lines.posted)
        THEN 'MISMATCH' ELSE 'MATCHED' END AS status
    FROM invoices CROSS JOIN budget LEFT JOIN erp_ledger_entry entry
      ON (entry.company_id, entry.branch_id, entry.document_id, entry.source_entry_id) =
        (budget.company_id, budget.branch_id, invoices.purchase_id, invoices.journal_id)
      AND entry.module = 'purchase' AND entry.reversal_of IS NULL
      AND NOT EXISTS (SELECT 1 FROM erp_ledger_entry reversal
        WHERE (reversal.company_id, reversal.branch_id, reversal.document_id, reversal.module, reversal.reversal_of) =
          (entry.company_id, entry.branch_id, entry.document_id, entry.module, entry.source_entry_id))
    LEFT JOIN LATERAL (
      SELECT sum(line.credit_minor - line.debit_minor) FILTER (WHERE line.account = 'ACCOUNTS_PAYABLE') AS payable,
        sum(line.debit_minor) AS debit, sum(line.credit_minor) AS credit, count(*) AS line_count,
        array_agg(jsonb_build_array(line.line_number, line.account, line.debit_minor::text, line.credit_minor::text)
          ORDER BY line.line_number) AS posted
      FROM erp_ledger_line line WHERE line.entry_id = entry.id
    ) lines ON true
  ), groups AS (
    SELECT status, count(*)::text AS count, sum(expected_minor)::text AS "invoiceMinor" FROM evidence GROUP BY status
  ), line_groups AS (
    SELECT line_status AS status, count(*)::text AS count FROM evidence GROUP BY line_status
  ), balances AS (
    SELECT to_char(evidence.period, 'YYYY-MM') AS period, line.account, sum(line.debit_minor)::text AS "debitMinor",
      sum(line.credit_minor)::text AS "creditMinor", sum(line.debit_minor - line.credit_minor)::text AS "netMinor"
    FROM evidence JOIN erp_ledger_line line ON line.entry_id = evidence.ledger_id
    WHERE evidence.status = 'MATCHED' GROUP BY evidence.period, line.account
  ), expenses AS (
    SELECT to_char(evidence.period, 'YYYY-MM') AS period, line.account, count(DISTINCT evidence.ledger_id)::text AS "invoiceCount",
      sum(line.debit_minor)::text AS "debitMinor", sum(line.credit_minor)::text AS "creditMinor",
      sum(line.debit_minor - line.credit_minor)::text AS "netMinor"
    FROM evidence JOIN erp_ledger_line line ON line.entry_id = evidence.ledger_id
    JOIN erp_chart_account chart ON chart.company_id = $1 AND chart.code = line.account
    WHERE evidence.status = 'MATCHED' AND evidence.line_status = 'MATCHED' AND chart.type = 'EXPENSE'
    GROUP BY evidence.period, line.account
  ), filtered_exceptions AS (
    SELECT * FROM evidence WHERE status <> 'MATCHED' AND ($4::text IS NULL OR status = $4)
      AND ($10::numeric IS NULL OR expected_minor >= $10)
      AND ($11::numeric IS NULL OR expected_minor <= $11)
  ), exception_page AS (
    SELECT * FROM filtered_exceptions
    WHERE ($5::uuid IS NULL OR (purchase_id, invoice_id COLLATE "C") > ($5, $6::text COLLATE "C"))
    ORDER BY purchase_id, invoice_id COLLATE "C" LIMIT $7
  )
  SELECT budget.status, ${usageBudget} AS budget,
    (SELECT count(*)::text FROM links WHERE status = 'COMMITTED' AND NOT source_matches) AS "unverifiedPurchaseCount",
    ARRAY(SELECT to_jsonb(groups) FROM groups ORDER BY status) AS summary,
    ARRAY(SELECT to_jsonb(line_groups) FROM line_groups ORDER BY status) AS "lineVerification",
    ARRAY(SELECT to_jsonb(balances) FROM balances ORDER BY period, account) AS balances,
    CASE WHEN $9::boolean THEN jsonb_build_object(
      'balances', ARRAY(SELECT to_jsonb(expenses) FROM expenses ORDER BY period, account),
      'unavailableSourceCount', (SELECT count(*)::text FROM evidence WHERE status = 'MATCHED' AND line_status = 'UNAVAILABLE')
    ) END AS "expenseEvidence",
    ARRAY(SELECT jsonb_build_object('purchaseId', purchase_id, 'revision', revision, 'invoiceId', invoice_id,
      'invoiceMinor', expected_minor::text, 'ledgerEntryId', ledger_id::text, 'status', status, 'lineStatus', line_status)
      FROM exception_page ORDER BY purchase_id, invoice_id COLLATE "C") AS exceptions,
    CASE WHEN $8::boolean THEN (SELECT count(*)::text FROM filtered_exceptions) END AS "filteredCount",
    ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM invoices WHERE purchase_id = $5 AND invoice_id = $6)) AS "cursorFound"
  FROM budget`, [actor.companyId, actor.branchId, id, exceptionStatus ?? null, afterPurchase || null, afterInvoice || null, size + 1, paged,
    expenseDetails === '1', minInvoiceMinor ?? null, maxInvoiceMinor ?? null]);
  assertApprovedBudget(report);
  if (!report.cursorFound) fail(400, 'Use um cursor desta dotação.', 'INVALID_BUDGET_INVOICE_EXCEPTION_CURSOR');
  const { status, cursorFound, filteredCount, expenseEvidence, exceptions: candidates, ...evidence } = report;
  const exceptions = candidates.slice(0, size);
  const truncated = candidates.length > size;
  const last = exceptions.at(-1);
  return { schemaVersion: 1, ...evidence, exceptions, truncated, ...(expenseEvidence && { expenseEvidence }),
    ...(paged ? { filteredCount, nextCursor: truncated ? `${last.purchaseId}/${last.invoiceId}` : null,
      filters: { exceptionStatus: exceptionStatus ?? null, cursor: cursor === undefined ? null : `${afterPurchase.toLowerCase()}/${afterInvoice}`, limit: size,
        ...(minInvoiceMinor !== undefined && { minInvoiceMinor }), ...(maxInvoiceMinor !== undefined && { maxInvoiceMinor }) } } : {}) };
}

async function readBudgetUsage(db, actor, budgetId, {
  status, purchaseId, sourceStatus, cursor, limit, filteredSummary, minAmountMinor, maxAmountMinor,
} = {}) {
  authorize(actor, usageRoles);
  const id = validId(budgetId, 'BUDGET_NOT_FOUND');
  if (status !== undefined && !allocationStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a alocação orçamentária.', 'INVALID_BUDGET_USAGE_STATUS');
  }
  if (purchaseId !== undefined && (typeof purchaseId !== 'string' || purchaseId.length !== 36 || !uuid.test(purchaseId))) {
    fail(400, 'Informe o UUID completo da compra.', 'INVALID_BUDGET_USAGE_PURCHASE');
  }
  if (sourceStatus !== undefined && !['MATCHED', 'DIVERGENT', 'NOT_APPLICABLE'].includes(sourceStatus)) {
    fail(400, 'Informe uma situação válida para o vínculo de origem.', 'INVALID_BUDGET_USAGE_SOURCE_STATUS');
  }
  if (filteredSummary !== undefined && filteredSummary !== '1') {
    fail(400, 'Use filteredSummary=1 para consultar os totais das alocações filtradas.', 'INVALID_BUDGET_USAGE_FILTERED_SUMMARY');
  }
  validateAmountRange(minAmountMinor, maxAmountMinor, 'INVALID_BUDGET_USAGE_AMOUNT');
  const size = limit === undefined ? usagePageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > usagePageSize) {
    fail(400, 'Informe um limite entre 1 e 100 revisões.', 'INVALID_BUDGET_USAGE_LIMIT');
  }
  const parts = typeof cursor === 'string' ? cursor.split('/') : [];
  const [afterPurchase, afterRevision] = parts;
  if (cursor !== undefined && (parts.length !== 2 || afterPurchase.length !== 36 || !uuid.test(afterPurchase)
    || !/^[1-9]\d{0,9}$/.test(afterRevision) || Number(afterRevision) > 2147483647 || afterRevision.trim() !== afterRevision)) {
    fail(400, 'Informe um cursor válido para a execução orçamentária.', 'INVALID_BUDGET_USAGE_CURSOR');
  }
  const { rows: [report] } = await db.query(`${budgetUsageCtes()}, totals AS (
      SELECT coalesce(sum(amount_minor) FILTER (WHERE status = 'RESERVED'), 0) AS reserved,
        coalesce(sum(amount_minor) FILTER (WHERE status = 'COMMITTED'), 0) AS committed,
        coalesce(sum(amount_minor) FILTER (WHERE status = 'RELEASED'), 0) AS released,
        coalesce(sum(invoiced), 0) AS invoiced, coalesce(sum(paid), 0) AS paid,
        coalesce(sum(open_payable), 0) AS open_payable, coalesce(sum(blocked), 0) AS blocked,
        coalesce(sum(variance), 0) AS variance, count(*)::integer AS allocation_count,
        (count(*) FILTER (WHERE source_matches IS FALSE))::integer AS mismatch_count
      FROM usage
    ), selected AS NOT MATERIALIZED (
      SELECT * FROM usage WHERE ($4::text IS NULL OR status = $4) AND ($8::uuid IS NULL OR purchase_id = $8)
        AND ($9::text IS NULL OR CASE WHEN source_matches IS TRUE THEN 'MATCHED'
          WHEN source_matches IS FALSE THEN 'DIVERGENT' ELSE 'NOT_APPLICABLE' END = $9)
        AND ($11::numeric IS NULL OR amount_minor >= $11)
        AND ($12::numeric IS NULL OR amount_minor <= $12)
    ), selected_totals AS (
      SELECT status, count(*)::text AS "allocationCount", sum(amount_minor)::text AS "amountMinor",
        count(*) FILTER (WHERE source_matches IS FALSE)::text AS "mismatchCount"
      FROM selected WHERE $10::boolean GROUP BY status
    )
    SELECT budget.status,
      ${usageBudget} AS budget,
      jsonb_build_object('reservedMinor', totals.reserved::text, 'committedMinor', totals.committed::text,
        'releasedMinor', totals.released::text, 'availableMinor', (budget.amount_minor - totals.reserved - totals.committed)::text,
        'invoicedMinor', totals.invoiced::text, 'paidMinor', totals.paid::text, 'openPayableMinor', totals.open_payable::text,
        'blockedInvoiceMinor', totals.blocked::text, 'varianceMinor', totals.variance::text,
        'allocationCount', totals.allocation_count, 'mismatchCount', totals.mismatch_count) AS totals,
      coalesce((SELECT jsonb_agg(${usageDetail}
        ORDER BY detail.purchase_id, detail.revision DESC)
        FROM (SELECT * FROM selected WHERE ($5::uuid IS NULL OR purchase_id > $5 OR (purchase_id = $5 AND revision < $6::integer))
          ORDER BY purchase_id, revision DESC LIMIT $7) detail), '[]'::jsonb) AS allocations,
      CASE WHEN $8::uuid IS NOT NULL OR $9::text IS NOT NULL OR $10::boolean OR $11::numeric IS NOT NULL OR $12::numeric IS NOT NULL
        THEN (SELECT count(*)::text FROM selected) END AS "filteredCount",
      CASE WHEN $10::boolean THEN ARRAY(SELECT to_jsonb(selected_totals) FROM selected_totals ORDER BY status) END AS "filteredSummary"
    FROM budget CROSS JOIN totals`, [actor.companyId, actor.branchId, id, status ?? null, afterPurchase ?? null,
    afterRevision ?? null, size + 1, purchaseId ?? null, sourceStatus ?? null, filteredSummary === '1',
    minAmountMinor ?? null, maxAmountMinor ?? null]);
  assertApprovedBudget(report);
  const { budget, totals } = report;
  const allocations = report.allocations.slice(0, size);
  const truncated = report.allocations.length > size;
  const last = allocations.at(-1);
  const filters = Object.fromEntries(Object.entries({ status, purchaseId: purchaseId?.toLowerCase(), sourceStatus, filteredSummary,
    minAmountMinor, maxAmountMinor,
    cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size })
    .filter(([, value]) => value !== undefined));
  return { filters, report: { budget, totals, allocations, truncated,
    ...(report.filteredCount === null ? {} : { filteredCount: report.filteredCount }),
    ...(filteredSummary === undefined ? {} : { filteredSummary: report.filteredSummary }),
    ...(truncated ? { nextCursor: `${last.purchaseId}/${last.revision}` } : {}) } };
}

export async function getBudgetUsage(db, actor, budgetId, selection) {
  return (await readBudgetUsage(db, actor, budgetId, selection)).report;
}

export async function exportBudgetUsage(db, actor, budgetId, selection) {
  const { filters, report } = await readBudgetUsage(db, actor, budgetId, selection);
  return { schemaVersion: 1, ...(Object.keys(filters).length ? { filters } : {}), ...report };
}

export async function getBudgetAllocationDossier(db, actor, budgetId, purchaseId, revision) {
  authorize(actor, usageRoles);
  const id = validId(budgetId, 'BUDGET_NOT_FOUND');
  const purchase = validId(purchaseId, 'BUDGET_ALLOCATION_NOT_FOUND');
  const revisionNumber = Number(revision);
  if (!Number.isInteger(revisionNumber) || revisionNumber < 1 || revisionNumber > 2147483647 || String(revisionNumber) !== String(revision)) {
    fail(400, 'Informe uma revisão inteira positiva.', 'INVALID_BUDGET_ALLOCATION_REVISION');
  }
  const { rows: [report] } = await db.query(`${budgetUsageCtes('revision')}
    SELECT budget.status, ${usageBudget} AS budget,
      CASE WHEN detail.purchase_id IS NOT NULL THEN ${usageDetail} || jsonb_build_object(
        'reservedBy', detail.reserved_by, 'reservedAt', detail.reserved_at,
        'committedBy', detail.committed_by, 'committedAt', detail.committed_at,
        'releasedBy', detail.released_by, 'releasedAt', detail.released_at, 'releaseAction', detail.release_action
      ) END AS allocation
    FROM budget LEFT JOIN usage detail ON true`, [actor.companyId, actor.branchId, id, purchase, revisionNumber]);
  assertApprovedBudget(report);
  if (!report.allocation) fail(404, 'Alocação de compra não encontrada nesta dotação.', 'BUDGET_ALLOCATION_NOT_FOUND');
  return { budget: report.budget, allocation: report.allocation };
}

export async function exportBudgetAllocationDossier(db, actor, budgetId, purchaseId, revision) {
  return { schemaVersion: 1, ...await getBudgetAllocationDossier(db, actor, budgetId, purchaseId, revision) };
}

export async function createCostCenter(client, actor, { code, name }) {
  authorize(actor, ['budget_manager']);
  if (typeof code !== 'string' || !codeFormat.test(code)) fail(400, 'Informe um código de centro de custo válido.', 'INVALID_COST_CENTER_CODE');
  const { rows: [center] } = await client.query(
    `INSERT INTO erp_cost_center (id, company_id, branch_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (company_id, branch_id, code) DO NOTHING RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, code, label(name, 'o nome', 120), actor.id],
  );
  if (!center) fail(409, 'Já existe um centro de custo com esse código na filial.', 'DUPLICATE_COST_CENTER');
  return centerRow(center);
}

export async function createBudget(client, actor, { costCenterId, period, currency = 'BRL', amountMinor }) {
  authorize(actor, ['budget_manager']);
  const scope = [actor.companyId, actor.branchId, validId(costCenterId, 'COST_CENTER_NOT_FOUND')];
  const center = await client.query('SELECT id FROM erp_cost_center WHERE company_id = $1 AND branch_id = $2 AND id = $3', scope);
  if (!center.rowCount) fail(404, 'Centro de custo não encontrado na filial.', 'COST_CENTER_NOT_FOUND');
  const { rows: [budget] } = await client.query(
    `INSERT INTO erp_budget_limit (id, company_id, branch_id, cost_center_id, period, currency, amount_minor, status, created_by)
     VALUES ($4, $1, $2, $3, $5, $6, $7, 'DRAFT', $8)
     ON CONFLICT (company_id, branch_id, cost_center_id, period, currency) DO NOTHING RETURNING *, ${limitPeriod}`,
    [...scope, randomUUID(), periodDate(period), validCurrency(currency), money(amountMinor), actor.id],
  );
  if (!budget) fail(409, 'Já existe orçamento para o centro, competência e moeda.', 'DUPLICATE_BUDGET');
  return budgetRow(budget);
}

export async function approveBudget(client, actor, id, { reason }) {
  authorize(actor, approvalRoles);
  const justification = label(reason, 'a justificativa', 400);
  const scope = [actor.companyId, actor.branchId, validId(id, 'BUDGET_NOT_FOUND')];
  const { rows: [budget] } = await client.query(
    'SELECT created_by, status FROM erp_budget_limit WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!budget) fail(404, 'Orçamento não encontrado na filial.', 'BUDGET_NOT_FOUND');
  const blocker = budgetApprovalBlocker(actor, budget);
  if (blocker === 'BUDGET_SEGREGATION') fail(403, 'O autor não pode aprovar o próprio orçamento.', blocker);
  if (blocker === 'BUDGET_INVALID_STATE') fail(409, 'O orçamento já foi aprovado.', blocker);
  const { rows: [approved] } = await client.query(
    `UPDATE erp_budget_limit SET status = 'APPROVED', approved_by = $4, approved_at = clock_timestamp(), approval_reason = $5
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *, ${limitPeriod}`, [...scope, actor.id, justification],
  );
  return budgetRow(approved);
}

async function findLimit(client, actor, link, currency, lock = false) {
  if (!link || Array.isArray(link) || typeof link !== 'object' || Object.keys(link).some(key => !['costCenterId', 'period'].includes(key))) {
    fail(400, 'Informe centro de custo e competência do orçamento.', 'INVALID_PURCHASE_BUDGET');
  }
  const { rows: [budget] } = await client.query(
    `SELECT id, amount_minor, status FROM erp_budget_limit
     WHERE company_id = $1 AND branch_id = $2 AND cost_center_id = $3 AND period = $4 AND currency = $5
     ${lock ? 'FOR UPDATE' : ''}`,
    [actor.companyId, actor.branchId, validId(link.costCenterId, 'COST_CENTER_NOT_FOUND'), periodDate(link.period), validCurrency(currency)],
  );
  if (!budget) fail(404, 'Orçamento não encontrado para centro, competência e moeda do pedido.', 'BUDGET_NOT_FOUND');
  return budget;
}

async function reserve(client, actor, purchase) {
  const budget = await findLimit(client, actor, purchase.budget, purchase.currency, true);
  if (budget.status !== 'APPROVED') fail(409, 'O orçamento precisa ser aprovado antes de reservar.', 'BUDGET_NOT_APPROVED');
  const { rows: [{ used }] } = await client.query(
    `SELECT COALESCE(SUM(amount_minor), 0)::text AS used FROM erp_purchase_budget_allocation
     WHERE budget_id = $1 AND status IN ('RESERVED', 'COMMITTED')`, [budget.id],
  );
  const amount = money(purchase.totalMinor);
  if (BigInt(used) + BigInt(amount) > BigInt(budget.amount_minor)) {
    fail(409, 'O saldo orçamentário do centro não cobre o valor do pedido.', 'BUDGET_LIMIT_EXCEEDED');
  }
  await client.query(
    `INSERT INTO erp_purchase_budget_allocation (purchase_id, revision, company_id, branch_id, budget_id, amount_minor, status, reserved_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'RESERVED', $7)`,
    [purchase.id, purchase.revision, actor.companyId, actor.branchId, budget.id, amount, actor.id],
  );
}

async function changeAllocation(client, actor, previous, action) {
  const scope = [actor.companyId, actor.branchId, previous.id, previous.revision];
  const { rows: [allocation] } = await client.query(
    `SELECT allocation.status, allocation.amount_minor FROM erp_purchase_budget_allocation allocation
     JOIN erp_budget_limit budget ON budget.id = allocation.budget_id AND budget.company_id = allocation.company_id
       AND budget.branch_id = allocation.branch_id
     WHERE allocation.company_id = $1 AND allocation.branch_id = $2 AND allocation.purchase_id = $3
       AND allocation.revision = $4 FOR UPDATE OF budget`, scope,
  );
  if (action === 'approve') {
    if (allocation?.status !== 'RESERVED' || Number(allocation.amount_minor) !== previous.totalMinor) {
      fail(409, 'A revisão do pedido não tem reserva orçamentária correspondente.', 'PURCHASE_BUDGET_RESERVATION_REQUIRED');
    }
    await client.query(
      `UPDATE erp_purchase_budget_allocation SET status = 'COMMITTED', committed_by = $5, committed_at = clock_timestamp()
       WHERE company_id = $1 AND branch_id = $2 AND purchase_id = $3 AND revision = $4`, [...scope, actor.id],
    );
    return;
  }
  if (!allocation || allocation.status === 'RELEASED') return;
  await client.query(
    `UPDATE erp_purchase_budget_allocation SET status = 'RELEASED', released_by = $5, released_at = clock_timestamp(), release_action = $6
     WHERE company_id = $1 AND branch_id = $2 AND purchase_id = $3 AND revision = $4`, [...scope, actor.id, action],
  );
}

export async function applyPurchaseBudget(client, actor, { previous, purchase, action }) {
  if (action === 'create' || action === 'amend') {
    if (purchase.budget !== undefined) await findLimit(client, actor, purchase.budget, purchase.currency);
  }
  if (action === 'submit' && purchase.budget !== undefined) await reserve(client, actor, purchase);
  if (previous?.budget !== undefined && (action === 'approve' || releaseActions.has(action))) {
    await changeAllocation(client, actor, previous, action);
  }
}
