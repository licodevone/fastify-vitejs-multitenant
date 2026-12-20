CREATE TABLE erp_crm_service_ticket (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    partner_id uuid NOT NULL REFERENCES erp_partner (id),
    partner_name text NOT NULL,
    sales_order_id uuid,
    subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 160),
    description text NOT NULL CHECK (length(description) BETWEEN 1 AND 2000),
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, branch_id, id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, branch_id, sales_order_id) REFERENCES erp_sales_order (company_id, branch_id, id)
);

CREATE INDEX erp_crm_service_ticket_scope
    ON erp_crm_service_ticket (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_crm_service_ticket_event (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    ticket_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    action text NOT NULL CHECK (action IN ('create', 'start', 'resolve', 'close', 'reopen')),
    status text NOT NULL CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
    actor_id text NOT NULL,
    reason text CHECK (length(reason) BETWEEN 1 AND 400),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, ticket_id, version),
    FOREIGN KEY (company_id, branch_id, ticket_id) REFERENCES erp_crm_service_ticket (company_id, branch_id, id),
    CHECK ((action = 'create') = (reason IS NULL))
);

CREATE TRIGGER erp_crm_service_ticket_event_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_service_ticket_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
