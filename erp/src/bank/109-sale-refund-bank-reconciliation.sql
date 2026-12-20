ALTER TABLE erp_bank_statement_entry
    DROP CONSTRAINT erp_bank_statement_sale_fields,
    DROP CONSTRAINT erp_bank_statement_sale_credit,
    ADD COLUMN matched_refund_id text,
    ADD CONSTRAINT erp_bank_statement_sale_refund UNIQUE (matched_sale_id, matched_refund_id),
    ADD CONSTRAINT erp_bank_statement_sale_fields CHECK (
        (matched_sale_id IS NULL) = (sale_matched_by IS NULL)
        AND (matched_sale_id IS NULL) = (sale_matched_at IS NULL)
        AND num_nonnulls(matched_receipt_id, matched_refund_id) = num_nonnulls(matched_sale_id)),
    ADD CONSTRAINT erp_bank_statement_sale_direction CHECK (
        (matched_sale_id IS NULL OR matched_purchase_id IS NULL)
        AND (matched_receipt_id IS NULL OR direction = 'CREDIT')
        AND (matched_refund_id IS NULL OR direction = 'DEBIT'));
