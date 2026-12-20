ALTER TABLE erp_transport_freight_estimate ADD UNIQUE (load_id, id);

CREATE TABLE erp_transport_freight_contract (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    carrier_id uuid NOT NULL,
    load_id uuid NOT NULL,
    estimate_id uuid NOT NULL,
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 100),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    total_minor numeric(26,0) NOT NULL CHECK (total_minor > 0),
    estimate_snapshot jsonb NOT NULL CHECK (jsonb_typeof(estimate_snapshot) = 'object'),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','REJECTED','CANCELLED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, carrier_id, load_id)
        REFERENCES erp_transport_load (company_id, branch_id, carrier_id, id),
    FOREIGN KEY (load_id, estimate_id) REFERENCES erp_transport_freight_estimate (load_id, id)
);

CREATE UNIQUE INDEX erp_transport_freight_contract_active
    ON erp_transport_freight_contract (load_id) WHERE status IN ('PENDING','CONFIRMED');

CREATE UNIQUE INDEX erp_transport_freight_contract_reference
    ON erp_transport_freight_contract (company_id, branch_id, lower(reference));

CREATE TABLE erp_transport_freight_contract_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    contract_id uuid NOT NULL REFERENCES erp_transport_freight_contract (id),
    action text NOT NULL CHECK (action IN ('create','confirm','reject','cancel')),
    status text NOT NULL CHECK (status IN ('PENDING','CONFIRMED','REJECTED','CANCELLED')),
    actor_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    UNIQUE (contract_id, action)
);

CREATE TRIGGER erp_transport_freight_contract_event_append_only
    BEFORE UPDATE OR DELETE ON erp_transport_freight_contract_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE FUNCTION erp_transport_preserve_freight_contract() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF to_jsonb(OLD) - 'status' IS DISTINCT FROM to_jsonb(NEW) - 'status'
       OR NOT ((OLD.status = 'PENDING' AND NEW.status IN ('CONFIRMED','REJECTED','CANCELLED'))
               OR (OLD.status = 'CONFIRMED' AND NEW.status = 'CANCELLED')) THEN
        RAISE EXCEPTION 'Invalid freight contract transition or attempted change to its snapshot';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_transport_freight_contract_transition
    BEFORE UPDATE ON erp_transport_freight_contract
    FOR EACH ROW EXECUTE FUNCTION erp_transport_preserve_freight_contract();

CREATE TRIGGER erp_transport_freight_contract_prevent_delete
    BEFORE DELETE ON erp_transport_freight_contract
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
