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
