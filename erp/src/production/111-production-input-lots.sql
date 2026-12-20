CREATE TABLE erp_production_input_lot (
    output_report_id uuid NOT NULL,
    input_report_id uuid NOT NULL REFERENCES erp_production_lot_stock (report_id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    output_sku text NOT NULL,
    input_sku text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (output_report_id, input_report_id),
    FOREIGN KEY (company_id, branch_id, output_sku, output_report_id)
        REFERENCES erp_production_report (company_id, lot_branch_id, lot_sku, id),
    FOREIGN KEY (company_id, branch_id, input_sku, input_report_id)
        REFERENCES erp_production_report (company_id, lot_branch_id, lot_sku, id),
    CHECK (output_sku <> input_sku)
);

CREATE INDEX erp_production_input_lot_source ON erp_production_input_lot (input_report_id, output_report_id);

CREATE TRIGGER erp_production_input_lot_append_only
    BEFORE UPDATE OR DELETE ON erp_production_input_lot
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
