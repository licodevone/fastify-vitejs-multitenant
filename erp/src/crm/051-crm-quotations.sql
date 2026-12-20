ALTER TABLE erp_crm_opportunity ADD CONSTRAINT erp_crm_opportunity_scope_and_partner
    UNIQUE (company_id, branch_id, id, partner_id);

CREATE TABLE erp_crm_quotation (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    opportunity_id uuid NOT NULL UNIQUE,
    partner_id uuid NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    version integer NOT NULL DEFAULT 1 CHECK (version >= revision),
    status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, opportunity_id, partner_id)
        REFERENCES erp_crm_opportunity (company_id, branch_id, id, partner_id)
);

CREATE INDEX erp_crm_quotation_scope ON erp_crm_quotation (company_id, branch_id, updated_at DESC, id DESC);

CREATE TABLE erp_crm_quotation_revision (
    quotation_id uuid NOT NULL REFERENCES erp_crm_quotation (id),
    revision integer NOT NULL CHECK (revision > 0),
    partner_name text NOT NULL,
    partner_version integer NOT NULL CHECK (partner_version > 0),
    lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 1 AND 100),
    total_minor numeric(34,0) NOT NULL CHECK (total_minor >= 0),
    authored_by text NOT NULL,
    authored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (quotation_id, revision)
);

ALTER TABLE erp_crm_quotation ADD CONSTRAINT erp_crm_quotation_current_revision
    FOREIGN KEY (id, revision) REFERENCES erp_crm_quotation_revision (quotation_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE erp_crm_quotation_event (
    quotation_id uuid NOT NULL,
    revision integer NOT NULL,
    version integer NOT NULL CHECK (version >= revision),
    action text NOT NULL CHECK (action IN ('create','revise','submit','approve','reject')),
    status text NOT NULL CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','REJECTED')),
    actor_id text NOT NULL,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (quotation_id, version),
    FOREIGN KEY (quotation_id, revision) REFERENCES erp_crm_quotation_revision (quotation_id, revision)
);

CREATE TRIGGER erp_crm_quotation_revision_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_quotation_revision
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_crm_quotation_event_append_only
    BEFORE UPDATE OR DELETE ON erp_crm_quotation_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
