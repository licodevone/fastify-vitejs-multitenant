ALTER TABLE erp_transport_record
    ADD CONSTRAINT erp_transport_record_load_scope UNIQUE (company_id, branch_id, carrier_id, id);

CREATE TABLE erp_transport_load (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    carrier_id uuid NOT NULL REFERENCES erp_partner (id),
    carrier_name text NOT NULL,
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 120),
    status text NOT NULL CHECK (status IN ('DRAFT', 'RELEASED', 'CANCELLED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_by text,
    decided_at timestamptz,
    decision_reason text CHECK (length(decision_reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, carrier_id, id),
    CHECK ((status = 'DRAFT') = (decided_by IS NULL)),
    CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
    CHECK ((decided_by IS NULL) = (decision_reason IS NULL))
);

CREATE UNIQUE INDEX erp_transport_load_reference
    ON erp_transport_load (company_id, branch_id, lower(reference));

CREATE INDEX erp_transport_load_scope
    ON erp_transport_load (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_transport_load_shipment (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    carrier_id uuid NOT NULL,
    load_id uuid NOT NULL,
    transport_record_id uuid NOT NULL,
    position integer NOT NULL CHECK (position BETWEEN 1 AND 30),
    cancelled_at timestamptz,
    PRIMARY KEY (load_id, transport_record_id),
    UNIQUE (load_id, position),
    FOREIGN KEY (company_id, branch_id, carrier_id, load_id)
        REFERENCES erp_transport_load (company_id, branch_id, carrier_id, id),
    FOREIGN KEY (company_id, branch_id, carrier_id, transport_record_id)
        REFERENCES erp_transport_record (company_id, branch_id, carrier_id, id)
);

CREATE UNIQUE INDEX erp_transport_load_active_shipment
    ON erp_transport_load_shipment (transport_record_id) WHERE cancelled_at IS NULL;

CREATE TABLE erp_transport_load_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    load_id uuid NOT NULL REFERENCES erp_transport_load (id),
    action text NOT NULL CHECK (action IN ('create', 'release', 'cancel')),
    actor_id text NOT NULL,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (load_id, action)
);

CREATE TRIGGER erp_transport_load_event_append_only
    BEFORE UPDATE OR DELETE ON erp_transport_load_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
