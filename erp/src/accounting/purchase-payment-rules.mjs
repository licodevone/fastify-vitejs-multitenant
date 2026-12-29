import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { readPostingRuleRegister } from './posting-rule-register.mjs';

const currencyFormat = /^[A-Z]{3}$/;
const accountFormat = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const statuses = ['PENDING', 'APPROVED', 'REJECTED'];
const accounts = 'credit_account AS "creditAccount"';
const columns = `id, currency, ${accounts}, status, reason, created_by AS "createdBy", created_at AS "createdAt",`
  + ' reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"';

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às regras de pagamento de compras.', 'PURCHASE_PAYMENT_RULE_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function validCurrency(value) {
  return typeof value === 'string' && value.length === 3 && currencyFormat.test(value);
}

function readReason(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 400 || value.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_PURCHASE_PAYMENT_RULE_REASON');
  }
  return value.trim();
}

function inspectAccount(code, account, requiredAsset) {
  return { code, issues: !account ? ['MISSING'] : [
    ...(!account.active ? ['INACTIVE'] : []), ...(!account.postable ? ['NOT_POSTABLE'] : []),
    ...(requiredAsset && account.type !== 'ASSET' ? ['WRONG_TYPE'] : []),
  ] };
}

async function requireCreditAccount(client, companyId, code) {
  const { rows: [account] } = await client.query(`SELECT type, postable, active FROM erp_chart_account WHERE company_id = $1
    AND code = $2 FOR SHARE`, [companyId, code]);
  if (inspectAccount(code, account, true).issues.length) {
    fail(409, 'A conta de crédito precisa ser de ativo e estar disponível para lançamento.', 'PURCHASE_PAYMENT_RULE_ACCOUNT_UNAVAILABLE');
  }
}

export async function listPurchasePaymentRules(db, actor, { currency, status, account, asOf, reviewedFrom, reviewedTo, limit, cursor } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if ((currency !== undefined && !validCurrency(currency)) || (status !== undefined && !statuses.includes(status))) {
    fail(400, 'Informe moeda e situação válidas.', 'INVALID_PURCHASE_PAYMENT_RULE_FILTER');
  }
  const selection = { currency, status, account, asOf, reviewedFrom, reviewedTo, limit, cursor };
  const register = await readPostingRuleRegister(db, keys, selection, 'erp_purchase_payment_rule', accounts, ['credit_account']);
  return { schemaVersion: 1, filters: { currency: currency ?? null, status: status ?? null,
    ...(account === undefined ? {} : { account }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(reviewedFrom === undefined ? {} : { reviewedFrom }), ...(reviewedTo === undefined ? {} : { reviewedTo }) }, ...register };
}

export async function diagnosePurchasePaymentRules(db, actor, { currency, asOf, pending } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (currency !== undefined && !validCurrency(currency)) {
    fail(400, 'Informe uma moeda válida.', 'INVALID_PURCHASE_PAYMENT_RULE_FILTER');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_POSTING_RULE_CUTOFF');
  }
  if (pending !== undefined && pending !== '1') {
    fail(400, 'Use pending=1 para conferir as contas das propostas pendentes.', 'INVALID_PURCHASE_PAYMENT_PENDING_DIAGNOSIS');
  }
  const sampleSize = 25;
  const { rows: [report] } = await db.query(`WITH boundary AS (
    SELECT (($5::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff
  ), current_rules AS (
    SELECT DISTINCT ON (currency) id, currency, credit_account FROM erp_purchase_payment_rule CROSS JOIN boundary
    WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED'
      AND ($3::text IS NULL OR currency = $3)
      AND (cutoff IS NULL OR reviewed_at < cutoff)
    ORDER BY currency, sequence DESC
  ), effective_rules AS (
    SELECT * FROM current_rules
    UNION ALL SELECT NULL::uuid, $3::text, 'BANK' WHERE $3 IS NULL OR NOT EXISTS (SELECT 1 FROM current_rules)
  ), accounts AS (
    SELECT code, type, postable, active FROM erp_chart_account WHERE company_id = $1
  ), current_status AS (
    SELECT rule.id AS "ruleId", rule.currency, rule.credit_account AS "creditAccount",
      to_jsonb(credit) AS credit, to_jsonb(payable) AS payable
    FROM effective_rules rule
    LEFT JOIN accounts credit ON credit.code = rule.credit_account
    LEFT JOIN accounts payable ON payable.code = 'ACCOUNTS_PAYABLE'
  ), pending_status AS (
    SELECT rule.id AS "ruleId", rule.currency, rule.credit_account AS "creditAccount", to_jsonb(credit) AS credit
    FROM erp_purchase_payment_rule rule CROSS JOIN boundary
    LEFT JOIN accounts credit ON credit.code = rule.credit_account
    WHERE $6::boolean AND rule.company_id = $1 AND rule.branch_id = $2 AND ($3::text IS NULL OR rule.currency = $3)
      AND (cutoff IS NULL OR rule.created_at < cutoff) AND (rule.status = 'PENDING' OR rule.reviewed_at >= cutoff)
  ), payments AS (
    SELECT purchase.id AS order_id, purchase.snapshot->>'currency' AS currency, payment->>'id' AS payment_id,
      payment->>'invoiceId' AS invoice_id, (payment->>'amountMinor')::numeric AS amount_minor,
      (payment->>'occurredAt')::timestamptz AS occurred_at, journal.lines
    FROM erp_purchase purchase CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') payment
    LEFT JOIN LATERAL (
      SELECT entry->'lines' AS lines FROM jsonb_array_elements(purchase.snapshot->'journal') entry
      WHERE entry->>'id' = payment->>'journalId' AND entry->>'sourceType' = 'payment'
        AND entry->>'sourceId' = payment->>'id' AND entry->>'reversalOf' IS NULL LIMIT 1
    ) journal ON true
    WHERE $5::date IS NULL AND purchase.company_id = $1 AND purchase.branch_id = $2 AND payment->>'status' IN ('RECORDED', 'RECONCILED')
      AND ($3::text IS NULL OR purchase.snapshot->>'currency' = $3)
  ), classified AS (
    SELECT payments.*, check_accounts.unavailable AS "unavailableAccounts",
      CASE WHEN check_accounts.line_count = 0 THEN 'UNVERIFIED'
        WHEN cardinality(check_accounts.unavailable) > 0 THEN 'BLOCKED' ELSE 'AVAILABLE' END AS status
    FROM payments CROSS JOIN LATERAL (
      SELECT count(*) AS line_count,
        coalesce(array_agg(DISTINCT (line->>'account') ORDER BY (line->>'account'))
          FILTER (WHERE NOT coalesce(account.active AND account.postable, false)), '{}') AS unavailable
      FROM jsonb_array_elements(payments.lines) line LEFT JOIN accounts account ON account.code = line->>'account'
    ) check_accounts
  ), totals AS (
    SELECT currency, count(*)::text AS "paymentCount",
      count(*) FILTER (WHERE status = 'BLOCKED')::text AS "blockedCount",
      count(*) FILTER (WHERE status = 'UNVERIFIED')::text AS "unverifiedCount",
      coalesce(sum(amount_minor) FILTER (WHERE status = 'BLOCKED'), 0)::text AS "blockedMinor"
    FROM classified GROUP BY currency
  ), sample AS (
    SELECT order_id AS "orderId", invoice_id AS "invoiceId", payment_id AS "paymentId", currency, status,
      amount_minor::text AS "amountMinor", "unavailableAccounts", occurred_at
    FROM classified WHERE status <> 'AVAILABLE' ORDER BY occurred_at DESC NULLS LAST, order_id, payment_id LIMIT $4
  )
  SELECT ARRAY(SELECT to_jsonb(current_status) FROM current_status ORDER BY currency NULLS LAST) AS current,
    ARRAY(SELECT to_jsonb(pending_status) FROM pending_status ORDER BY currency, "ruleId") AS pending,
    ARRAY(SELECT to_jsonb(totals) FROM totals ORDER BY currency) AS totals,
    ARRAY(SELECT to_jsonb(sample) - 'occurred_at' FROM sample ORDER BY occurred_at DESC NULLS LAST, "orderId", "paymentId") AS payments`,
  [...keys, currency ?? null, sampleSize + 1, asOf ?? null, pending === '1']);
  const current = report.current.map(({ ruleId, currency, creditAccount, credit, payable }) => {
    const creditCheck = inspectAccount(creditAccount, credit, Boolean(ruleId));
    const payableCheck = inspectAccount('ACCOUNTS_PAYABLE', payable, false);
    return { ruleId, currency, credit: creditCheck, payable: payableCheck, ready: !creditCheck.issues.length && !payableCheck.issues.length };
  });
  const result = { schemaVersion: 1, currency: currency ?? null, current,
    ...(asOf === undefined && pending === undefined ? {} : { accountBasis: 'CURRENT_CHART' }),
    ...(asOf === undefined ? { reversalExposure: report.totals, payments: report.payments.slice(0, sampleSize),
      truncated: report.payments.length > sampleSize } : { asOf }) };
  if (pending === undefined) return result;
  const proposals = report.pending.map(({ ruleId, currency, creditAccount, credit }) => {
    const check = inspectAccount(creditAccount, credit, true);
    return { ruleId, currency, credit: check, approvalReady: check.issues.length === 0 };
  });
  return { ...result, pending, proposals };
}

export async function createPurchasePaymentRule(client, actor, { currency, creditAccount, reason }) {
  const keys = scope(actor, ['accounting_manager']);
  const account = typeof creditAccount === 'string' ? creditAccount.trim().toUpperCase() : '';
  if (!validCurrency(currency) || !accountFormat.test(account) || account === 'ACCOUNTS_PAYABLE') {
    fail(400, 'Informe a moeda e uma conta de crédito distinta de contas a pagar.', 'INVALID_PURCHASE_PAYMENT_RULE_INPUT');
  }
  const justification = readReason(reason);
  await requireCreditAccount(client, actor.companyId, account);
  const { rows: [rule] } = await client.query(`INSERT INTO erp_purchase_payment_rule
    (company_id, branch_id, id, currency, credit_account, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (company_id, branch_id, currency) WHERE status = 'PENDING' DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), currency, account, justification, actor.id]);
  if (!rule) fail(409, 'Já há uma regra de pagamento em revisão para esta moeda.', 'PURCHASE_PAYMENT_RULE_PENDING');
  return rule;
}

export async function reviewPurchasePaymentRule(client, actor, id, { decision, reason }) {
  const keys = scope(actor, ['controller']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Regra de pagamento não encontrada.', 'PURCHASE_PAYMENT_RULE_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'INVALID_PURCHASE_PAYMENT_RULE_DECISION');
  }
  const justification = readReason(reason);
  const { rows: [rule] } = await client.query(`SELECT ${columns} FROM erp_purchase_payment_rule
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!rule) fail(404, 'Regra de pagamento não encontrada.', 'PURCHASE_PAYMENT_RULE_NOT_FOUND');
  if (rule.createdBy === actor.id) fail(403, 'A regra exige revisão independente.', 'PURCHASE_PAYMENT_RULE_SEGREGATION');
  if (rule.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'PURCHASE_PAYMENT_RULE_REVIEWED');
  if (decision === 'approve') await requireCreditAccount(client, actor.companyId, rule.creditAccount);
  const { rows: [revised] } = await client.query(`UPDATE erp_purchase_payment_rule
    SET status = $4, review_reason = $5, reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
  [...keys, id, decision === 'approve' ? 'APPROVED' : 'REJECTED', justification, actor.id]);
  return revised;
}

export async function applyPurchasePaymentRule(client, actor, purchase) {
  const { rows: [rule] } = await client.query(`SELECT id, credit_account FROM erp_purchase_payment_rule
    WHERE company_id = $1 AND branch_id = $2 AND currency = $3 AND status = 'APPROVED'
    ORDER BY sequence DESC LIMIT 1`, [actor.companyId, actor.branchId, purchase.currency]);
  if (!rule) return;
  await requireCreditAccount(client, actor.companyId, rule.credit_account);
  const payment = purchase.payments.at(-1);
  purchase.journal.at(-1).lines.find(line => line.account === 'BANK').account = rule.credit_account;
  payment.paymentRuleId = rule.id;
}

function comparePaymentPosting(snapshot, ledger, paymentId, currency, reversalOf, detailed) {
  const recordedLines = (snapshot?.lines ?? []).map(({ account, debitMinor, creditMinor }) =>
    ({ account, debitMinor: String(debitMinor), creditMinor: String(creditMinor) }));
  const postedLines = ledger?.lines ?? [];
  const sameLines = recordedLines.length === postedLines.length && postedLines.every((line, index) =>
    line.account === recordedLines[index].account && line.debitMinor === recordedLines[index].debitMinor
      && line.creditMinor === recordedLines[index].creditMinor);
  const differences = snapshot && ledger ? [
    ['sourceType', ledger.sourceType !== 'payment' || snapshot.sourceType !== 'payment'],
    ['sourceReference', ledger.sourceReference !== paymentId || snapshot.sourceId !== paymentId],
    ['currency', ledger.currency !== currency || snapshot.currency !== currency],
    ['reversalOf', ledger.reversalOf !== reversalOf || (snapshot.reversalOf ?? null) !== reversalOf],
    ['occurredAt', Date.parse(ledger.occurredAt) !== Date.parse(snapshot.occurredAt)],
    ['lines', !sameLines],
  ].filter(([, different]) => different).map(([field]) => field) : [];
  const status = !snapshot ? 'MISSING_JOURNAL' : !ledger ? 'MISSING_ENTRY' : differences.length ? 'DIVERGENT' : 'MATCHED';
  return { status, journalId: snapshot?.id ?? null, ledgerEntryId: ledger?.id ?? null, period: ledger?.period ?? null,
    recordedLines, postedLines, ...(detailed ? { differences } : {}) };
}

export async function reportPurchasePaymentRuleApplications(db, actor, orderId, { before, detail } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (typeof orderId !== 'string' || !uuid.test(orderId)) {
    fail(404, 'Pedido de compra não encontrado na filial.', 'PURCHASE_PAYMENT_RULE_APPLICATION_ORDER_NOT_FOUND');
  }
  if (before !== undefined && (typeof before !== 'string' || !/^[1-9][0-9]{0,15}$/.test(before)
    || !Number.isSafeInteger(Number(before)))) {
    fail(400, 'Use o cursor recebido na consulta anterior.', 'INVALID_PURCHASE_PAYMENT_RULE_APPLICATION_CURSOR');
  }
  if (detail !== undefined && detail !== '1') {
    fail(400, 'Use detail=1 para incluir os campos contábeis divergentes.', 'INVALID_PURCHASE_PAYMENT_RULE_APPLICATION_DETAIL');
  }
  const size = 50;
  const { rows: [report] } = await db.query(`WITH purchase AS (
    SELECT id, company_id, branch_id, snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3
  ), candidates AS (
    SELECT purchase.*, payment.item, payment.position
    FROM purchase CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') WITH ORDINALITY payment(item, position)
    WHERE $4::bigint IS NULL OR payment.position < $4
    ORDER BY payment.position DESC LIMIT $5
  ), details AS (
    SELECT candidate.position, candidate.item->>'id' AS "paymentId", candidate.item->>'invoiceId' AS "invoiceId",
      candidate.item->>'status' AS "paymentStatus", candidate.item->>'amountMinor' AS "amountMinor",
      candidate.item->>'paymentRuleId' AS "ruleId",
      candidate.snapshot->>'currency' AS currency,
      CASE WHEN rule.id IS NOT NULL THEN jsonb_build_object('id', rule.id, 'creditAccount', rule.credit_account,
        'approvedAt', rule.reviewed_at) END AS rule,
      ARRAY(SELECT jsonb_build_object('journal', snapshot.entry, 'ledger', CASE WHEN ledger.id IS NOT NULL THEN jsonb_build_object(
        'id', ledger.id::text, 'sourceType', ledger.source_type, 'sourceReference', ledger.source_reference,
        'currency', ledger.currency, 'occurredAt', ledger.occurred_at, 'reversalOf', ledger.reversal_of,
        'period', to_char(ledger.period, 'YYYY-MM'),
        'lines', ARRAY(SELECT jsonb_build_object('account', line.account, 'debitMinor', line.debit_minor::text, 'creditMinor', line.credit_minor::text)
          FROM erp_ledger_line line WHERE line.entry_id = ledger.id ORDER BY line.line_number)
      ) END)
      FROM (VALUES (1, candidate.item->>'journalId'), (2, candidate.item->'reversal'->>'journalId')) requested(position, journal_id)
      LEFT JOIN LATERAL (
        SELECT entry FROM jsonb_array_elements(candidate.snapshot->'journal') entry WHERE entry->>'id' = requested.journal_id LIMIT 1
      ) snapshot ON true
      LEFT JOIN erp_ledger_entry ledger ON ledger.company_id = candidate.company_id AND ledger.branch_id = candidate.branch_id
        AND ledger.module = 'purchase' AND ledger.document_id = candidate.id AND ledger.source_entry_id = requested.journal_id
      ORDER BY requested.position) AS postings
    FROM candidates candidate LEFT JOIN erp_purchase_payment_rule rule ON rule.company_id = candidate.company_id
      AND rule.branch_id = candidate.branch_id AND rule.id::text = candidate.item->>'paymentRuleId'
      AND rule.currency = candidate.snapshot->>'currency' AND rule.status = 'APPROVED'
  )
  SELECT id AS "orderId", ARRAY(SELECT to_jsonb(details) FROM details ORDER BY position DESC) AS entries FROM purchase`,
  [...keys, orderId, before ?? null, size + 1]);
  if (!report) fail(404, 'Pedido de compra não encontrado na filial.', 'PURCHASE_PAYMENT_RULE_APPLICATION_ORDER_NOT_FOUND');
  const entries = report.entries.slice(0, size).map(({ postings, position, ...payment }) => {
    const [original, reversed] = postings;
    const posting = comparePaymentPosting(original.journal, original.ledger, payment.paymentId, payment.currency, null, detail === '1');
    const reversal = payment.paymentStatus !== 'REVERSED' ? null : comparePaymentPosting(
      reversed.journal, reversed.ledger, payment.paymentId, payment.currency, posting.journalId, detail === '1');
    return { ...payment, posting, reversal };
  });
  return { schemaVersion: 1, orderId: report.orderId, entries, ...(detail === undefined ? {} : { detail }),
    nextBefore: report.entries.length > size ? String(report.entries[size - 1].position) : null };
}
