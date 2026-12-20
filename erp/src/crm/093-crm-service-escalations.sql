CREATE TABLE erp_crm_service_escalation (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    ticket_id uuid NOT NULL,
    cycle_version integer NOT NULL CHECK (cycle_version > 0),
    ticket_version integer NOT NULL CHECK (ticket_version >= cycle_version),
    due_at timestamptz NOT NULL,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 160),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (created_at > due_at),
    UNIQUE (company_id, branch_id, ticket_id, cycle_version),
    UNIQUE (id, created_by),
    FOREIGN KEY (company_id, branch_id, ticket_id, cycle_version)
        REFERENCES erp_crm_service_ticket_event (company_id, branch_id, ticket_id, version),
    FOREIGN KEY (company_id, branch_id, ticket_id, ticket_version)
        REFERENCES erp_crm_service_ticket_event (company_id, branch_id, ticket_id, version)
);

CREATE TABLE erp_crm_service_escalation_ack (
    escalation_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    acknowledged_by text NOT NULL CHECK (acknowledged_by <> created_by),
    acknowledged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    note text NOT NULL CHECK (length(note) BETWEEN 1 AND 400),
    FOREIGN KEY (escalation_id, created_by) REFERENCES erp_crm_service_escalation (id, created_by)
);

CREATE TRIGGER erp_crm_service_escalation_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_service_escalation
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_crm_service_escalation_ack_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_service_escalation_ack
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
