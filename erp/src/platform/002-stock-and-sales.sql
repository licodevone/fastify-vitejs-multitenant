CREATE TABLE erp_stock_position (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    on_hand bigint NOT NULL DEFAULT 0 CHECK (on_hand BETWEEN 0 AND 9007199254740991),
    reserved bigint NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND on_hand),
    PRIMARY KEY (company_id, branch_id, sku),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_stock_movement (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    source_type text NOT NULL,
    source_id uuid NOT NULL,
    on_hand_delta bigint NOT NULL,
    reserved_delta bigint NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, sku) REFERENCES erp_stock_position (company_id, branch_id, sku)
);

CREATE TABLE erp_sales_order (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    snapshot jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE INDEX erp_sales_scope_order
    ON erp_sales_order (company_id, branch_id, updated_at DESC, id DESC);

INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand)
SELECT purchase.company_id, purchase.branch_id, item.value->>'sku', SUM((item.value->>'quantity')::bigint)
FROM erp_purchase purchase
CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'receipts') receipt(value)
CROSS JOIN LATERAL jsonb_array_elements(receipt.value->'items') item(value)
WHERE receipt.value->>'status' <> 'REVERSED'
GROUP BY purchase.company_id, purchase.branch_id, item.value->>'sku';

INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
SELECT purchase.company_id, purchase.branch_id, item.value->>'sku', 'purchase-backfill', purchase.id,
       SUM((item.value->>'quantity')::bigint), 0
FROM erp_purchase purchase
CROSS JOIN LATERAL jsonb_array_elements(purchase.snapshot->'receipts') receipt(value)
CROSS JOIN LATERAL jsonb_array_elements(receipt.value->'items') item(value)
WHERE receipt.value->>'status' <> 'REVERSED'
GROUP BY purchase.company_id, purchase.branch_id, item.value->>'sku', purchase.id;
