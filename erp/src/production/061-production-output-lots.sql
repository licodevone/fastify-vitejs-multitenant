ALTER TABLE erp_production_order
    ADD CONSTRAINT erp_production_order_lot_scope UNIQUE (company_id, branch_id, sku, id);

ALTER TABLE erp_production_report
    ADD COLUMN lot_code text,
    ADD COLUMN lot_branch_id text,
    ADD COLUMN lot_sku text,
    ADD CONSTRAINT erp_production_report_lot_fields CHECK (
        (lot_code IS NULL AND lot_branch_id IS NULL AND lot_sku IS NULL)
        OR (lot_code IS NOT NULL AND lot_branch_id IS NOT NULL AND lot_sku IS NOT NULL
            AND kind = 'OUTPUT' AND lot_code ~ '^[A-Z0-9][A-Z0-9._/-]{0,79}$')
    ),
    ADD CONSTRAINT erp_production_report_lot_scope
        FOREIGN KEY (company_id, lot_branch_id, lot_sku, order_id)
        REFERENCES erp_production_order (company_id, branch_id, sku, id);

CREATE UNIQUE INDEX erp_production_report_lot_code
    ON erp_production_report (company_id, lot_branch_id, lot_sku, lot_code)
    WHERE lot_code IS NOT NULL;
