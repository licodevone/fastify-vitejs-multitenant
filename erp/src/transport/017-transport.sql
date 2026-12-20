CREATE TABLE erp_transport_record (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sale_id uuid NOT NULL REFERENCES erp_sales_order (id),
    shipment_id text NOT NULL CHECK (length(shipment_id) BETWEEN 1 AND 120),
    shipped_at timestamptz NOT NULL,
    carrier_id uuid NOT NULL REFERENCES erp_partner (id),
    carrier_name text NOT NULL,
    carrier_version integer NOT NULL CHECK (carrier_version > 0),
    status text NOT NULL CHECK (status IN ('READY', 'DISPATCHED', 'DELIVERED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    dispatched_by text,
    dispatched_at timestamptz,
    delivered_by text,
    delivered_at timestamptz,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (sale_id, shipment_id),
    CHECK ((dispatched_by IS NULL) = (dispatched_at IS NULL)),
    CHECK ((delivered_by IS NULL) = (delivered_at IS NULL)),
    CHECK ((status = 'READY') = (dispatched_by IS NULL)),
    CHECK ((status = 'DELIVERED') = (delivered_by IS NOT NULL)),
    CHECK (delivered_by IS DISTINCT FROM created_by),
    CHECK (delivered_by IS NULL OR delivered_by IS DISTINCT FROM dispatched_by)
);

CREATE INDEX erp_transport_record_scope
    ON erp_transport_record (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_transport_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transport_record_id uuid NOT NULL REFERENCES erp_transport_record (id),
    action text NOT NULL CHECK (action IN ('create', 'dispatch', 'occurrence', 'deliver')),
    previous_status text,
    next_status text NOT NULL,
    occurrence_type text CHECK (occurrence_type IN ('DELAY', 'DAMAGE', 'DELIVERY_ATTEMPT', 'OTHER')),
    actor_id text NOT NULL,
    reason text,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((action = 'occurrence') = (occurrence_type IS NOT NULL)),
    CHECK ((action = 'create') = (reason IS NULL))
);

CREATE INDEX erp_transport_event_history ON erp_transport_event (transport_record_id, id);
