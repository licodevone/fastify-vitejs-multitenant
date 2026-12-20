CREATE TABLE erp_sales_reference (
    company_id text NOT NULL REFERENCES erp_company (id),
    kind text NOT NULL,
    external_id text NOT NULL,
    order_id uuid NOT NULL REFERENCES erp_sales_order (id),
    PRIMARY KEY (company_id, kind, external_id)
);

INSERT INTO erp_sales_reference (company_id, kind, external_id, order_id)
SELECT orders.company_id, kinds.kind, lower(normalize(btrim(document.value->>'id'))), orders.id
FROM erp_sales_order orders
CROSS JOIN (VALUES ('invoice', 'invoices'), ('collect', 'receipts'), ('refund', 'refunds')) kinds(kind, collection)
CROSS JOIN LATERAL jsonb_array_elements(orders.snapshot->kinds.collection) document(value);

INSERT INTO erp_external_reference (company_id, kind, issuer, external_id, purchase_id)
SELECT purchase.company_id, 'reconcile', '', lower(normalize(btrim(payment.value->'reversal'->>'reference'))), purchase.id
FROM erp_purchase purchase
CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'payments') payment(value)
WHERE payment.value->'reversal'->>'reference' IS NOT NULL;
