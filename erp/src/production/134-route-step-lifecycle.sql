CREATE TABLE erp_production_route_step_event (
    order_id uuid NOT NULL REFERENCES erp_production_order (id),
    step_sequence integer NOT NULL CHECK (step_sequence BETWEEN 1 AND 50),
    action text NOT NULL CHECK (action IN ('start', 'finish')),
    actor_id text NOT NULL CHECK (char_length(btrim(actor_id)) > 0),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (order_id, step_sequence, action)
);

CREATE TRIGGER erp_production_route_step_event_append_only
    BEFORE UPDATE OR DELETE ON erp_production_route_step_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
