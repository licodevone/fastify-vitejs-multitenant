import { fail } from '../platform/errors.mjs';

const readers = new Set(['controller', 'accounting_manager']);
const definitions = Object.freeze({
  scope: 'Posição operacional dos registros atuais da filial, sem filtro de período.',
  orderValueMinor: 'Valor de pedidos não cancelados, incluindo rascunhos. Não representa faturamento.',
  payableMinor: 'Saldo de notas de compra em aberto ou parcialmente pagas, excluindo notas bloqueadas e estornadas.',
  blockedInvoiceMinor: 'Valor integral de notas de compra bloqueadas.',
  reconciledPaymentMinor: 'Pagamentos de compra que conservam o status conciliado no ERP.',
  receivableMinor: 'Saldo a receber das faturas internas de venda após recebimentos e devoluções.',
  refundableMinor: 'Saldo pendente de reembolso das faturas internas de venda.',
  collectedMinor: 'Recebimentos brutos já registrados em Vendas, antes de abater reembolsos.',
  requestedQuantity: 'Quantidade das ordens de produção não canceladas, incluindo rascunhos, por SKU.',
  producedQuantity: 'Quantidade fabricada e registrada, incluindo apontamentos parciais, por SKU.',
  quality: 'Inspeções por resultado, tratativas existentes por etapa e quantidade de unidades inspecionadas e com defeito.',
  activeDowntimes: 'Ordens de manutenção em andamento com indisponibilidade declarada.',
});

const analyticsQuery = `
WITH purchases AS MATERIALIZED (
  SELECT snapshot, snapshot->>'status' AS status, snapshot->>'currency' AS currency
  FROM erp_purchase WHERE company_id = $1 AND branch_id = $2
), purchase_currency AS (
  SELECT currency,
      coalesce(sum((snapshot->>'totalMinor')::numeric) FILTER (WHERE status <> 'CANCELLED'), 0)::text AS "orderValueMinor",
      coalesce(sum(invoice.payable), 0)::text AS "payableMinor",
      coalesce(sum(invoice.blocked), 0)::text AS "blockedInvoiceMinor",
      coalesce(sum(payment.reconciled), 0)::text AS "reconciledPaymentMinor"
  FROM purchases
  CROSS JOIN LATERAL (
    SELECT sum((doc->>'totalMinor')::numeric - coalesce((doc->>'paidMinor')::numeric, 0))
           FILTER (WHERE doc->>'status' IN ('OPEN', 'PARTIALLY_PAID')) AS payable,
           sum((doc->>'totalMinor')::numeric) FILTER (WHERE doc->>'status' = 'BLOCKED') AS blocked
    FROM jsonb_array_elements(purchases.snapshot->'invoices') items(doc)
  ) invoice
  CROSS JOIN LATERAL (
    SELECT sum((doc->>'amountMinor')::numeric) FILTER (WHERE doc->>'status' = 'RECONCILED') AS reconciled
    FROM jsonb_array_elements(purchases.snapshot->'payments') items(doc)
  ) payment
  WHERE currency IS NOT NULL
  GROUP BY currency
), sales AS MATERIALIZED (
  SELECT snapshot, snapshot->>'status' AS status, snapshot->>'currency' AS currency
  FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2
), sales_currency AS (
  SELECT currency,
         coalesce(sum((snapshot->>'totalMinor')::numeric) FILTER (WHERE status <> 'CANCELLED'), 0)::text AS "orderValueMinor",
         coalesce(sum(invoice.receivable), 0)::text AS "receivableMinor",
         coalesce(sum(invoice.refundable), 0)::text AS "refundableMinor",
         coalesce(sum(receipt.collected), 0)::text AS "collectedMinor"
  FROM sales
  CROSS JOIN LATERAL (
    SELECT sum((doc->>'outstandingMinor')::numeric) AS receivable, sum((doc->>'refundableMinor')::numeric) AS refundable
    FROM jsonb_array_elements(sales.snapshot->'invoices') items(doc)
  ) invoice
  CROSS JOIN LATERAL (
    SELECT sum((doc->>'amountMinor')::numeric) AS collected
    FROM jsonb_array_elements(sales.snapshot->'receipts') items(doc)
  ) receipt
  WHERE currency IS NOT NULL
  GROUP BY currency
), production AS MATERIALIZED (
  SELECT sku, status, quantity, produced_quantity FROM erp_production_order WHERE company_id = $1 AND branch_id = $2
), production_sku AS (
  SELECT sku,
         coalesce(sum(quantity) FILTER (WHERE status <> 'CANCELLED'), 0)::text AS "requestedQuantity",
         sum(produced_quantity)::text AS "producedQuantity"
  FROM production GROUP BY sku
), quality AS MATERIALIZED (
  SELECT inspection.result, treatment.status AS treatment, inspection.inspected_quantity, inspection.defective_quantity
  FROM erp_quality_inspection inspection
  LEFT JOIN erp_quality_treatment treatment ON treatment.inspection_id = inspection.id
  WHERE inspection.company_id = $1 AND inspection.branch_id = $2
), maintenance AS MATERIALIZED (
  SELECT status, downtime FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2
), status_source AS (
  SELECT 'purchase' AS stream, status FROM purchases
  UNION ALL SELECT 'sales', status FROM sales
  UNION ALL SELECT 'production', status FROM production
  UNION ALL SELECT 'quality', result FROM quality
  UNION ALL SELECT 'treatment', treatment FROM quality
  UNION ALL SELECT 'maintenance', status FROM maintenance
), status_counts AS (
  SELECT stream, status, count(*) AS total FROM status_source WHERE status IS NOT NULL GROUP BY stream, status
), summaries AS (
  SELECT stream, jsonb_object_agg(status, total) AS statuses
  FROM status_counts GROUP BY stream
)
SELECT statement_timestamp() AS "updatedAt",
   jsonb_build_object('total', (SELECT count(*) FROM purchases),
     'byStatus', coalesce((SELECT statuses FROM summaries WHERE stream = 'purchase'), '{}'),
     'byCurrency', coalesce((SELECT jsonb_agg(to_jsonb(purchase_currency) ORDER BY currency) FROM purchase_currency), '[]')) AS purchases,
   jsonb_build_object('total', (SELECT count(*) FROM sales),
     'byStatus', coalesce((SELECT statuses FROM summaries WHERE stream = 'sales'), '{}'),
     'byCurrency', coalesce((SELECT jsonb_agg(to_jsonb(sales_currency) ORDER BY currency) FROM sales_currency), '[]')) AS sales,
   jsonb_build_object('total', (SELECT count(*) FROM production),
     'byStatus', coalesce((SELECT statuses FROM summaries WHERE stream = 'production'), '{}'),
     'bySku', coalesce((SELECT jsonb_agg(to_jsonb(production_sku) ORDER BY sku) FROM production_sku), '[]')) AS production,
   (SELECT jsonb_build_object('total', count(*),
     'byResult', coalesce((SELECT statuses FROM summaries WHERE stream = 'quality'), '{}'),
     'byTreatment', coalesce((SELECT statuses FROM summaries WHERE stream = 'treatment'), '{}'),
     'inspectedQuantity', coalesce(sum(inspected_quantity), 0)::text,
     'defectiveQuantity', coalesce(sum(defective_quantity), 0)::text) FROM quality) AS quality,
   (SELECT jsonb_build_object('total', count(*),
     'byStatus', coalesce((SELECT statuses FROM summaries WHERE stream = 'maintenance'), '{}'),
     'assets', (SELECT count(*) FROM erp_maintenance_asset WHERE company_id = $1 AND branch_id = $2),
     'activeDowntimes', count(*) FILTER (WHERE status = 'IN_PROGRESS' AND downtime)) FROM maintenance) AS maintenance
`;

export async function getOperationalAnalytics(db, actor) {
  if (!readers.has(actor.role)) fail(403, 'Perfil sem acesso aos indicadores operacionais.', 'ANALYTICS_ACCESS_DENIED');
  const { rows: [snapshot] } = await db.query(analyticsQuery, [actor.companyId, actor.branchId]);
  return { ...snapshot, definitions };
}

const historyQuery = `
WITH scope AS MATERIALIZED (
  SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
    ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
      THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
  FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2
), bounds AS MATERIALIZED (
  SELECT zone, $3::date::timestamp AT TIME ZONE zone AS first_instant,
    ($4::date + interval '1 month') AT TIME ZONE zone AS after_last_instant,
    date_trunc('month', statement_timestamp() AT TIME ZONE zone) AS current_month
  FROM scope
), months AS (
  SELECT month FROM bounds CROSS JOIN LATERAL generate_series($3::date::timestamp, $4::date::timestamp, interval '1 month') AS dates(month)
  WHERE $4::date <= current_month
), produced_sku AS (
  SELECT date_trunc('month', report.reported_at AT TIME ZONE span.zone) AS month,
    production.sku, sum(report.quantity)::text AS "producedQuantity"
  FROM erp_production_order production JOIN erp_production_report report
    ON report.company_id = production.company_id AND report.order_id = production.id
  CROSS JOIN bounds span
  WHERE production.company_id = $1 AND production.branch_id = $2 AND $4::date <= span.current_month
    AND report.reported_at >= span.first_instant AND report.reported_at < span.after_last_instant
    AND ($5::text IS NULL OR production.sku = $5)
  GROUP BY 1, production.sku
), produced AS (
  SELECT month, jsonb_agg(jsonb_build_object('sku', sku, 'producedQuantity', "producedQuantity") ORDER BY sku) AS items
  FROM produced_sku GROUP BY month
), quality AS (
  SELECT date_trunc('month', inspection.inspected_at AT TIME ZONE span.zone) AS month, count(*)::text AS inspections,
    sum(inspection.inspected_quantity)::text AS inspected, sum(inspection.defective_quantity)::text AS defective
  FROM erp_quality_inspection inspection CROSS JOIN bounds span
  WHERE inspection.company_id = $1 AND inspection.branch_id = $2 AND $4::date <= span.current_month
    AND inspection.inspected_at >= span.first_instant AND inspection.inspected_at < span.after_last_instant
    AND ($5::text IS NULL OR inspection.sku = $5)
  GROUP BY 1
), maintenance AS (
  SELECT date_trunc('month', work.requested_at AT TIME ZONE span.zone) AS month, count(*)::text AS requested
  FROM erp_maintenance_order work CROSS JOIN bounds span
  WHERE work.company_id = $1 AND work.branch_id = $2 AND $4::date <= span.current_month
    AND work.requested_at >= span.first_instant AND work.requested_at < span.after_last_instant
  GROUP BY 1
), cash_currency AS (
  SELECT date_trunc('month', entry.occurred_at AT TIME ZONE span.zone) AS month, entry.currency,
    coalesce(sum(line.credit_minor) FILTER (WHERE entry.module = 'purchase'), 0)::text AS "purchasePaidMinor",
    coalesce(sum(line.debit_minor) FILTER (WHERE entry.module = 'sales' AND entry.source_type = 'COLLECTION'), 0)::text AS "salesCollectedMinor",
    coalesce(sum(line.credit_minor) FILTER (WHERE entry.module = 'sales' AND entry.source_type = 'REFUND'), 0)::text AS "salesRefundedMinor"
  FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    AND (line.account = 'BANK' OR (entry.module = 'purchase' AND entry.source_type = 'payment' AND line.credit_minor > 0)
      OR (entry.module = 'sales' AND (
      (entry.source_type = 'COLLECTION' AND line.debit_minor > 0) OR (entry.source_type = 'REFUND' AND line.credit_minor > 0))))
  CROSS JOIN bounds span
  WHERE entry.company_id = $1 AND entry.branch_id = $2 AND $4::date <= span.current_month
    AND entry.occurred_at >= span.first_instant AND entry.occurred_at < span.after_last_instant AND entry.reversal_of IS NULL
    AND ($6::text IS NULL OR entry.currency = $6)
    AND ((entry.module = 'purchase' AND entry.source_type = 'payment')
      OR (entry.module = 'sales' AND entry.source_type IN ('COLLECTION', 'REFUND')))
  GROUP BY 1, entry.currency
), cash AS (
  SELECT month, jsonb_agg(to_jsonb(cash_currency) - 'month' ORDER BY currency) AS items
  FROM cash_currency GROUP BY month
), monthly AS (
  SELECT months.month, jsonb_build_object('month', to_char(months.month, 'YYYY-MM'), 'complete', months.month < bounds.current_month,
      'hasEvents', coalesce(produced.month, quality.month, maintenance.month, cash.month) IS NOT NULL,
      'production', coalesce(produced.items, '[]'), 'cash', coalesce(cash.items, '[]'),
      'quality', jsonb_build_object('inspections', coalesce(quality.inspections, '0'),
        'inspectedQuantity', coalesce(quality.inspected, '0'), 'defectiveQuantity', coalesce(quality.defective, '0')),
      'maintenance', jsonb_build_object('requestedOrders', coalesce(maintenance.requested, '0'))) AS summary
  FROM months CROSS JOIN bounds
  LEFT JOIN produced USING (month) LEFT JOIN quality USING (month) LEFT JOIN maintenance USING (month) LEFT JOIN cash USING (month)
)
SELECT zone AS "timeZone", $4::date > current_month AS "futureMonth",
  coalesce((SELECT jsonb_agg(summary ORDER BY month) FROM monthly), '[]') AS months FROM bounds
`;

const monthPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

function monthIndex(month) {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
}

const cashMetrics = ['purchasePaidMinor', 'salesCollectedMinor', 'salesRefundedMinor'];
const qualityMetrics = ['inspections', 'inspectedQuantity', 'defectiveQuantity'];

function defectRateBasisPoints({ defectiveQuantity, inspectedQuantity }) {
  return BigInt(inspectedQuantity) === 0n ? null : String(BigInt(defectiveQuantity) * 10000n / BigInt(inspectedQuantity));
}

function summarizeQualityHistory(months) {
  const totals = Object.fromEntries(qualityMetrics.map(metric => [metric,
    String(months.reduce((total, { quality }) => total + BigInt(quality[metric]), 0n)),
  ]));
  return { ...totals, defectRateBasisPoints: defectRateBasisPoints(totals) };
}

function netCash(row) {
  return (BigInt(row.salesCollectedMinor) - BigInt(row.purchasePaidMinor) - BigInt(row.salesRefundedMinor)).toString();
}

function summarizeCashHistory(months) {
  const byCurrency = new Map();
  for (const { cash } of months) {
    for (const row of cash) {
      if (!byCurrency.has(row.currency)) {
        byCurrency.set(row.currency, Object.fromEntries(cashMetrics.map(metric => [metric, 0n])));
      }
      const totals = byCurrency.get(row.currency);
      for (const metric of cashMetrics) totals[metric] += BigInt(row[metric]);
    }
  }
  return [...byCurrency.keys()].sort().map(currency => {
    const totals = byCurrency.get(currency);
    return { currency, ...Object.fromEntries(cashMetrics.map(metric => [metric, totals[metric].toString()])), netMinor: netCash(totals) };
  });
}

function compareMonthlyHistory(previous, latest, { includeCashSummary, includeQualitySummary }) {
  if (!latest) return null;
  const delta = (before, after) => String(BigInt(after ?? '0') - BigInt(before ?? '0'));
  function compareRows(before, after, key, metrics) {
    const first = new Map(before.map(row => [row[key], row]));
    const last = new Map(after.map(row => [row[key], row]));
    return [...new Set([...first.keys(), ...last.keys()])].sort().map(code => ({ [key]: code,
      ...Object.fromEntries(metrics.map(metric => [metric, delta(first.get(code)?.[metric], last.get(code)?.[metric])])),
    }));
  }
  const quality = Object.fromEntries(qualityMetrics.map(metric => [metric, delta(previous.quality[metric], latest.quality[metric])]));
  if (includeQualitySummary) {
    const firstRate = previous.quality.defectRateBasisPoints;
    const lastRate = latest.quality.defectRateBasisPoints;
    quality.defectRateChangeBasisPoints = firstRate === null || lastRate === null ? null : delta(firstRate, lastRate);
  }
  return { previousMonth: previous.month, latestMonth: latest.month, quality,
    maintenance: { requestedOrders: delta(previous.maintenance.requestedOrders, latest.maintenance.requestedOrders) },
    production: compareRows(previous.production, latest.production, 'sku', ['producedQuantity']),
    cash: compareRows(previous.cash, latest.cash, 'currency', includeCashSummary ? [...cashMetrics, 'netMinor'] : cashMetrics),
  };
}

export async function getHistoricalAnalytics(db, actor, {
  from, to, compare, baselineMonth, targetMonth, productSku, cashCurrency, cashSummary, qualitySummary,
} = {}) {
  if (!readers.has(actor?.role)) fail(403, 'Perfil sem acesso aos indicadores operacionais.', 'ANALYTICS_ACCESS_DENIED');
  if (typeof from !== 'string' || typeof to !== 'string' || !monthPattern.test(from) || !monthPattern.test(to)
    || from > to || monthIndex(to) - monthIndex(from) >= 24) {
    fail(400, 'Informe um intervalo de até 24 competências mensais em ordem crescente.', 'INVALID_ANALYTICS_HISTORY_PERIOD');
  }
  if (compare !== undefined && compare !== '1') {
    fail(400, 'Use compare=1 para comparar as últimas competências completas do intervalo.', 'INVALID_ANALYTICS_HISTORY_COMPARISON');
  }
  const explicit = baselineMonth !== undefined || targetMonth !== undefined;
  if (explicit && (typeof baselineMonth !== 'string' || typeof targetMonth !== 'string'
    || !monthPattern.test(baselineMonth) || !monthPattern.test(targetMonth)
    || baselineMonth < from || targetMonth > to || baselineMonth >= targetMonth)) {
    fail(400, 'Informe duas competências distintas, em ordem crescente e dentro do intervalo.', 'INVALID_ANALYTICS_HISTORY_COMPARISON');
  }
  const sku = typeof productSku === 'string' ? productSku.trim() : '';
  if (productSku !== undefined && (!sku || sku.length > 120 || sku.includes('\0'))) {
    fail(400, 'Informe o código completo do produto.', 'INVALID_ANALYTICS_HISTORY_PRODUCT');
  }
  if (cashCurrency !== undefined && (typeof cashCurrency !== 'string' || cashCurrency.length !== 3 || !/^[A-Z]{3}$/.test(cashCurrency))) {
    fail(400, 'Informe a moeda dos movimentos de caixa com três letras maiúsculas.', 'INVALID_ANALYTICS_HISTORY_CURRENCY');
  }
  if (cashSummary !== undefined && cashSummary !== '1') {
    fail(400, 'Use cashSummary=1 para totalizar os movimentos de caixa do intervalo.', 'INVALID_ANALYTICS_CASH_SUMMARY');
  }
  if (qualitySummary !== undefined && qualitySummary !== '1') {
    fail(400, 'Use qualitySummary=1 para totalizar os indicadores de qualidade do intervalo.', 'INVALID_ANALYTICS_QUALITY_SUMMARY');
  }
  const includeCashSummary = cashSummary === '1';
  const includeQualitySummary = qualitySummary === '1';
  const { rows: [report] } = await db.query(historyQuery,
    [actor.companyId, actor.branchId, `${from}-01`, `${to}-01`, sku || null, cashCurrency ?? null]);
  if (!report) fail(404, 'Filial não encontrada.', 'ANALYTICS_BRANCH_NOT_FOUND');
  if (report.futureMonth) fail(400, 'A competência final precisa ser atual ou anterior no fuso da filial.', 'INVALID_ANALYTICS_HISTORY_PERIOD');
  const months = includeCashSummary || includeQualitySummary ? report.months.map(month => ({
    ...month,
    ...(includeCashSummary ? { cash: month.cash.map(row => ({ ...row, netMinor: netCash(row) })) } : {}),
    ...(includeQualitySummary ? { quality: { ...month.quality, defectRateBasisPoints: defectRateBasisPoints(month.quality) } } : {}),
  })) : report.months;
  const complete = months.filter(row => row.complete);
  const selected = explicit ? [baselineMonth, targetMonth].map(month => complete.find(row => row.month === month)) : complete.slice(-2);
  if (explicit && selected.some(row => !row)) {
    fail(400, 'Selecione competências já concluídas no fuso da filial.', 'INVALID_ANALYTICS_HISTORY_COMPARISON');
  }
  return { from, to, timeZone: report.timeZone, months,
    ...(productSku !== undefined || cashCurrency !== undefined ? { filters: {
      ...(productSku === undefined ? {} : { productSku: sku }), ...(cashCurrency === undefined ? {} : { cashCurrency }),
    } } : {}),
    ...(includeCashSummary ? { cashSummary: summarizeCashHistory(months) } : {}),
    ...(includeQualitySummary ? { qualitySummary: summarizeQualityHistory(months) } : {}),
    ...(explicit || compare === '1' ? { comparison: selected.length === 2
      ? compareMonthlyHistory(selected[0], selected[1], { includeCashSummary, includeQualitySummary }) : null } : {}) };
}

export async function exportHistoricalAnalytics(db, actor, filter) {
  const history = await getHistoricalAnalytics(db, actor, filter);
  return { schemaVersion: 1, history };
}
