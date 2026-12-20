CREATE TABLE erp_stock_transfer_receipt (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transfer_id uuid NOT NULL REFERENCES erp_stock_transfer (id),
    reference text CHECK (char_length(reference) BETWEEN 1 AND 120),
    items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 50),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    actor_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX erp_stock_transfer_receipt_reference
    ON erp_stock_transfer_receipt (transfer_id, lower(reference)) WHERE reference IS NOT NULL;

CREATE INDEX erp_stock_transfer_receipt_transfer ON erp_stock_transfer_receipt (transfer_id, id);

CREATE TRIGGER erp_stock_transfer_receipt_immutable BEFORE UPDATE OR DELETE ON erp_stock_transfer_receipt
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_transfer();
