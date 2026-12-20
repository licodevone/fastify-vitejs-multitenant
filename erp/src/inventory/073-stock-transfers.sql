CREATE TABLE erp_stock_transfer (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    origin_branch_id text NOT NULL,
    destination_branch_id text NOT NULL,
    reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 120),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 50),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (origin_branch_id <> destination_branch_id),
    FOREIGN KEY (company_id, origin_branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, destination_branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE UNIQUE INDEX erp_stock_transfer_reference
    ON erp_stock_transfer (company_id, origin_branch_id, lower(reference));

CREATE INDEX erp_stock_transfer_inbound
    ON erp_stock_transfer (company_id, destination_branch_id, created_at DESC, id DESC);

CREATE INDEX erp_stock_transfer_outbound
    ON erp_stock_transfer (company_id, origin_branch_id, created_at DESC, id DESC);

CREATE TABLE erp_stock_transfer_event (
    transfer_id uuid NOT NULL REFERENCES erp_stock_transfer (id),
    action text NOT NULL CHECK (action IN ('dispatch', 'receive', 'cancel')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    actor_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (transfer_id, action)
);

CREATE FUNCTION erp_preserve_stock_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = 'P7301', MESSAGE = 'Transfer records are immutable';
END;
$$;

CREATE TRIGGER erp_stock_transfer_immutable BEFORE UPDATE OR DELETE ON erp_stock_transfer
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_transfer();

CREATE TRIGGER erp_stock_transfer_event_immutable BEFORE UPDATE OR DELETE ON erp_stock_transfer_event
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_transfer();
