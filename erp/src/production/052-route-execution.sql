CREATE TABLE erp_production_route_execution (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES erp_production_order (id),
    step_sequence integer NOT NULL CHECK (step_sequence BETWEEN 1 AND 50),
    actual_minutes integer NOT NULL CHECK (actual_minutes BETWEEN 1 AND 10080),
    reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 100),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX erp_production_route_execution_reference
    ON erp_production_route_execution (order_id, lower(reference));

CREATE INDEX erp_production_route_execution_by_order
    ON erp_production_route_execution (order_id, id DESC);

CREATE TRIGGER erp_production_route_execution_append_only
    BEFORE UPDATE OR DELETE ON erp_production_route_execution
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
