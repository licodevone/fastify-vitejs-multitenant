CREATE TABLE erp_crm_contact (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    partner_id uuid NOT NULL REFERENCES erp_partner (id),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    job_title text CHECK (length(job_title) BETWEEN 1 AND 100),
    work_email text CHECK (length(work_email) BETWEEN 3 AND 254),
    active boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (company_id, branch_id, id)
);

CREATE INDEX erp_crm_contact_scope_partner
    ON erp_crm_contact (company_id, branch_id, partner_id, id);

CREATE TABLE erp_crm_contact_event (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    contact_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    action text NOT NULL CHECK (action IN ('create', 'revise', 'deactivate', 'reactivate')),
    actor_id text NOT NULL,
    reason text CHECK (length(reason) BETWEEN 1 AND 400),
    changed_fields text[] NOT NULL DEFAULT '{}',
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, contact_id, version),
    FOREIGN KEY (company_id, branch_id, contact_id) REFERENCES erp_crm_contact (company_id, branch_id, id),
    CHECK ((action = 'create') = (reason IS NULL))
);

CREATE TRIGGER erp_crm_contact_event_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_contact_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
