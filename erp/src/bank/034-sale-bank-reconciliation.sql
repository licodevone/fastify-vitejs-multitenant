ALTER TABLE erp_sales_order
    ADD CONSTRAINT erp_sales_order_scope_id UNIQUE (company_id, branch_id, id);

ALTER TABLE erp_bank_statement_entry
    ADD COLUMN matched_sale_id uuid,
    ADD COLUMN matched_receipt_id text,
    ADD COLUMN sale_matched_by text,
    ADD COLUMN sale_matched_at timestamptz,
    ADD CONSTRAINT erp_bank_statement_sale_scope FOREIGN KEY (company_id, branch_id, matched_sale_id)
        REFERENCES erp_sales_order (company_id, branch_id, id),
    ADD CONSTRAINT erp_bank_statement_sale_receipt UNIQUE (matched_sale_id, matched_receipt_id),
    ADD CONSTRAINT erp_bank_statement_sale_fields CHECK (
        (matched_sale_id IS NULL) = (matched_receipt_id IS NULL)
        AND (matched_receipt_id IS NULL) = (sale_matched_by IS NULL)
        AND (sale_matched_by IS NULL) = (sale_matched_at IS NULL)),
    ADD CONSTRAINT erp_bank_statement_sale_credit CHECK (
        matched_sale_id IS NULL OR (direction = 'CREDIT' AND matched_purchase_id IS NULL));
