CREATE TABLE erp_dispatch_packing (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sale_id uuid NOT NULL,
    shipment_id text NOT NULL CHECK (char_length(btrim(shipment_id)) BETWEEN 1 AND 120),
    reference text NOT NULL CHECK (char_length(btrim(reference)) BETWEEN 1 AND 120),
    items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 100),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    cancelled_by text,
    cancelled_at timestamptz,
    cancel_reason text CHECK (char_length(btrim(cancel_reason)) BETWEEN 1 AND 400),
    CHECK (num_nonnulls(cancelled_by, cancelled_at, cancel_reason) IN (0, 3)),
    FOREIGN KEY (company_id, branch_id, sale_id) REFERENCES erp_sales_order (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_dispatch_packing_verified
    ON erp_dispatch_packing (company_id, branch_id, sale_id, shipment_id) WHERE cancelled_at IS NULL;

CREATE UNIQUE INDEX erp_dispatch_packing_reference
    ON erp_dispatch_packing (company_id, branch_id, sale_id, lower(reference));

CREATE INDEX erp_dispatch_packing_history
    ON erp_dispatch_packing (company_id, branch_id, sale_id, shipment_id, created_at DESC, id DESC);

CREATE FUNCTION erp_preserve_dispatch_packing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.cancelled_at IS NULL AND NEW.cancelled_at IS NOT NULL
            AND to_jsonb(OLD) - ARRAY['cancelled_at', 'cancelled_by', 'cancel_reason'] =
                to_jsonb(NEW) - ARRAY['cancelled_at', 'cancelled_by', 'cancel_reason'] THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'P8301', MESSAGE = 'Dispatch packing evidence is immutable';
END;
$$;

CREATE TRIGGER erp_dispatch_packing_immutable BEFORE UPDATE OR DELETE ON erp_dispatch_packing
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_dispatch_packing();
