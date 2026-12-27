import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { purchasePaymentLines } from '../procurement/index.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;

export async function simulatePurchasePayment(db, actor, orderId, { invoiceId, amountMinor, period, creditAccount } = {}) {
  if (!actor?.companyId || !actor.branchId || !['accounting_manager', 'controller'].includes(actor.role)) {
    fail(403, 'Perfil sem acesso à simulação contábil de pagamento.', 'PURCHASE_PAYMENT_SIMULATION_DENIED');
  }
  if (typeof orderId !== 'string' || !uuid.test(orderId)) {
    fail(404, 'Pedido de compra não encontrado nesta filial.', 'PURCHASE_PAYMENT_SIMULATION_ORDER_NOT_FOUND');
  }
  if (typeof invoiceId !== 'string' || !invoiceId.trim() || invoiceId.trim() !== invoiceId || invoiceId.length > 120
    || /[\u0000-\u001f\u007f]/.test(invoiceId)
    || typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amountMinor) || !Number.isSafeInteger(Number(amountMinor))
    || typeof period !== 'string' || !/^\d{4}-\d{2}$/.test(period) || !isBusinessDate(`${period}-01`)) {
    fail(400, 'Informe a nota, a competência e um valor positivo em unidades monetárias mínimas.', 'INVALID_PURCHASE_PAYMENT_SIMULATION');
  }
  const proposed = typeof creditAccount === 'string' ? creditAccount.trim().toUpperCase() : '';
  if (creditAccount !== undefined && (!accountCode.test(proposed) || proposed === 'ACCOUNTS_PAYABLE')) {
    fail(400, 'Informe uma conta de crédito válida, distinta de contas a pagar.', 'INVALID_PURCHASE_PAYMENT_SIMULATION_ACCOUNT');
  }
  const { rows: [report] } = await db.query(`
    SELECT purchase.id AS "orderId", purchase.snapshot->>'currency' AS currency,
      invoice.data AS invoice, policy.company_id IS NOT NULL AS "hasPolicy",
      coalesce(period.status, 'OPEN') AS "periodStatus",
      coalesce(rule.credit_account, 'BANK') AS "currentCreditAccount", rule.id AS "paymentRuleId",
      ARRAY(SELECT jsonb_build_object('code', code, 'type', type, 'active', active, 'postable', postable)
        FROM erp_chart_account WHERE company_id = $1 AND code IN ('ACCOUNTS_PAYABLE', coalesce(rule.credit_account, 'BANK'), $6::text)) AS accounts
    FROM erp_purchase purchase
    LEFT JOIN LATERAL (
      SELECT data FROM jsonb_array_elements(purchase.snapshot->'invoices') data WHERE data->>'id' = $4 LIMIT 1
    ) invoice ON true
    LEFT JOIN LATERAL (
      SELECT id, credit_account FROM erp_purchase_payment_rule
      WHERE company_id = $1 AND branch_id = $2 AND currency = purchase.snapshot->>'currency' AND status = 'APPROVED'
      ORDER BY sequence DESC LIMIT 1
    ) rule ON true
    LEFT JOIN erp_accounting_policy policy ON policy.company_id = purchase.company_id
    LEFT JOIN erp_accounting_period period ON period.company_id = purchase.company_id AND period.period = $5::date
    WHERE purchase.company_id = $1 AND purchase.branch_id = $2 AND purchase.id = $3`,
  [actor.companyId, actor.branchId, orderId, invoiceId, `${period}-01`, proposed || null]);
  if (!report) fail(404, 'Pedido de compra não encontrado nesta filial.', 'PURCHASE_PAYMENT_SIMULATION_ORDER_NOT_FOUND');
  if (!report.invoice) fail(404, 'Nota não encontrada no pedido.', 'PURCHASE_PAYMENT_SIMULATION_INVOICE_NOT_FOUND');

  const remaining = BigInt(report.invoice.totalMinor) - BigInt(report.invoice.paidMinor ?? 0);
  const invoiceStatus = report.invoice.status;
  const blockers = [];
  if (!report.hasPolicy) blockers.push('POLICY_MISSING');
  if (report.periodStatus === 'CLOSED') blockers.push('PERIOD_CLOSED');
  if (!['OPEN', 'PARTIALLY_PAID'].includes(invoiceStatus)) blockers.push('INVOICE_NOT_PAYABLE');
  if (BigInt(amountMinor) > remaining) blockers.push('ABOVE_OUTSTANDING');

  const accounts = new Map(report.accounts.map(account => [account.code, account]));
  const scenario = (credit, alternative) => {
    const lines = purchasePaymentLines(Number(amountMinor), credit).map(line => ({
      account: line.account, debitMinor: String(line.debitMinor), creditMinor: String(line.creditMinor),
    }));
    const accountChecks = lines.map(({ account: code }) => {
      const account = accounts.get(code);
      const issues = [];
      if (!account) issues.push('MISSING');
      else {
        if (!account.active) issues.push('INACTIVE');
        if (!account.postable) issues.push('NOT_POSTABLE');
        if (alternative && code === credit && account.type !== 'ASSET') issues.push('WRONG_TYPE');
      }
      return { code, issues };
    });
    return { ready: blockers.length === 0 && accountChecks.every(check => !check.issues.length), accountChecks,
      paymentLines: lines, reversalLines: lines.map(({ account, debitMinor, creditMinor }) => ({
        account, debitMinor: creditMinor, creditMinor: debitMinor,
      })) };
  };

  return { schemaVersion: 1, orderId: report.orderId, invoiceId, currency: report.currency, amountMinor, period,
    periodStatus: report.hasPolicy ? report.periodStatus : null, invoiceStatus, outstandingMinor: String(remaining), blockers,
    paymentRuleId: report.paymentRuleId, current: scenario(report.currentCreditAccount, Boolean(report.paymentRuleId)),
    alternative: proposed ? scenario(proposed, true) : null };
}
