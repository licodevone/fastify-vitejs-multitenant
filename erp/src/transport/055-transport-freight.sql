CREATE TABLE erp_transport_freight_estimate (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    carrier_id uuid NOT NULL,
    load_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    base_minor numeric(18,0) NOT NULL CHECK (base_minor >= 0),
    distance_km integer NOT NULL CHECK (distance_km BETWEEN 0 AND 1000000),
    per_km_minor numeric(18,0) NOT NULL CHECK (per_km_minor >= 0),
    tolls_minor numeric(18,0) NOT NULL CHECK (tolls_minor >= 0),
    surcharge_minor numeric(18,0) NOT NULL CHECK (surcharge_minor >= 0),
    distance_minor numeric(26,0) GENERATED ALWAYS AS (distance_km * per_km_minor) STORED,
    total_minor numeric(26,0) GENERATED ALWAYS AS (base_minor + distance_km * per_km_minor + tolls_minor + surcharge_minor) STORED,
    load_snapshot jsonb NOT NULL CHECK (jsonb_typeof(load_snapshot) = 'object'),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    UNIQUE (load_id, revision),
    FOREIGN KEY (company_id, branch_id, carrier_id, load_id)
        REFERENCES erp_transport_load (company_id, branch_id, carrier_id, id),
    CHECK (total_minor > 0)
);

CREATE TABLE erp_transport_freight_review (
    estimate_id uuid PRIMARY KEY REFERENCES erp_transport_freight_estimate (id),
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400)
);

CREATE TRIGGER erp_transport_freight_estimate_append_only
    BEFORE UPDATE OR DELETE ON erp_transport_freight_estimate
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_transport_freight_review_append_only
    BEFORE UPDATE OR DELETE ON erp_transport_freight_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
