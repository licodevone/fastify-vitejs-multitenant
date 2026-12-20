CREATE TABLE erp_production_loss_reversal (
    id uuid PRIMARY KEY,
    report_id uuid NOT NULL UNIQUE REFERENCES erp_production_report (id),
    reversed_by text NOT NULL,
    reversed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400)
);

CREATE TRIGGER erp_production_loss_reversal_append_only
    BEFORE UPDATE OR DELETE ON erp_production_loss_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE INDEX erp_stock_movement_production_loss
    ON erp_stock_movement (company_id, branch_id, source_id)
    WHERE source_type = 'production_loss';
