import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const currencyFormat = /^[A-Z]{3}$/;
const accountFormat = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const statuses = ['PENDING', 'APPROVED', 'REJECTED'];
const columns = 'id, currency, credit_account AS "creditAccount", status, reason, created_by AS "createdBy", created_at AS "createdAt",'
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

async function requireCreditAccount(client, companyId, account) {
  const { rowCount } = await client.query(`SELECT 1 FROM erp_chart_account WHERE company_id = $1
    AND code = $2 AND active AND postable AND type = 'ASSET' FOR SHARE`, [companyId, account]);
  if (!rowCount) fail(409, 'A conta de crédito precisa ser de ativo e estar disponível para lançamento.', 'PURCHASE_PAYMENT_RULE_ACCOUNT_UNAVAILABLE');
}

export async function listPurchasePaymentRules(db, actor, { currency, status } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if ((currency !== undefined && !validCurrency(currency)) || (status !== undefined && !statuses.includes(status))) {
    fail(400, 'Informe moeda e situação válidas.', 'INVALID_PURCHASE_PAYMENT_RULE_FILTER');
  }
  const { rows } = await db.query(`WITH current AS (
    SELECT DISTINCT ON (currency) id FROM erp_purchase_payment_rule
    WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED' ORDER BY currency, sequence DESC
  ) SELECT ${columns}, id IN (SELECT id FROM current) AS current
    FROM erp_purchase_payment_rule WHERE company_id = $1 AND branch_id = $2
    AND ($3::text IS NULL OR currency = $3) AND ($4::text IS NULL OR status = $4)
    ORDER BY sequence DESC LIMIT 101`, [...keys, currency ?? null, status ?? null]);
  return { schemaVersion: 1, filters: { currency: currency ?? null, status: status ?? null }, rules: rows.slice(0, 100),
    truncated: rows.length > 100 };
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

function comparePaymentPosting(snapshot, ledger, paymentId, currency, reversalOf) {
  const recordedLines = (snapshot?.lines ?? []).map(({ account, debitMinor, creditMinor }) =>
    ({ account, debitMinor: String(debitMinor), creditMinor: String(creditMinor) }));
  const postedLines = ledger?.lines ?? [];
  const sameLines = recordedLines.length === postedLines.length && postedLines.every((line, index) =>
    line.account === recordedLines[index].account && line.debitMinor === recordedLines[index].debitMinor
      && line.creditMinor === recordedLines[index].creditMinor);
  const sameMetadata = ledger?.sourceType === 'payment' && ledger.sourceReference === paymentId
    && ledger.currency === currency && ledger.reversalOf === reversalOf
    && snapshot?.sourceType === 'payment' && snapshot.sourceId === paymentId && snapshot.currency === currency
    && (snapshot.reversalOf ?? null) === reversalOf && Date.parse(ledger.occurredAt) === Date.parse(snapshot.occurredAt);
  const status = !snapshot ? 'MISSING_JOURNAL' : !ledger ? 'MISSING_ENTRY' : sameLines && sameMetadata ? 'MATCHED' : 'DIVERGENT';
  return { status, journalId: snapshot?.id ?? null, ledgerEntryId: ledger?.id ?? null, period: ledger?.period ?? null,
    recordedLines, postedLines };
}

export async function reportPurchasePaymentRuleApplications(db, actor, orderId, { before } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (typeof orderId !== 'string' || !uuid.test(orderId)) {
    fail(404, 'Pedido de compra não encontrado na filial.', 'PURCHASE_PAYMENT_RULE_APPLICATION_ORDER_NOT_FOUND');
  }
  if (before !== undefined && (typeof before !== 'string' || !/^[1-9][0-9]{0,15}$/.test(before)
    || !Number.isSafeInteger(Number(before)))) {
    fail(400, 'Use o cursor recebido na consulta anterior.', 'INVALID_PURCHASE_PAYMENT_RULE_APPLICATION_CURSOR');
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
    const posting = comparePaymentPosting(original.journal, original.ledger, payment.paymentId, payment.currency, null);
    const reversal = payment.paymentStatus !== 'REVERSED' ? null : comparePaymentPosting(
      reversed.journal, reversed.ledger, payment.paymentId, payment.currency, posting.journalId);
    return { ...payment, posting, reversal };
  });
  return { schemaVersion: 1, orderId: report.orderId, entries,
    nextBefore: report.entries.length > size ? String(report.entries[size - 1].position) : null };
}
