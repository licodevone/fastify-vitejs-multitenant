import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { readPostingRuleRegister } from './posting-rule-register.mjs';

const currencyFormat = /^[A-Z]{3}$/;
const accountFormat = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const uuidFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const accounts = `revenue_account AS "revenueAccount", return_account AS "returnAccount",
  collection_account AS "collectionAccount", refund_account AS "refundAccount"`;
const columns = `id, currency, ${accounts}, status, reason,
  created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às regras de receita de vendas.', 'SALES_REVENUE_RULE_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function validCurrency(value) {
  return typeof value === 'string' && value.length === 3 && currencyFormat.test(value);
}

function reasonText(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || reason.length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'SALES_REVENUE_RULE_INVALID_REASON');
  }
  return reason;
}

async function requireRevenueAccount(client, companyId, account) {
  const { rowCount } = await client.query(`SELECT code FROM erp_chart_account
    WHERE company_id = $1 AND code = $2 AND active AND postable AND type = 'REVENUE' FOR SHARE`, [companyId, account]);
  if (!rowCount) {
    fail(409, 'A regra exige uma conta de receita ativa e postável.', 'SALES_REVENUE_RULE_INVALID_ACCOUNT');
  }
}

async function requireCashAccount(client, companyId, account, operation) {
  const { rowCount } = await client.query(`SELECT code FROM erp_chart_account
    WHERE company_id = $1 AND code = $2 AND active AND postable AND type = 'ASSET'
      AND code <> 'ACCOUNTS_RECEIVABLE' FOR SHARE`, [companyId, account]);
  if (!rowCount) fail(409, 'A regra exige uma conta de ativo postável distinta de contas a receber.',
    `SALES_REVENUE_RULE_INVALID_${operation}_ACCOUNT`);
}

export async function listSalesRevenueRules(db, actor, { currency, status, account, asOf, reviewedFrom, reviewedTo, limit, cursor } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if ((currency !== undefined && !validCurrency(currency)) || (status !== undefined && !statuses.has(status))) {
    fail(400, 'Informe moeda e situação válidas.', 'SALES_REVENUE_RULE_INVALID_FILTERS');
  }
  const selection = { currency, status, account, asOf, reviewedFrom, reviewedTo, limit, cursor };
  const register = await readPostingRuleRegister(db, keys, selection, 'erp_sales_revenue_rule', accounts,
    ['revenue_account', 'return_account', 'collection_account', 'refund_account']);
  return { ...register, ...(account === undefined ? {} : { account }), ...(asOf === undefined ? {} : { asOf }),
    ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }) };
}

function checkPostingAccount(code, account, requiredType) {
  const issues = [];
  if (!account) issues.push('MISSING');
  else {
    if (!account.active) issues.push('INACTIVE');
    if (!account.postable) issues.push('NOT_POSTABLE');
    if (requiredType && account.type !== requiredType) issues.push('WRONG_TYPE');
  }
  return { code, issues };
}

const postingAccountColumns = `rule.currency, rule.id AS "ruleId", rule.revenue_account AS "revenueAccount",
  rule.return_account AS "configuredReturnAccount", rule.collection_account AS "configuredCollectionAccount",
  rule.refund_account AS "configuredRefundAccount", to_jsonb(revenue) AS revenue, to_jsonb(returns) AS returns,
  to_jsonb(receivable) AS receivable, to_jsonb(collection) AS collection, to_jsonb(refund) AS refund`;
const postingAccountJoins = `
  LEFT JOIN erp_chart_account revenue ON revenue.company_id = $1 AND revenue.code = rule.revenue_account
  LEFT JOIN erp_chart_account returns ON returns.company_id = $1 AND returns.code = coalesce(rule.return_account, 'SALES_RETURNS')
  LEFT JOIN erp_chart_account receivable ON receivable.company_id = $1 AND receivable.code = 'ACCOUNTS_RECEIVABLE'
  LEFT JOIN erp_chart_account collection ON collection.company_id = $1 AND collection.code = coalesce(rule.collection_account, 'BANK')
  LEFT JOIN erp_chart_account refund ON refund.company_id = $1 AND refund.code = coalesce(rule.refund_account, 'BANK')`;

function postingReadiness(row) {
  const revenue = checkPostingAccount(row.revenueAccount, row.revenue, row.ruleId ? 'REVENUE' : null);
  const returns = checkPostingAccount(row.configuredReturnAccount ?? 'SALES_RETURNS', row.returns);
  const receivable = checkPostingAccount('ACCOUNTS_RECEIVABLE', row.receivable);
  const collection = checkPostingAccount(row.configuredCollectionAccount ?? 'BANK', row.collection, row.configuredCollectionAccount ? 'ASSET' : null);
  const collectionReady = !collection.issues.length && !receivable.issues.length;
  const refund = checkPostingAccount(row.configuredRefundAccount ?? 'BANK', row.refund, row.configuredRefundAccount ? 'ASSET' : null);
  const refundReady = !refund.issues.length && !receivable.issues.length;
  const returnReady = !returns.issues.length && !receivable.issues.length;
  const returnTypeBlocksInvoice = row.configuredReturnAccount && row.returns?.type !== 'REVENUE';
  const invoiceReady = !revenue.issues.length && !receivable.issues.length
    && (!row.configuredReturnAccount || (!returns.issues.length && !returnTypeBlocksInvoice));
  if (returnTypeBlocksInvoice && row.returns) returns.issues.push('WRONG_TYPE_ON_INVOICE');
  return { currency: row.currency, ruleId: row.ruleId, revenue, returns, receivable, invoiceReady, returnReady,
    collection, collectionReady, refund, refundReady };
}

function proposalReadiness(row) {
  const { currency, ruleId } = row;
  const accounts = { revenue: checkPostingAccount(row.revenueAccount, row.revenue, 'REVENUE') };
  if (row.configuredReturnAccount) accounts.returns = checkPostingAccount(row.configuredReturnAccount, row.returns, 'REVENUE');
  for (const [operation, code] of [['collection', row.configuredCollectionAccount], ['refund', row.configuredRefundAccount]]) {
    if (!code) continue;
    const account = checkPostingAccount(code, row[operation], 'ASSET');
    if (code === 'ACCOUNTS_RECEIVABLE') account.issues.push('RECEIVABLE_ACCOUNT');
    accounts[operation] = account;
  }
  return { currency, ruleId, accounts, approvalReady: Object.values(accounts).every(account => account.issues.length === 0) };
}

export async function diagnoseSalesRevenueRules(db, actor, { currency, asOf, pending } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (currency !== undefined && !validCurrency(currency)) {
    fail(400, 'Informe uma moeda válida.', 'SALES_REVENUE_RULE_INVALID_FILTERS');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_POSTING_RULE_CUTOFF');
  }
  if (pending !== undefined && pending !== '1') {
    fail(400, 'Use pending=1 para conferir as contas das propostas pendentes.', 'INVALID_SALES_REVENUE_PENDING_DIAGNOSIS');
  }
  const { rows } = await db.query(`WITH boundary AS (
    SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff
  ), current_rules AS (
    SELECT DISTINCT ON (currency) currency, id, revenue_account, return_account, collection_account, refund_account
    FROM erp_sales_revenue_rule CROSS JOIN boundary
    WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
      AND ($3::text IS NULL OR currency = $3)
      AND (cutoff IS NULL OR reviewed_at < cutoff)
    ORDER BY currency, sequence DESC
  ), effective_rules AS (
    SELECT *, false AS pending FROM current_rules
    UNION ALL
    SELECT $3::text, NULL::uuid, 'SALES', NULL, NULL, NULL, false
    WHERE $3::text IS NULL OR NOT EXISTS (SELECT 1 FROM current_rules)
    UNION ALL
    SELECT currency, id, revenue_account, return_account, collection_account, refund_account, true
    FROM erp_sales_revenue_rule CROSS JOIN boundary
    WHERE $5::boolean AND company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR currency = $3)
      AND (cutoff IS NULL OR created_at < cutoff) AND (status = 'PENDING' OR reviewed_at >= cutoff)
  ) SELECT rule.pending, ${postingAccountColumns} FROM effective_rules rule ${postingAccountJoins}
  ORDER BY rule.pending, rule.currency NULLS LAST, rule.id`, [...keys, currency ?? null, asOf ?? null, pending === '1']);
  return { schemaVersion: 1, currency: currency ?? null,
    ...(asOf === undefined ? {} : { asOf }),
    ...(asOf === undefined && pending === undefined ? {} : { accountBasis: 'CURRENT_CHART' }),
    operations: rows.filter(row => !row.pending).map(postingReadiness),
    ...(pending === undefined ? {} : { pending, proposals: rows.filter(row => row.pending).map(proposalReadiness) }) };
}

export async function simulateSalesRevenueRule(db, actor, id, { amountMinor } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (typeof id !== 'string' || id.length !== 36 || !uuidFormat.test(id)) {
    fail(404, 'Regra de receita não encontrada.', 'SALES_REVENUE_RULE_NOT_FOUND');
  }
  if (typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amountMinor)
      || !Number.isSafeInteger(Number(amountMinor)) || amountMinor !== String(Number(amountMinor))) {
    fail(400, 'Informe o valor inteiro positivo em unidades monetárias mínimas.', 'INVALID_SALES_REVENUE_SIMULATION_AMOUNT');
  }
  const { rows } = await db.query(`WITH selected AS (
    SELECT id, currency, revenue_account, return_account, collection_account, refund_account, status FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND id = $3
  ), scenarios AS (
    SELECT 'selected' AS scenario, * FROM selected
    UNION ALL
    SELECT 'current', approved.id, selected.currency, coalesce(approved.revenue_account, 'SALES'),
      approved.return_account, approved.collection_account, approved.refund_account, approved.status
    FROM selected LEFT JOIN LATERAL (
      SELECT id, revenue_account, return_account, collection_account, refund_account, status FROM erp_sales_revenue_rule
      WHERE company_id = $1 AND branch_id = $2 AND currency = selected.currency AND status = 'APPROVED'
      ORDER BY sequence DESC LIMIT 1
    ) approved ON true
  ) SELECT rule.scenario, rule.status, ${postingAccountColumns} FROM scenarios rule ${postingAccountJoins}`, [...keys, id]);
  if (!rows.length) fail(404, 'Regra de receita não encontrada.', 'SALES_REVENUE_RULE_NOT_FOUND');
  const pair = (debit, credit) => [
    { account: debit, debitMinor: amountMinor, creditMinor: '0' },
    { account: credit, debitMinor: '0', creditMinor: amountMinor },
  ];
  const scenarios = Object.fromEntries(rows.map(row => {
    const readiness = postingReadiness(row);
    return [row.scenario, { ...readiness, status: row.status,
      invoiceLines: pair(readiness.receivable.code, readiness.revenue.code),
      returnLines: pair(readiness.returns.code, readiness.receivable.code),
      collectionLines: pair(readiness.collection.code, readiness.receivable.code),
      refundLines: pair(readiness.receivable.code, readiness.refund.code) }];
  }));
  const { selected, current } = scenarios;
  return { schemaVersion: 1, ruleId: selected.ruleId, currency: selected.currency, amountMinor, selected, current };
}

export async function diagnoseHistoricalSalesReturns(db, actor, { from, to, currency } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))
    || (from && to && from > to) || (currency !== undefined && !validCurrency(currency))) {
    fail(400, 'Informe datas e moeda válidas para a conferência de faturas.', 'INVALID_HISTORICAL_RETURN_FILTERS');
  }
  const sampleSize = 25;
  const { rows: [report] } = await db.query(`
    WITH invoices AS (
      SELECT sale.id AS order_id, sale.snapshot->>'currency' AS currency, invoice->>'id' AS invoice_id,
        (invoice->>'occurredAt')::timestamptz AS issued_at,
        (invoice->>'totalMinor')::numeric - coalesce(returned.amount, 0) AS remaining_minor,
        sale.snapshot->'journal' AS journal
      FROM erp_sales_order sale
      CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'invoices') invoice
      LEFT JOIN LATERAL (
        SELECT sum((item->>'amountMinor')::numeric) AS amount
        FROM jsonb_array_elements(sale.snapshot->'returns') item
        WHERE item->>'invoiceId' = invoice->>'id'
      ) returned ON true
      WHERE sale.company_id = $1 AND sale.branch_id = $2
        AND ($3::text IS NULL OR sale.snapshot->>'currency' = $3)
        AND ($4::date IS NULL OR (invoice->>'occurredAt')::timestamptz >= ($4::date::timestamp AT TIME ZONE 'UTC'))
        AND ($5::date IS NULL OR (invoice->>'occurredAt')::timestamptz < (($5::date + 1)::timestamp AT TIME ZONE 'UTC'))
    ), classified AS (
      SELECT invoice.order_id, invoice.currency, invoice.invoice_id, invoice.issued_at, invoice.remaining_minor,
        posting.rule_id, coalesce(posting.return_account, 'SALES_RETURNS') AS return_account,
        NOT coalesce(returns.active AND returns.postable, false) AS return_unavailable,
        NOT coalesce(receivable.active AND receivable.postable, false) AS receivable_unavailable
      FROM invoices invoice
      LEFT JOIN LATERAL (
        SELECT item->>'returnAccount' AS return_account, item->>'revenueRuleId' AS rule_id
        FROM jsonb_array_elements(invoice.journal) WITH ORDINALITY AS entry(item, position)
        WHERE item->>'kind' = 'INVOICE' AND item->>'reference' = invoice.invoice_id
        ORDER BY position LIMIT 1
      ) posting ON true
      LEFT JOIN erp_chart_account returns ON returns.company_id = $1
        AND returns.code = coalesce(posting.return_account, 'SALES_RETURNS')
      LEFT JOIN erp_chart_account receivable ON receivable.company_id = $1 AND receivable.code = 'ACCOUNTS_RECEIVABLE'
      WHERE invoice.remaining_minor > 0
    ), groups AS (
      SELECT currency, count(*)::text AS "invoiceCount",
        count(*) FILTER (WHERE return_unavailable OR receivable_unavailable)::text AS "blockedCount",
        coalesce(sum(remaining_minor) FILTER (WHERE return_unavailable OR receivable_unavailable), 0)::text AS "blockedRemainingMinor"
      FROM classified GROUP BY currency
    ), sample AS (
      SELECT * FROM classified WHERE return_unavailable OR receivable_unavailable
      ORDER BY issued_at DESC, order_id, invoice_id LIMIT $6
    )
    SELECT ARRAY(SELECT to_jsonb(groups) FROM groups ORDER BY currency) AS groups,
      ARRAY(SELECT jsonb_build_object('orderId', order_id, 'invoiceId', invoice_id, 'currency', currency,
        'issuedOn', to_char(issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'remainingMinor', remaining_minor::text,
        'ruleId', rule_id, 'returnAccount', return_account, 'returnAccountUnavailable', return_unavailable,
        'receivableAccountUnavailable', receivable_unavailable)
        FROM sample ORDER BY issued_at DESC, order_id, invoice_id) AS sample`,
  [...keys, currency ?? null, from ?? null, to ?? null, sampleSize + 1]);
  return { schemaVersion: 1, filters: { currency: currency ?? null, from: from ?? null, to: to ?? null },
    groups: report.groups, blockedInvoices: report.sample.slice(0, sampleSize), truncated: report.sample.length > sampleSize };
}

export async function reportSalesRuleApplications(db, actor, orderId, { before } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (typeof orderId !== 'string' || !uuidFormat.test(orderId)) {
    fail(404, 'Pedido de venda não encontrado na filial.', 'SALES_RULE_APPLICATION_ORDER_NOT_FOUND');
  }
  if (before !== undefined && (typeof before !== 'string' || !/^[1-9][0-9]{0,15}$/.test(before)
    || !Number.isSafeInteger(Number(before)) || String(Number(before)) !== before)) {
    fail(400, 'Use o cursor recebido na consulta anterior.', 'INVALID_SALES_RULE_APPLICATION_CURSOR');
  }
  const size = 50;
  const { rows: [report] } = await db.query(`WITH sale AS (
    SELECT id, company_id, branch_id, snapshot FROM erp_sales_order
    WHERE company_id = $1 AND branch_id = $2 AND id = $3
  ), candidates AS (
    SELECT sale.*, journal.entry, journal.position
    FROM sale CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'journal') WITH ORDINALITY journal(entry, position)
    WHERE journal.entry->>'kind' IN ('INVOICE', 'RETURN', 'COLLECTION', 'REFUND') AND ($4::bigint IS NULL OR journal.position < $4)
    ORDER BY journal.position DESC LIMIT $5
  ), details AS (
    SELECT candidate.position, candidate.entry, ledger.id::text AS "ledgerEntryId", ledger.source_type AS "ledgerKind",
      ledger.source_reference AS "ledgerReference", ledger.currency AS "ledgerCurrency",
      to_char(ledger.period, 'YYYY-MM') AS period,
      CASE WHEN candidate.entry->>'kind' = 'INVOICE' THEN candidate.entry->>'reference'
        ELSE (SELECT item->>'invoiceId' FROM jsonb_array_elements(CASE candidate.entry->>'kind'
          WHEN 'COLLECTION' THEN candidate.snapshot->'receipts'
          WHEN 'REFUND' THEN candidate.snapshot->'refunds' ELSE candidate.snapshot->'returns' END) item
          WHERE item->>'id' = candidate.entry->>'reference' LIMIT 1) END AS "invoiceId",
      CASE WHEN rule.id IS NOT NULL THEN jsonb_build_object('id', rule.id, 'revenueAccount', rule.revenue_account,
        'returnAccount', rule.return_account, 'collectionAccount', rule.collection_account, 'refundAccount', rule.refund_account,
        'approvedAt', rule.reviewed_at) END AS rule,
      ARRAY(SELECT jsonb_build_object('account', line.account, 'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
        FROM erp_ledger_line line WHERE line.entry_id = ledger.id ORDER BY line.line_number) AS "postedLines"
    FROM candidates candidate
    LEFT JOIN erp_ledger_entry ledger ON ledger.company_id = candidate.company_id AND ledger.branch_id = candidate.branch_id
      AND ledger.module = 'sales' AND ledger.document_id = candidate.id AND ledger.source_entry_id = candidate.entry->>'id'
    LEFT JOIN erp_sales_revenue_rule rule ON rule.company_id = candidate.company_id AND rule.branch_id = candidate.branch_id
      AND rule.id::text = candidate.entry->>'revenueRuleId' AND rule.currency = candidate.entry->>'currency' AND rule.status = 'APPROVED'
  )
  SELECT id AS "orderId", ARRAY(SELECT to_jsonb(details) FROM details ORDER BY position DESC) AS entries FROM sale`,
  [...keys, orderId, before ?? null, size + 1]);
  if (!report) fail(404, 'Pedido de venda não encontrado na filial.', 'SALES_RULE_APPLICATION_ORDER_NOT_FOUND');
  const entries = report.entries.slice(0, size).map(row => {
    const { entry, invoiceId, rule, ledgerEntryId, period, postedLines } = row;
    const recordedLines = entry.lines.map(({ account, debitMinor, creditMinor }) =>
      ({ account, debitMinor: String(debitMinor), creditMinor: String(creditMinor) }));
    const sameLines = postedLines.length === recordedLines.length && postedLines.every(({ account, debitMinor, creditMinor }, index) => {
      const expected = recordedLines[index];
      return account === expected.account && debitMinor === expected.debitMinor && creditMinor === expected.creditMinor;
    });
    const sameMetadata = row.ledgerKind === entry.kind && row.ledgerReference === entry.reference && row.ledgerCurrency === entry.currency;
    return { kind: entry.kind, reference: entry.reference, invoiceId, currency: entry.currency, occurredAt: entry.occurredAt,
      ruleId: entry.revenueRuleId ?? null, rule, recordedLines, ledgerEntryId, period, postedLines,
      status: !ledgerEntryId ? 'MISSING_ENTRY' : sameLines && sameMetadata ? 'MATCHED' : 'DIVERGENT' };
  });
  return { schemaVersion: 1, orderId: report.orderId, entries,
    nextBefore: report.entries.length > size ? String(report.entries[size - 1].position) : null };
}

export async function createSalesRevenueRule(client, actor, input) {
  const keys = scope(actor, ['accounting_manager']);
  const { currency } = input;
  const revenueAccount = typeof input.revenueAccount === 'string' ? input.revenueAccount.trim().toUpperCase() : '';
  const returnAccount = typeof input.returnAccount === 'string' ? input.returnAccount.trim().toUpperCase() : null;
  const collectionAccount = typeof input.collectionAccount === 'string' ? input.collectionAccount.trim().toUpperCase() : null;
  const refundAccount = typeof input.refundAccount === 'string' ? input.refundAccount.trim().toUpperCase() : null;
  const reason = reasonText(input.reason);
  if (!validCurrency(currency) || !accountFormat.test(revenueAccount)) {
    fail(400, 'Informe a moeda e o código da conta de receita.', 'SALES_REVENUE_RULE_INVALID_INPUT');
  }
  if (input.returnAccount !== undefined && input.returnAccount !== null && !accountFormat.test(returnAccount ?? '')) {
    fail(400, 'Informe um código válido para a conta de devoluções.', 'SALES_REVENUE_RULE_INVALID_RETURN_ACCOUNT');
  }
  if (input.collectionAccount !== undefined && input.collectionAccount !== null && !accountFormat.test(collectionAccount ?? '')) {
    fail(400, 'Informe um código válido para a conta de recebimentos.', 'SALES_REVENUE_RULE_INVALID_COLLECTION_ACCOUNT');
  }
  await requireRevenueAccount(client, actor.companyId, revenueAccount);
  if (returnAccount) await requireRevenueAccount(client, actor.companyId, returnAccount);
  if (input.refundAccount !== undefined && input.refundAccount !== null && !accountFormat.test(refundAccount ?? '')) {
    fail(400, 'Informe um código válido para a conta de reembolsos.', 'SALES_REVENUE_RULE_INVALID_REFUND_ACCOUNT');
  }
  if (collectionAccount) await requireCashAccount(client, actor.companyId, collectionAccount, 'COLLECTION');
  if (refundAccount) await requireCashAccount(client, actor.companyId, refundAccount, 'REFUND');
  const { rows: [rule] } = await client.query(`INSERT INTO erp_sales_revenue_rule
    (company_id, branch_id, id, currency, revenue_account, return_account, collection_account, refund_account, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (company_id, branch_id, currency) WHERE status = 'PENDING' DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), currency, revenueAccount, returnAccount, collectionAccount, refundAccount, reason, actor.id]);
  if (!rule) fail(409, 'Já há uma regra em revisão para esta moeda.', 'SALES_REVENUE_RULE_PENDING');
  return rule;
}

export async function reviewSalesRevenueRule(client, actor, id, input) {
  const keys = scope(actor, ['controller']);
  if (typeof id !== 'string' || id.length !== 36 || !uuidFormat.test(id)) {
    fail(404, 'Regra de receita não encontrada.', 'SALES_REVENUE_RULE_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(input.decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'SALES_REVENUE_RULE_INVALID_DECISION');
  }
  const reason = reasonText(input.reason);
  const { rows: [current] } = await client.query(`SELECT ${columns} FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!current) fail(404, 'Regra de receita não encontrada.', 'SALES_REVENUE_RULE_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'A regra exige revisão independente.', 'SALES_REVENUE_RULE_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'SALES_REVENUE_RULE_REVIEWED');
  const approved = input.decision === 'approve';
  if (approved) {
    await requireRevenueAccount(client, actor.companyId, current.revenueAccount);
    if (current.returnAccount) await requireRevenueAccount(client, actor.companyId, current.returnAccount);
    if (current.collectionAccount) await requireCashAccount(client, actor.companyId, current.collectionAccount, 'COLLECTION');
    if (current.refundAccount) await requireCashAccount(client, actor.companyId, current.refundAccount, 'REFUND');
  }
  const { rows: [rule] } = await client.query(`UPDATE erp_sales_revenue_rule
    SET status = $4, review_reason = $5, reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
  [...keys, id, approved ? 'APPROVED' : 'REJECTED', reason, actor.id]);
  return rule;
}

export async function applySalesCashRule(client, actor, journalEntry) {
  const { rows: [rule] } = await client.query(`SELECT id, collection_account, refund_account FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND currency = $3 AND status = 'APPROVED'
    ORDER BY sequence DESC LIMIT 1`, [actor.companyId, actor.branchId, journalEntry.currency]);
  const account = journalEntry.kind === 'REFUND' ? rule?.refund_account : rule?.collection_account;
  if (!account) return;
  await requireCashAccount(client, actor.companyId, account, journalEntry.kind);
  journalEntry.lines.find(line => line.account === 'BANK').account = account;
  journalEntry.revenueRuleId = rule.id;
}

export async function applySalesRevenueRule(client, actor, journalEntry) {
  const { rows: [rule] } = await client.query(`SELECT id, revenue_account, return_account FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND currency = $3 AND status = 'APPROVED'
    ORDER BY sequence DESC LIMIT 1`, [actor.companyId, actor.branchId, journalEntry.currency]);
  if (!rule) return;
  await requireRevenueAccount(client, actor.companyId, rule.revenue_account);
  if (rule.return_account) await requireRevenueAccount(client, actor.companyId, rule.return_account);
  journalEntry.lines.find(line => line.account === 'SALES').account = rule.revenue_account;
  journalEntry.revenueRuleId = rule.id;
  if (rule.return_account) journalEntry.returnAccount = rule.return_account;
}
