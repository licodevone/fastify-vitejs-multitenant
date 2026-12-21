CREATE TABLE erp_production_output_reversal (
    id uuid PRIMARY KEY,
    report_id uuid NOT NULL UNIQUE REFERENCES erp_production_report (id),
    reversed_by text NOT NULL,
    reversed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400)
);

CREATE TRIGGER erp_production_output_reversal_append_only
    BEFORE UPDATE OR DELETE ON erp_production_output_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

ALTER TABLE erp_production_lot_stock_event
    DROP CONSTRAINT erp_production_lot_stock_event_action_check,
    ADD CONSTRAINT erp_production_lot_stock_event_action_check CHECK (
        (action IN ('initialize', 'issue', 'release', 'production_output_reversal')
            AND sale_order_id IS NULL AND sale_stock_effect_id IS NULL AND transfer_id IS NULL)
        OR (action IN ('sale_reserve', 'sale_ship', 'sale_release', 'sale_return')
            AND sale_order_id IS NOT NULL AND sale_stock_effect_id IS NOT NULL AND transfer_id IS NULL)
        OR (action = 'transfer_out' AND sale_order_id IS NULL AND sale_stock_effect_id IS NULL AND transfer_id IS NOT NULL)
    );
