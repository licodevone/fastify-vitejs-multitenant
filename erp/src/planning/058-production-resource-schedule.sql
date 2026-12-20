CREATE TABLE erp_production_resource (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    code text NOT NULL CHECK (char_length(code) BETWEEN 1 AND 60),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, code),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_production_slot (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    resource_id uuid NOT NULL,
    order_id uuid NOT NULL,
    step_sequence integer NOT NULL CHECK (step_sequence BETWEEN 1 AND 50),
    step_description text NOT NULL,
    sku text NOT NULL,
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    minutes integer NOT NULL CHECK (minutes BETWEEN 1 AND 10080),
    time_zone text NOT NULL,
    status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'CANCELLED')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    cancelled_by text,
    cancelled_at timestamptz,
    cancellation_reason text CHECK (char_length(cancellation_reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, resource_id) REFERENCES erp_production_resource (company_id, branch_id, id),
    FOREIGN KEY (company_id, order_id) REFERENCES erp_production_order (company_id, id),
    CHECK (ends_at - starts_at = minutes * interval '1 minute'),
    CHECK ((status = 'SCHEDULED' AND cancelled_by IS NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL)
        OR (status = 'CANCELLED' AND cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL))
);

CREATE INDEX erp_production_slot_branch_period ON erp_production_slot (company_id, branch_id, starts_at, id);
CREATE INDEX erp_production_slot_resource_time ON erp_production_slot (resource_id, starts_at) WHERE status = 'SCHEDULED';
CREATE UNIQUE INDEX erp_production_slot_order_step ON erp_production_slot (order_id, step_sequence) WHERE status = 'SCHEDULED';

CREATE FUNCTION erp_protect_production_slot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.status <> 'SCHEDULED' OR NEW.status <> 'CANCELLED'
       OR (to_jsonb(NEW) - ARRAY['status','cancelled_by','cancelled_at','cancellation_reason'])
          IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','cancelled_by','cancelled_at','cancellation_reason']) THEN
        RAISE EXCEPTION 'Production slot history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_production_slot_cancel_only BEFORE UPDATE ON erp_production_slot
    FOR EACH ROW EXECUTE FUNCTION erp_protect_production_slot();
CREATE TRIGGER erp_production_slot_delete_guard BEFORE DELETE ON erp_production_slot
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
