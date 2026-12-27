ALTER TABLE erp_inventory_adjustment_valuation_basis
    ADD COLUMN source_purchase_id uuid,
    ADD COLUMN source_receipt_id text CHECK (length(btrim(source_receipt_id)) BETWEEN 1 AND 120),
    ADD COLUMN source_ledger_entry_id bigint REFERENCES erp_ledger_entry(id),
    ADD CONSTRAINT erp_inventory_basis_receipt_source_complete
        CHECK (num_nonnulls(source_purchase_id, source_receipt_id, source_ledger_entry_id) IN (0, 3)),
    ADD CONSTRAINT erp_inventory_basis_receipt_purchase_scope
        FOREIGN KEY (company_id, branch_id, source_purchase_id) REFERENCES erp_purchase(company_id, branch_id, id);
